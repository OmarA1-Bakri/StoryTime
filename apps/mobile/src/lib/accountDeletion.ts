import {
  accountDeletionRequestPayloadSchema,
  isRecentAuthProofForAction,
  type RecentAuthPayload,
} from "@storytime/validators/src/recentAuth";
import { ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { z } from "zod";
import {
  AdultReverificationError,
  normalizeReverificationApiBaseUrl,
  tokenMatchesAdultSession,
  type ReverificationClerkSession,
  type ReverificationCommand,
  type ReverificationContext,
} from "./adultReverification";
import { createChapterBoundaryRequestId } from "./chapterBoundary";
import { withinChildModeDeadline } from "./childMode";
import { nativeCallPlatform } from "./foregroundCalls";

const action = "accountDeletion:request";
const eligibilitySchema = z
  .object({ state: z.enum(["eligible", "ownership_required", "membership_review", "unavailable"]) })
  .strict();
const receiptSchema = z.object({ state: z.literal("quarantined"), version: z.literal(1) }).strict();
const reviewRequiredSchema = z
  .object({ state: z.literal("review_required"), version: z.literal(1) })
  .strict();
const statusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("active") }).strict(),
  receiptSchema,
  reviewRequiredSchema,
  z.object({ state: z.literal("unavailable") }).strict(),
]);
type AccountDeletionStatus = z.infer<typeof statusSchema>;
type ReviewRequired = z.infer<typeof reviewRequiredSchema>;
type AccountStatusView =
  | Exclude<AccountDeletionStatus, ReviewRequired>
  | (ReviewRequired & { refresh?: "checking" | "unavailable" })
  | { state: "checking" };
// The router forwards this guard unchanged to the transport.
type AccountStatusReadGuard = (() => boolean) & { readonly allowBootstrap?: false };

function supportedEnvironment(environment: string | undefined) {
  return environment === "development" || environment === "test";
}

export function accountDeletionEnabled(
  environment: string | undefined,
  platform: string,
  convexUrl: string | undefined,
  verificationUrl: string | undefined,
) {
  return (
    supportedEnvironment(environment) &&
    Boolean(
      nativeCallPlatform(platform) &&
      convexUrl &&
      normalizeReverificationApiBaseUrl(verificationUrl),
    )
  );
}

export function createAccountStatusCheck(
  read: (isActive: AccountStatusReadGuard) => Promise<AccountDeletionStatus>,
  isAdult: () => boolean,
) {
  let view: AccountStatusView = { state: "checking" };
  let operation: object | null = null;
  const listeners = new Set<() => void>();
  const publish = (next: AccountStatusView) => {
    view = next;
    for (const listener of listeners) listener();
  };
  return {
    snapshot: () => view,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async check() {
      if (!isAdult() || operation || view.state === "quarantined") return;
      const review = view.state === "review_required" ? view : null;
      const current = {};
      operation = current;
      const isActive: AccountStatusReadGuard = Object.assign(
        () => operation === current && isAdult(),
        review ? { allowBootstrap: false as const } : {},
      );
      publish(review ? { ...review, refresh: "checking" } : { state: "checking" });
      let result: AccountDeletionStatus = { state: "unavailable" };
      try {
        result = await withinChildModeDeadline(() => read(isActive), "Account status unavailable");
      } catch {
        // A timed-out or failed read cannot grant adult access.
      }
      if (isActive()) {
        if (review && (result.state === "unavailable" || result.state === "active")) {
          publish({ ...review, refresh: "unavailable" });
        } else {
          publish(result);
        }
      }
      if (operation === current) operation = null;
    },
    async signOut(endSession: () => Promise<void>) {
      if (!isAdult() || (view.state !== "quarantined" && view.state !== "review_required")) {
        throw new Error("Account status changed");
      }
      await endSession();
    },
    suspend() {
      operation = null;
      publish({ state: "checking" });
    },
  };
}

type RequestArgs = RecentAuthPayload<typeof action> & { recentAuthProof: string };
type Verify = (
  command: ReverificationCommand,
  send: (proof: string) => Promise<unknown>,
) => Promise<unknown>;
type AccountDeletionResult =
  | { kind: "accepted"; receipt: z.infer<typeof receiptSchema> }
  | { kind: "verification"; message: string }
  | { kind: "denied" | "unavailable" | "unconfirmed" | "cancelled" };

const eligibility = makeFunctionReference<"query", Record<string, never>, unknown>(
  "accountDeletion:eligibility",
);
const status = makeFunctionReference<"query", Record<string, never>, unknown>(
  "accountDeletion:status",
);
const ensureAdult = makeFunctionReference<"mutation", Record<string, never>, unknown>(
  "users:ensureCurrentAdult",
);
const request = makeFunctionReference<"mutation", RequestArgs, unknown>(action);

