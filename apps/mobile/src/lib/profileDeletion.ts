import {
  isRecentAuthProofForAction,
  profileDeletionRequestPayloadSchema,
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

const action = "profileDeletion:request";
const id = profileDeletionRequestPayloadSchema.shape.profileId;
const scope = { profileId: id, familyId: id };
const receiptFields = {
  status: z.enum(["quarantined", "partial"]),
  updatedAt: z.number().int().nonnegative().max(8_640_000_000_000_000),
};
const receipt = z.object(receiptFields).strict();
const options = z
  .object({
    profiles: z.array(
      z
        .object({
          ...scope,
          displayName: z.string().trim().min(1).max(40),
          role: z.enum(["owner", "guardian"]),
        })
        .strict(),
    ),
    receipts: z.array(z.object({ ...scope, ...receiptFields }).strict()),
  })
  .strict()
  .refine(({ profiles, receipts }) => {
    const ids = [...profiles, ...receipts].map(({ profileId }) => profileId);
    return new Set(ids).size === ids.length;
  });

export type ProfileRemovalOptions = z.infer<typeof options>;
export type ProfileRemovalReceipt = z.infer<typeof receipt>;
export type ProfileRemovalPayload = RecentAuthPayload<typeof action>;
type MutationArgs = ProfileRemovalPayload & { recentAuthProof: string };
type RemovalResult =
  | { kind: "accepted"; receipt: ProfileRemovalReceipt }
  | { kind: "cancelled" | "verification" | "denied" | "unavailable" | "unconfirmed" };

const list = makeFunctionReference<"query", Record<string, never>, unknown>(
  "profileDeletionOptions:list",
);
const readStatus = makeFunctionReference<"query", { profileId: string }, unknown>(
  "profileDeletion:status",
);
const request = makeFunctionReference<"mutation", MutationArgs, unknown>(action);

function sandbox(environment: string | undefined) {
  return environment === "development" || environment === "test";
}

function convexOrigin(value: string | undefined) {
  const url = normalizeReverificationApiBaseUrl(value);
  return url && new URL(url).origin === url ? url : null;
}

export function profileDeletionEnabled(
  environment: string | undefined,
  convexUrl: string | undefined,
  verificationUrl: string | undefined,
) {
  return (
    sandbox(environment) &&
    convexOrigin(convexUrl) !== null &&
    normalizeReverificationApiBaseUrl(verificationUrl) !== null
  );
}

export function createProfileDeletionTransport(input: {
  environment: string | undefined;
  convexUrl: string;
  context: ReverificationContext;
  getToken: ReverificationClerkSession["getToken"];
  usesConvexAudience: boolean;
  isActive: () => boolean;
  fetch?: typeof fetch;
}) {
  const url = convexOrigin(input.convexUrl);
  const enabled = sandbox(input.environment) && url !== null;
  const context = { ...input.context };
  const requireActive = () => {
    if (!input.isActive()) throw new AdultReverificationError("cancelled");
  };

  async function run<Result>(
    operation: (client: ConvexHttpClient) => Promise<Result>,
    onDispatch?: () => void,
  ) {
    if (!enabled || !url) throw new AdultReverificationError("unavailable");
    requireActive();
    const token = await input.getToken({
      skipCache: true,
      ...(input.usesConvexAudience ? {} : { template: "convex" }),
    });
    requireActive();
    if (!token || !tokenMatchesAdultSession(token, context)) {
      throw new AdultReverificationError("session_changed");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12_000);
    try {
      const client = new ConvexHttpClient(url, {
        auth: token,
        logger: false,
        fetch: (endpoint, init) => {
          requireActive();
          onDispatch?.();
          return (input.fetch ?? fetch)(endpoint, {
            ...init,
            cache: "no-store",
            redirect: "error",
            signal: controller.signal,
          });
        },
      });
      const value = await operation(client);
      requireActive();
      return value;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function status(profileId: string) {
    return receipt
      .nullable()
      .parse(await run((client) => client.query(readStatus, { profileId: id.parse(profileId) })));
  }

  return {
    async options() {
      return options.nullable().parse(await run((client) => client.query(list, {})));
    },
    status,
    async submit(
      value: ProfileRemovalPayload,
      verify: (
        command: ReverificationCommand,
        send: (proof: string) => Promise<unknown>,
      ) => Promise<unknown>,
    ): Promise<RemovalResult> {
      if (!enabled) return { kind: "unavailable" };
      const parsed = profileDeletionRequestPayloadSchema.safeParse(value);
      if (!parsed.success) return { kind: "unavailable" };
      const payload = parsed.data;
      let sent = false;
      try {
        requireActive();
        const result = await verify({ action, payload }, (recentAuthProof) => {
          if (!isRecentAuthProofForAction(recentAuthProof, action)) {
            throw new AdultReverificationError("malformed_response");
          }
          return run(
            (client) =>
              client.mutation(request, { ...payload, recentAuthProof }, { skipQueue: true }),
            () => {
              sent = true;
            },
          );
        });
        requireActive();
        return sent
          ? { kind: "accepted", receipt: receipt.parse(result) }
          : { kind: "verification" };
      } catch (error) {
        if (!input.isActive()) return { kind: "cancelled" };
        if (!sent) {
          return error instanceof AdultReverificationError &&
            error.code === "reverification_cancelled"
            ? { kind: "cancelled" }
            : { kind: "verification" };
        }
        const data: unknown = error instanceof ConvexError ? error.data : null;
        if (data && typeof data === "object" && "code" in data) {
          switch (data.code) {
            case "profile_deletion_denied":
              return { kind: "denied" };
            case "profile_deletion_unavailable":
              return { kind: "unavailable" };
            case "recent_authentication_required":
              return { kind: "verification" };
          }
        }
        try {
          const confirmed = await status(payload.profileId);
          if (confirmed) return { kind: "accepted", receipt: confirmed };
        } catch {
          // An unreadable status leaves the request uncertain.
        }
        return input.isActive() ? { kind: "unconfirmed" } : { kind: "cancelled" };
      }
    },
  };
}
