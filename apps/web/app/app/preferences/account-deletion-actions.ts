"use server";

import { auth, reverificationError } from "@clerk/nextjs/server";
import { accountDeletionRequestPayloadSchema, childModeStateSchema } from "@storytime/validators";
import { cookies } from "next/headers";
import { z } from "zod";
import { issueWebActionAuthorization } from "../../api/adult/reverification/issuer";
import { sameSession } from "../calls/model";
import { handoffKey, parseHandoff } from "../child-mode/pending";
import {
  accountDeletionEligibilitySchema,
  accountDeletionReceiptSchema,
  accountStatusSchema,
  type AccountDeletionEligibility,
  type AccountDeletionFailure,
  type AccountDeletionReceipt,
  type AccountDeletionResult,
  type AccountStatus,
} from "./account-deletion-model";

const requestPath = "accountDeletion:request";
const statusPath = "accountDeletion:status";
const missingStatusQuery =
  /^(?:\[Request ID: [a-f0-9]+\] Server Error\r?\n)?Could not find public function for 'accountDeletion:status'(?=\.|\r?\n|$)/;

const envelopeSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.unknown() }),
  z.object({
    status: z.literal("error"),
    errorData: z.object({ code: z.string() }).optional(),
    errorMessage: z.string().optional(),
  }),
]);

const codes = new Map<string, AccountDeletionFailure>([
  ["authentication_required", "denied"],
  ["adult_not_registered", "denied"],
  ["adult_identity_inactive", "denied"],
  ["adult_identity_deleted", "denied"],
  ["child_mode_locked", "locked"],
  ["child_mode_session_unavailable", "denied"],
  ["recent_authentication_required", "recent_auth"],
  ["account_deletion_ownership_required", "ownership_required"],
  ["account_deletion_membership_review", "membership_review"],
  ["account_deletion_unavailable", "unavailable"],
  ["account_deletion_request_invalid", "invalid"],
]);

class DeletionFailure extends Error {
  constructor(readonly reason: AccountDeletionFailure) {
    super("Account removal request failed");
  }
}

async function requireSession(expectedSession: string) {
  const session = await auth();
  if (!session.userId || !sameSession(expectedSession, session.sessionId)) {
    throw new DeletionFailure("account_changed");
  }
  const jar = await cookies();
  if (parseHandoff(jar.get(handoffKey(expectedSession))?.value)) {
    throw new DeletionFailure("locked");
  }
  return session;
}

