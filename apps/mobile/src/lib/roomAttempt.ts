import {
  fetchLiveKitCredentials,
  isStoryRoomSessionId,
  LiveKitCredentialError,
} from "./livekitCredentials";

export type RoomAttemptState =
  { status: "idle" | "joining" } | { status: "failed"; message: string };

export function createRoomAttempt(update: (state: RoomAttemptState) => void) {
  let active = false;
  let pending: AbortController | undefined;

  return {
    activate() {
      active = true;
      update({ status: "idle" });
    },
    cancel() {
      active = false;
      const attempt = pending;
      pending = undefined;
      attempt?.abort();
    },
    async join(sessionId: unknown, getToken: () => Promise<string | null>) {
      if (!active || pending) return;
      if (!isStoryRoomSessionId(sessionId)) {
        update({
          status: "failed",
          message: new LiveKitCredentialError("invalid_session").message,
        });
        return;
      }

      const attempt = new AbortController();
      pending = attempt;
      update({ status: "joining" });
      try {
        const token = await getToken();
        if (pending !== attempt) return;
        await fetchLiveKitCredentials({ sessionId }, token, attempt.signal);
      } catch (cause) {
        if (pending !== attempt) return;
        const message =
          cause instanceof LiveKitCredentialError
            ? cause.message
            : "Unable to join the story room. Try again.";
        update({ status: "failed", message });
      } finally {
        if (pending === attempt) pending = undefined;
      }
    },
  };
}
