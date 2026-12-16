import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import { accountDeletionRequestPayloadSchema } from "@storytime/validators";
import { z } from "zod";

export const accountDeletionEligibilitySchema = z
  .object({ state: z.enum(["eligible", "ownership_required", "membership_review", "unavailable"]) })
  .strict();

export const accountDeletionReceiptSchema = z
  .object({ state: z.literal("quarantined"), version: z.literal(1) })
  .strict();

const accountRemovalReviewSchema = z
  .object({ state: z.literal("review_required"), version: z.literal(1) })
  .strict();

export const accountStatusSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("active") }).strict(),
  accountDeletionReceiptSchema,
  accountRemovalReviewSchema,
  z.object({ state: z.literal("unavailable") }).strict(),
]);

export type AccountStatus =
  z.infer<typeof accountStatusSchema>["state"] | "unsupported" | "locked" | "failed";
export type FrozenAccountStatus = Extract<AccountStatus, "quarantined" | "review_required">;

export function isFrozenAccountStatus(status?: AccountStatus): status is FrozenAccountStatus {
  return status === "quarantined" || status === "review_required";
}

export function accountStatusAfterRead(
  frozen: FrozenAccountStatus | undefined,
  status: AccountStatus,
): AccountStatus {
  // An inconclusive read cannot reopen a workspace after a removal receipt.
  return !frozen || status === "locked" || isFrozenAccountStatus(status) ? status : frozen;
}

export type AccountDeletionPayload = z.infer<typeof accountDeletionRequestPayloadSchema>;
export type AccountDeletionReceipt = z.infer<typeof accountDeletionReceiptSchema>;
export type AccountDeletionEligibility = z.infer<typeof accountDeletionEligibilitySchema>;
export type AccountDeletionFailure =
  | "account_changed"
  | "locked"
  | "denied"
  | "unsupported"
  | "unavailable"
  | "invalid"
  | "recent_auth"
  | "rate_limited"
  | "ownership_required"
  | "membership_review"
  | "uncertain"
  | "cancelled";
export type AccountDeletionResult<T> =
  { ok: true; value: T } | { ok: false; reason: AccountDeletionFailure };

type Submission = AccountDeletionResult<AccountDeletionReceipt>;
type IntentActions = {
  verify: (attempt: () => Promise<Submission>) => Promise<Submission | null | undefined>;
  refreshSession: () => Promise<boolean>;
  request: (
    sessionId: string,
    payload: AccountDeletionPayload,
    canPrompt: boolean,
  ) => Promise<Submission>;
};

/** Create on confirmation and retain across retries until the session or confirmation changes. */
export function createAccountDeletionIntent(
  sessionId: string,
  currentSession: () => string | null | undefined,
) {
  const { requestId } = accountDeletionRequestPayloadSchema.parse({
    requestId: globalThis.crypto.randomUUID(),
  });
  let pending = false;
  let superseded = false;
  let accepted = false;

  function isCurrent() {
    superseded ||= currentSession() !== sessionId;
    return !superseded;
  }

  return {
    async submit({
      verify,
      refreshSession,
      request,
    }: IntentActions): Promise<Submission | undefined> {
      if (!isCurrent() || pending || accepted) return;
      pending = true;
      let attempts = 0;
      let promptRequired = false;
      let sent = false;
      let result: Submission;
      try {
        result = (await verify(async () => {
          if (!isCurrent()) return { ok: false, reason: "account_changed" };
          if (attempts > 0 && !promptRequired) return { ok: false, reason: "recent_auth" };
          const canPrompt = attempts++ === 0;
          promptRequired = false;
          if (!canPrompt && !(await refreshSession())) return { ok: false, reason: "recent_auth" };
          if (!isCurrent()) return { ok: false, reason: "account_changed" };
          sent = true;
          const reply = await request(sessionId, { requestId }, canPrompt);
          promptRequired = canPrompt && !reply.ok && reply.reason === "recent_auth";
          return reply;
        })) ?? { ok: false, reason: "cancelled" };
      } catch (error) {
        const reason = isReverificationCancelledError(error)
          ? "cancelled"
          : sent
            ? "uncertain"
            : "unavailable";
        result = { ok: false, reason };
      } finally {
        pending = false;
      }
      if (!isCurrent()) return;
      if (result.ok) accepted = true;
      return result;
    },
  };
}
