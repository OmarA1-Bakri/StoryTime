import type { LobbyMediaAdapter } from "../../../app/app/calls/lobby";
import { initialMediaSnapshot } from "../../../app/app/calls/lobby";
import type { ConnectChapterRoom } from "../../../app/app/calls/chapter";
import { initialChapterMediaSnapshot } from "../../../app/app/calls/chapter";

async function event(kind: string, identity: string) {
  const response = await fetch("/fixture/media", {
    method: "POST",
    body: JSON.stringify({ kind, identity }),
  });
  if (!response.ok) throw new Error("Synthetic media event failed");
  return response;
}

export function createLiveKitMediaAdapter(): LobbyMediaAdapter {
  return {
    async connect({ token, signal, onChange }) {
      signal.throwIfAborted();
      await event("join", token);
      const snapshot = { ...initialMediaSnapshot(), connection: "connected" as const };
      onChange(snapshot);
      return {
        async setCameraEnabled(enabled) {
          snapshot.cameraEnabled = enabled;
          onChange({ ...snapshot });
        },
        async setMicrophoneEnabled(enabled) {
          snapshot.microphoneEnabled = enabled;
          onChange({ ...snapshot });
        },
        async pauseForHandoff() {
          onChange({ ...snapshot, cameraEnabled: false, microphoneEnabled: false });
        },
        async disconnect() {
          await event("disconnect", token);
        },
      };
    },
  };
}

export function createLiveKitChapterConnector(): ConnectChapterRoom {
  return async ({ token }, signal) => {
    signal.throwIfAborted();
    const joined = await event("chapter-join", token);
    const { participantSid } = (await joined.json()) as { participantSid: string };
    signal.throwIfAborted();

    let snapshot = { ...initialChapterMediaSnapshot(), connection: "connected" as const };
    const listeners = new Set<() => void>();
    const emit = (patch: Partial<typeof snapshot>) => {
      snapshot = { ...snapshot, ...patch };
      for (const listener of listeners) listener();
    };
    const permissionChanged = async () => {
      const response = await event("chapter-permission", token);
      const { allowed } = (await response.json()) as { allowed: boolean };
      emit({ canPublish: allowed, canSubscribe: allowed });
    };
    window.addEventListener("paired:chapter-permission", permissionChanged);

    return {
      participantSid,
      getMedia: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async startMedia() {
        if (!snapshot.canPublish || !snapshot.canSubscribe) {
          throw new Error("Synthetic chapter permissions have not arrived");
        }
        await event("chapter-publish", token);
        emit({ cameraEnabled: true, microphoneEnabled: true, remoteParticipants: 1 });
      },
      async stopMedia() {
        emit({ cameraEnabled: false, microphoneEnabled: false });
      },
      async disconnect() {
        window.removeEventListener("paired:chapter-permission", permissionChanged);
        listeners.clear();
        snapshot = { ...snapshot, cameraEnabled: false, microphoneEnabled: false };
      },
    };
  };
}
