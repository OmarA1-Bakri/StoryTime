import { makeFunctionReference } from "convex/server";
import { useConvex } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";
import {
  createChapterBoundaryCoordinator,
  type ChapterBoundaryCommandArgs,
  type ChapterBoundaryCoordinator,
  type ChapterBoundaryRole,
  type ChapterBoundaryState,
} from "../../lib/chapterBoundary";
import type { CallId } from "../../lib/foregroundCalls";

const chapterBoundaryReadReference = makeFunctionReference<
  "query",
  { callId: CallId; participantSid: string },
  unknown
>("chapterBoundary:read");

const chapterBoundaryCommandReference = makeFunctionReference<
  "mutation",
  ChapterBoundaryCommandArgs,
  unknown
>("chapterBoundary:command");

const boundaryRefreshIntervalMs = 3_000;

/**
 * Owns one recording-notice coordinator for the connected chapter participant. The Convex client
 * is authenticated by the existing adult session; the query and mutation are addressed only by the
 * call and the local LiveKit participant SID. A background, participant replacement or unmount
 * invalidates every in-flight result before it can enable an acknowledgment.
 */
export function useChapterBoundary(input: {
  account: string | null;
  callId: CallId;
  participantSid: string;
  role: ChapterBoundaryRole;
  expectedVersion: number;
  expectedAuthorityRevision: number;
  enabled: boolean;
  foreground: boolean;
}) {
  const client = useConvex();
  const coordinatorRef = useRef<ChapterBoundaryCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = createChapterBoundaryCoordinator({
      transport: {
        read: (args) => client.query(chapterBoundaryReadReference, args),
        command: (args) => client.mutation(chapterBoundaryCommandReference, args),
      },
      announce: (text) => {
        AccessibilityInfo.announceForAccessibility(text);
      },
    });
  }
  const coordinator = coordinatorRef.current;
  const [state, setState] = useState<ChapterBoundaryState>(() => coordinator.getState());

  useEffect(() => coordinator.subscribe(setState), [coordinator]);
  useEffect(() => {
    void coordinator.open({
      callId: input.callId,
      participantSid: input.participantSid,
      role: input.role,
      expectedVersion: input.expectedVersion,
      expectedAuthorityRevision: input.expectedAuthorityRevision,
    });
  }, [
    coordinator,
    input.account,
    input.callId,
    input.participantSid,
    input.role,
    input.expectedVersion,
    input.expectedAuthorityRevision,
  ]);
  useEffect(() => {
    void coordinator.setEnabled(input.enabled && input.account !== null);
  }, [coordinator, input.account, input.enabled]);
  useEffect(() => {
    void coordinator.setForeground(input.foreground);
  }, [coordinator, input.foreground]);
  useEffect(() => {
    if (!input.enabled || input.account === null || !input.foreground) return;
    const timer = setInterval(() => {
      void coordinator.refresh();
    }, boundaryRefreshIntervalMs);
    return () => clearInterval(timer);
  }, [coordinator, input.account, input.enabled, input.foreground]);
  useEffect(() => {
    return () => coordinator.dispose();
  }, [coordinator]);

  return { coordinator, state };
}
