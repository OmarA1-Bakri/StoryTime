import { useAuth, useSession } from "@clerk/expo";
import { AudioSession } from "@livekit/react-native";
import { permissions } from "@livekit/react-native-webrtc";
import { makeFunctionReference } from "convex/server";
import { useConvex } from "convex/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import {
  createChapterEntryCoordinator,
  requestChapterToken,
  type ChapterEntryCoordinator,
  type ChapterEntryState,
} from "../../lib/chapterEntry";
import type { CallId } from "../../lib/foregroundCalls";
import type { RecordingRequest } from "../../lib/chapterRecording";
import { chapterSessionClient } from "./chapterSessionClient";
import { createLiveKitChapterRoom } from "./liveKitChapterRoom";

const chapterViewReference = makeFunctionReference<"query", { callId: CallId }, unknown>(
  "chapterView:read",
);
const recordingRead = makeFunctionReference<
  "query",
  { callId: CallId; participantSid: string },
  unknown
>("chapterRecording:read");
const recordingCommand = makeFunctionReference<"mutation", RecordingRequest, unknown>(
  "chapterRecording:command",
);

/**
 * Owns one chapter-entry coordinator for the current adult and call. The Clerk session is read
 * fresh only when an adult explicitly joins; a backgrounded app, authority change or unmount
 * invalidates any pending read or token before it can connect a room.
 */
export function useChapterEntry(
  account: string | null,
  callId: CallId,
  enabled: boolean,
  authorityRevision?: number,
  ending = false,
) {
  const client = useConvex();
  const { session } = useSession();
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const auth = useAuth();
  const authRef = useRef(auth);
  authRef.current = auth;

  const coordinatorRef = useRef<ChapterEntryCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = createChapterEntryCoordinator({
      transport: {
        read: (args) => client.query(chapterViewReference, args),
      },
      recording: {
        read: async (args, signal) => {
          const http = await chapterSessionClient(authRef.current, signal);
          return http ? http.query(recordingRead, args) : null;
        },
        command: async (args, signal) => {
          const http = await chapterSessionClient(authRef.current, signal);
          return http ? http.mutation(recordingCommand, args) : null;
        },
      },
      tokens: {
        fetch: async (args, signal) => {
          let sessionToken: string | null = null;
          try {
            sessionToken = (await sessionRef.current?.getToken({ skipCache: true })) ?? null;
          } catch {
            sessionToken = null;
          }
          return requestChapterToken({ ...args, sessionToken, signal });
        },
      },
      room: createLiveKitChapterRoom(undefined, {
        async permissionsGranted() {
          // The adult-only lobby is where the SDK may ask. The chapter only checks grants.
          const statuses = await Promise.all([
            permissions.query({ name: "camera" }),
            permissions.query({ name: "microphone" }),
          ]);
          return statuses.every((status) => status === permissions.RESULT.GRANTED);
        },
        startAudio: AudioSession.startAudioSession,
        stopAudio: AudioSession.stopAudioSession,
      }),
    });
  }
  const coordinator = coordinatorRef.current;
  const [state, setState] = useState<ChapterEntryState>(() => coordinator.getState());

  useLayoutEffect(() => coordinator.subscribe(setState), [coordinator]);
  useLayoutEffect(() => {
    void coordinator.bindAccount(account);
  }, [account, coordinator]);
  useLayoutEffect(() => {
    void coordinator.open(callId);
  }, [callId, coordinator]);
  useLayoutEffect(() => {
    void coordinator.setEnabled(enabled && Boolean(account));
  }, [account, enabled, coordinator]);
  useLayoutEffect(() => {
    coordinator.setCallAuthority(authorityRevision, ending);
  }, [authorityRevision, ending, coordinator]);
  useLayoutEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      coordinator.setForeground(next === "active");
    });
    const blur = AppState.addEventListener("blur", () => coordinator.setForeground(false));
    const focus = AppState.addEventListener("focus", () =>
      coordinator.setForeground(AppState.currentState === "active"),
    );
    coordinator.setForeground(AppState.currentState === "active");
    return () => {
      subscription.remove();
      blur.remove();
      focus.remove();
      coordinator.dispose();
    };
  }, [coordinator]);
  useEffect(() => {
    if (!enabled || !state.foreground) return;
    const timer = setInterval(() => {
      void coordinator.refresh();
    }, 3_000);
    return () => clearInterval(timer);
  }, [coordinator, enabled, state.foreground]);

  return { coordinator, state };
}