/** The adult caller supplies a scope that closes on route exit, lock or session loss. */
export function createAccountDeletionTransport(input: {
  environment: string | undefined;
  convexUrl: string;
  context: ReverificationContext;
  getContext: () => ReverificationContext | null;
  isActive: AccountStatusReadGuard;
  getToken: ReverificationClerkSession["getToken"];
  usesConvexAudience: boolean;
  fetch?: typeof fetch;
}) {
  const enabled = supportedEnvironment(input.environment);
  const context = { ...input.context };
  const current = () => {
    const now = input.getContext();
    return now?.userId === context.userId && now.sessionId === context.sessionId;
  };
  const requireCurrent = () => {
    if (!input.isActive()) throw new AdultReverificationError("cancelled");
    if (!current()) throw new AdultReverificationError("session_changed");
  };

  async function withClient<Result>(
    run: (client: ConvexHttpClient) => Promise<Result>,
    onDispatch?: () => void,
  ): Promise<Result> {
    requireCurrent();
    const token = await input.getToken({
      skipCache: true,
      ...(input.usesConvexAudience ? {} : { template: "convex" }),
    });
    requireCurrent();
    if (!token) throw new AdultReverificationError("session_missing");
    if (!tokenMatchesAdultSession(token, context)) {
      throw new AdultReverificationError("session_changed");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const result = await run(
        new ConvexHttpClient(input.convexUrl, {
          auth: token,
          logger: false,
          fetch: (url, init) => {
            requireCurrent();
            onDispatch?.();
            return (input.fetch ?? fetch)(url, {
              ...init,
              cache: "no-store",
              signal: controller.signal,
            });
          },
        }),
      );
      requireCurrent();
      return result;
    } finally {
      clearTimeout(timeout);
    }
  }

  return {
    async status(): Promise<AccountDeletionStatus> {
      if (!enabled) return { state: "unavailable" };
      try {
        return await withClient(async (client) => {
          const current = statusSchema.parse(await client.query(status, {}));
          if (current.state !== "unavailable" || input.isActive.allowBootstrap === false) {
            return current;
          }
          // A new adult may not have a local user yet. Bootstrap cannot re-enable a
          // disabled user, and adult content still requires an explicit active response.
          requireCurrent();
          await client.mutation(ensureAdult, {}, { skipQueue: true });
          requireCurrent();
          return statusSchema.parse(await client.query(status, {}));
        });
      } catch {
        return { state: "unavailable" };
      }
    },

    async eligibility(): Promise<z.infer<typeof eligibilitySchema>> {
      if (!enabled) return { state: "unavailable" };
      try {
        const response = await withClient((client) => client.query(eligibility, {}));
        const parsed = eligibilitySchema.safeParse(response);
        if (parsed.success) return parsed.data;
      } catch {
        // Only a valid server response can start an intent in the UI.
      }
      return { state: "unavailable" };
    },

    createIntent(verify: Verify, newRequestId = createChapterBoundaryRequestId) {
      const target =
        enabled &&
        accountDeletionRequestPayloadSchema.safeParse({
          requestId: newRequestId(),
        });
      let running = false;
      return async (): Promise<AccountDeletionResult | null> => {
        if (!input.isActive() || running) return null;
        if (!current()) return { kind: "denied" };
        if (!target || !target.success) return { kind: "unavailable" };
        running = true;
        let sent = false;
        let submitted = false;
        try {
          const response = await verify({ action, payload: { ...target.data } }, (proof) => {
            requireCurrent();
            if (submitted) throw new AdultReverificationError("busy");
            if (!isRecentAuthProofForAction(proof, action)) {
              throw new AdultReverificationError("malformed_response");
            }
            submitted = true;
            return withClient(
              (client) =>
                client.mutation(
                  request,
                  { ...target.data, recentAuthProof: proof },
                  {
                    skipQueue: true,
                  },
                ),
              () => {
                sent = true;
              },
            );
          });
          requireCurrent();
          if (!sent) return { kind: "unavailable" };
          return { kind: "accepted", receipt: receiptSchema.parse(response) };
        } catch (error) {
          if (!input.isActive()) return null;
          if (!current()) return { kind: "denied" };
          if (!sent && error instanceof AdultReverificationError) {
            if (error.code === "reverification_cancelled") return { kind: "cancelled" };
            if (error.code === "reverification_session_changed") return { kind: "denied" };
            return { kind: "verification", message: error.message };
          }
          const data: unknown = error instanceof ConvexError ? error.data : null;
          if (data && typeof data === "object" && "code" in data) {
            switch (data.code) {
              case "account_deletion_denied":
              case "account_deletion_ownership_required":
              case "account_deletion_membership_review":
              case "authentication_required":
              case "adult_not_registered":
              case "child_mode_locked":
                return { kind: "denied" };
              case "account_deletion_unavailable":
              case "account_deletion_request_invalid":
                return { kind: "unavailable" };
              case "recent_authentication_required":
                return {
                  kind: "verification",
                  message: "Verify your adult account again to request account deletion.",
                };
            }
          }
          return { kind: sent ? "unconfirmed" : "unavailable" };
        } finally {
          running = false;
        }
      };
    },
  };
}
