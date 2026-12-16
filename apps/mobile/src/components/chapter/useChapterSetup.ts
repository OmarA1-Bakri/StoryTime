import { makeFunctionReference } from "convex/server";
import { useConvex } from "convex/react";
import { useEffect, useRef, useState } from "react";
import {
  createChapterSetupCoordinator,
  type ChapterSetupCommandRequest,
  type ChapterSetupCoordinator,
  type ChapterSetupRole,
  type ChapterSetupState,
} from "../../lib/chapterSetup";
import type { CallId } from "../../lib/foregroundCalls";

const chapterSetupReadReference = makeFunctionReference<
  "query",
  { callId: CallId; participantSid: string },
  unknown
>("chapterSetup:read");

const chapterSetupCommandReference = makeFunctionReference<
  "mutation",
  ChapterSetupCommandRequest,
  unknown
>("chapterSetup:command");

const setupRefreshIntervalMs = 3_000;

/**
 * Owns one story-setup coordinator for the current restricted chapter participant. The Convex
 * client uses the existing adult session; the query and mutation are addressed only by the call and
 * the local LiveKit participant SID, so a replacement connection must obtain its own fresh setup
 * read before any choice can be shown or sent.
 */
export function useChapterSetup(input: {
  account: string | null;
  callId: CallId;
  participantSid: string;
  role: ChapterSetupRole;
  expectedAuthorityRevision: number;
  enabled: boolean;
  foreground: boolean;
}) {
  const client = useConvex();
  const coordinatorRef = useRef<ChapterSetupCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = createChapterSetupCoordinator({
      transport: {
        read: (args) => client.query(chapterSetupReadReference, args),
        command: (request) => client.mutation(chapterSetupCommandReference, request),
      },
    });
  }
  const coordinator = coordinatorRef.current;
  const [state, setState] = useState<ChapterSetupState>(() => coordinator.getState());

  useEffect(() => coordinator.subscribe(setState), [coordinator]);
  // Pause/close first. A participant replacement in the same commit must never inherit a stale
  // enabled flag and start a read that the screen no longer authorizes.
  useEffect(() => {
    void coordinator.setEnabled(input.enabled && input.account !== null);
  }, [coordinator, input.account, input.enabled]);
  useEffect(() => {
    void coordinator.setForeground(input.foreground);
  }, [coordinator, input.foreground]);
  useEffect(() => {
    void coordinator.open({
      callId: input.callId,
      participantSid: input.participantSid,
      role: input.role,
      expectedAuthorityRevision: input.expectedAuthorityRevision,
    });
  }, [
    coordinator,
    input.account,
    input.callId,
    input.participantSid,
    input.role,
    input.expectedAuthorityRevision,
  ]);
  useEffect(() => {
    void coordinator.setAuthorityRevision(input.expectedAuthorityRevision);
  }, [coordinator, input.expectedAuthorityRevision]);
  useEffect(() => {
    if (!input.enabled || input.account === null || !input.foreground) return;
    const timer = setInterval(() => {
      void coordinator.refresh();
    }, setupRefreshIntervalMs);
    return () => clearInterval(timer);
  }, [coordinator, input.account, input.enabled, input.foreground]);
  useEffect(() => {
    return () => coordinator.dispose();
  }, [coordinator]);

  return { coordinator, state };
}