async function connect(expectedSession: string) {
  if (process.env.APP_ENV !== "development" && process.env.APP_ENV !== "test") {
    throw new DeletionFailure("unsupported");
  }
  const session = await requireSession(expectedSession);
  const origin = new URL(process.env.NEXT_PUBLIC_CONVEX_URL ?? "");
  const local =
    origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname);
  if ((!local && origin.protocol !== "https:") || origin.href !== origin.origin + "/") {
    throw new DeletionFailure("unavailable");
  }
  const audience = session.sessionClaims?.aud;
  const token = await (audience === "convex" ||
  (Array.isArray(audience) && audience.includes("convex"))
    ? session.getToken()
    : session.getToken({ template: "convex" }));
  if (!token) throw new DeletionFailure("denied");
  const ordinaryToken = token;

  async function send<T>(
    kind: "query" | "mutation",
    path: string,
    args: Record<string, unknown>,
    schema: z.ZodType<T>,
    authorization: string = ordinaryToken,
  ): Promise<T> {
    const response = await fetch(new URL("/api/" + kind, origin), {
      method: "POST",
      headers: { Authorization: "Bearer " + authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 401 || response.status === 403) throw new DeletionFailure("denied");
    if (!response.ok && response.status !== 560)
      throw new Error("Account removal response unavailable");
    const reply = envelopeSchema.parse(await response.json());
    if (reply.status === "error") {
      if (
        response.status === 560 &&
        path === statusPath &&
        !reply.errorData &&
        missingStatusQuery.test(reply.errorMessage ?? "")
      ) {
        throw new DeletionFailure("unsupported");
      }
      const reason = reply.errorData && codes.get(reply.errorData.code);
      if (reason) throw new DeletionFailure(reason);
    }
    if (!response.ok || reply.status !== "success")
      throw new Error("Account removal response unavailable");
    return schema.parse(reply.value);
  }

  async function requireAdultMode() {
    const mode = await send("query", "childMode:state", {}, childModeStateSchema);
    if (mode.state !== "adult") throw new DeletionFailure("locked");
  }

  await requireAdultMode();
  return { send, requireAdultMode, userId: session.userId };
}

async function accountStatus(
  expectedSession: string,
  allowBootstrap: boolean,
): Promise<AccountStatus> {
  try {
    const { send, requireAdultMode, userId } = await connect(expectedSession);
    const status = () => send("query", statusPath, {}, accountStatusSchema);
    let { state } = await status().catch((error: unknown) => {
      if (error instanceof DeletionFailure && error.reason === "unsupported") {
        return { state: "unsupported" } as const;
      }
      throw error;
    });
    await requireAdultMode();
    if ((await requireSession(expectedSession)).userId !== userId) return "failed";
    if (state !== "unavailable" || allowBootstrap !== true) return state;

    // The existing trusted bootstrap denies disabled identities. Always recheck before admission.
    await send("mutation", "users:ensureCurrentAdult", {}, z.string().min(1));
    ({ state } = await status());
    await requireAdultMode();
    return (await requireSession(expectedSession)).userId === userId ? state : "failed";
  } catch (error) {
    if (error instanceof DeletionFailure) {
      if (error.reason === "unsupported" || error.reason === "locked") return error.reason;
    }
    return "failed";
  }
}

export async function readAccountStatus(expectedSession: string): Promise<AccountStatus> {
  return accountStatus(expectedSession, false);
}

export async function bootstrapAccountStatus(expectedSession: string): Promise<AccountStatus> {
  return accountStatus(expectedSession, true);
}

export async function readAccountDeletionEligibility(
  expectedSession: string,
): Promise<AccountDeletionResult<AccountDeletionEligibility>> {
  try {
    const { send, requireAdultMode } = await connect(expectedSession);
    const value = await send(
      "query",
      "accountDeletion:eligibility",
      {},
      accountDeletionEligibilitySchema,
    );
    await requireAdultMode();
    return { ok: true, value };
  } catch (error) {
    return { ok: false, reason: error instanceof DeletionFailure ? error.reason : "unavailable" };
  }
}

function recentAuthFailure(canPrompt: boolean): AccountDeletionResult<never> {
  const result = { ok: false, reason: "recent_auth" } as const;
  return canPrompt
    ? { ...reverificationError({ level: "first_factor", afterMinutes: 5 }), ...result }
    : result;
}

export async function submitAccountDeletion(
  expectedSession: string,
  input: unknown,
  canPrompt = false,
): Promise<AccountDeletionResult<AccountDeletionReceipt>> {
  const payload = accountDeletionRequestPayloadSchema.safeParse(input);
  if (!payload.success) return { ok: false, reason: "invalid" };
  let submitted = false;
  try {
    const { send, userId } = await connect(expectedSession);
    const issued = await issueWebActionAuthorization({
      command: { action: requestPath, payload: payload.data },
      expectedSession,
    });
    if ((await requireSession(expectedSession)).userId !== userId) {
      return { ok: false, reason: "account_changed" };
    }
    if (!issued.ok) {
      switch (issued.code) {
        case "recent_authentication_required":
          return recentAuthFailure(canPrompt === true);
        case "invalid_request":
          return { ok: false, reason: "invalid" };
        case "rate_limited":
          return { ok: false, reason: "rate_limited" };
        case "reverification_disabled":
          return { ok: false, reason: "unsupported" };
        case "reverification_unavailable":
          return { ok: false, reason: "unavailable" };
      }
    }
    submitted = true;
    const value = await send(
      "mutation",
      requestPath,
      { requestId: payload.data.requestId, recentAuthProof: issued.recentAuthProof },
      accountDeletionReceiptSchema,
      issued.convexToken,
    );
    return { ok: true, value };
  } catch (error) {
    if (error instanceof DeletionFailure) {
      if (error.reason === "recent_auth") return recentAuthFailure(canPrompt === true);
      return { ok: false, reason: error.reason };
    }
    return { ok: false, reason: submitted ? "uncertain" : "unavailable" };
  }
}
