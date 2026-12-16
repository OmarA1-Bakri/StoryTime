import { isReverificationCancelledError } from "@clerk/nextjs/errors";
import type { preflightSetupActivation, submitSetup } from "./actions";
import type { Result } from "./model";

type SetupAttempt = () => Promise<Result>;

export function familySetupAttempt({
  form,
  requestId,
  accountIsCurrent,
  formIsCurrent,
  refreshSession,
  preflight,
  submit,
}: {
  form: FormData;
  requestId: string;
  accountIsCurrent: () => boolean;
  formIsCurrent: () => boolean;
  refreshSession: () => Promise<boolean>;
  preflight: (
    requestId: string,
    reference: Parameters<typeof preflightSetupActivation>[3],
    canPrompt: boolean,
  ) => ReturnType<typeof preflightSetupActivation>;
  submit: (form: FormData, canPrompt: boolean) => ReturnType<typeof submitSetup>;
}): SetupAttempt {
  let attempts = 0;
  return async () => {
    if (!accountIsCurrent()) return { ok: false, reason: "account_changed" };
    if (!formIsCurrent()) return { ok: false, reason: "stale" };
    if (attempts >= 2) return { ok: false, reason: "recent_auth" };
    const canPrompt = attempts++ === 0;
    if (!canPrompt) {
      const refreshed = await refreshSession();
      if (!accountIsCurrent()) return { ok: false, reason: "account_changed" };
      if (!formIsCurrent()) return { ok: false, reason: "stale" };
      if (!refreshed) return { ok: false, reason: "recent_auth" };
    }

    if (form.get("operation") === "activate") {
      const preflightResult = await preflight(
        requestId,
        { grantId: form.get("grantId"), expectedVersion: form.get("expectedVersion") },
        canPrompt,
      );
      if (!accountIsCurrent()) return { ok: false, reason: "account_changed" };
      if (preflightResult.ok && preflightResult.committed) return { ok: true };
      if (!formIsCurrent()) return { ok: false, reason: "stale" };
      if (!preflightResult.ok) return preflightResult;
    }

    const result = await submit(form, canPrompt);
    if (!accountIsCurrent()) return { ok: false, reason: "account_changed" };
    if (!result.ok && !formIsCurrent()) return { ok: false, reason: "stale" };
    return result;
  };
}

export async function completeFamilySetup(
  perform: (attempt: SetupAttempt) => Promise<Result | null>,
  attempt: SetupAttempt,
): Promise<Result> {
  try {
    return (await perform(attempt)) ?? { ok: false, reason: "verification_cancelled" };
  } catch (error) {
    return {
      ok: false,
      reason: isReverificationCancelledError(error) ? "verification_cancelled" : "unavailable",
    };
  }
}
