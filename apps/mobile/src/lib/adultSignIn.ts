import type { useSSO } from "@clerk/expo";

export const adultSignInCallbackPath = "onboarding";

export type AdultSignInStrategy = "oauth_google" | "oauth_apple";

type AdultSignInState =
  | { status: "idle" | "settling" | "canceled" | "incomplete" | "failed" | "unconfirmed" }
  | { status: "connecting" | "activating"; strategy: AdultSignInStrategy };

type StartSSOFlow = ReturnType<typeof useSSO>["startSSOFlow"];

export function createAdultSignInAttempt() {
  let state: AdultSignInState = { status: "idle" };
  let pending: AbortController | undefined;
  const listeners = new Set<() => void>();

  function update(next: AdultSignInState) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    abandon() {
      if (pending) {
        pending.abort();
        update({ status: "settling" });
      } else if (state.status !== "idle") {
        update({ status: "idle" });
      }
    },
    async start(strategy: AdultSignInStrategy, redirectUrl: string, startSSOFlow: StartSSOFlow) {
      if (pending) return;

      const attempt = new AbortController();
      pending = attempt;
      update({ status: "connecting", strategy });

      try {
        const { authSessionResult, createdSessionId, setActive } = await startSSOFlow({
          strategy,
          redirectUrl,
        });
        if (attempt.signal.aborted) return;

        if (authSessionResult?.type === "cancel" || authSessionResult?.type === "dismiss") {
          update({ status: "canceled" });
          return;
        }

        if (
          authSessionResult?.type !== "success" ||
          authSessionResult.url.split(/[?#]/, 1)[0] !== redirectUrl ||
          !createdSessionId ||
          !setActive
        ) {
          update({ status: "incomplete" });
          return;
        }

        update({ status: "activating", strategy });
        await setActive({ session: createdSessionId });
        if (!attempt.signal.aborted) update({ status: "unconfirmed" });
      } catch {
        if (!attempt.signal.aborted) update({ status: "failed" });
      } finally {
        // Clerk and Expo share an SSO/browser session. Keep the lock until their work settles.
        pending = undefined;
        if (attempt.signal.aborted) update({ status: "idle" });
      }
    },
  };
}
