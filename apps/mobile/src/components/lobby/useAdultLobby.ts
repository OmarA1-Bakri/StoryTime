import { useSession } from "@clerk/expo";
import { makeFunctionReference } from "convex/server";
import { useConvex } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { useChildModeHandoff } from "../../lib/AuthRouter";
import {
  LobbyMediaRequestError,
  createAdultLobbyCoordinator,
  requestLobbyMediaGrant,
  type AdultLobbyCoordinator,
  type AdultLobbyState,
  type LobbyProofCommand,
} from "../../lib/adultLobby";
import { createCallRequestId, type CallId } from "../../lib/foregroundCalls";
import { useAdultReverification } from "../profile/AdultReverification";

const lobbyViewReference = makeFunctionReference<"query", { callId: CallId }, unknown>(
  "adultLobbyView:read",
);
const leaveReference = makeFunctionReference<
  "mutation",
  {
    callId: CallId;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
  },
  unknown
>("adultLobbyExit:leave");
const verifyReference = makeFunctionReference<
  "mutation",
  {
    callId: CallId;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
    callerConfirmed: true;
    recentAuthProof: string;
  },
  unknown
>("adultLobby:verify");
const acceptReference = makeFunctionReference<
  "mutation",
  {
    callId: CallId;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
    noticeVersion: string;
  },
  unknown
>("recordingOps:accept");
const refuseReference = makeFunctionReference<
  "mutation",
  {
    callId: CallId;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
    noticeVersion: string;
  },
  unknown
>("recordingOps:refuse");
const handoffReference = makeFunctionReference<
  "mutation",
  {
    callId: CallId;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
    callerConfirmed: true;
    recentAuthProof: string;
  },
  unknown
>("recordingOps:confirmHandoff");

/**
 * Owns one adult-lobby coordinator for the exact signed-in adult and call. The Clerk session is
 * refreshed only when camera and microphone are explicitly requested; a backgrounded app, account
 * switch or unmount invalidates any in-flight authorization before it can join.
 */
export function useAdultLobby(account: string | null, callId: CallId) {
  const client = useConvex();
  const { session } = useSession();
  const { runWithProof } = useAdultReverification();
  const runHandoff = useChildModeHandoff();
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const proveRef = useRef(runWithProof);
  proveRef.current = runWithProof;
  const handoffRef = useRef(runHandoff);
  handoffRef.current = runHandoff;

  const coordinatorRef = useRef<AdultLobbyCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = createAdultLobbyCoordinator({
      transport: {
        read: (args) => client.query(lobbyViewReference, args),
        leave: (args) => client.mutation(leaveReference, args),
        verify: (args) => client.mutation(verifyReference, args),
        accept: (args) => client.mutation(acceptReference, args),
        refuse: (args) => client.mutation(refuseReference, args),
        confirmHandoff: (args) =>
          handoffRef.current({ callId: args.callId, requestId: args.requestId }, () =>
            client.mutation(handoffReference, args),
          ),
      },
      media: {
        fetchGrant: async (args, signal) => {
          let sessionToken: string | null = null;
          try {
            sessionToken = (await sessionRef.current?.getToken({ skipCache: true })) ?? null;
          } catch {
            sessionToken = null;
          }
          const result = await requestLobbyMediaGrant({ ...args, sessionToken, signal });
          if (!result.ok) {
            throw new LobbyMediaRequestError(result.failure, result.retryAfterSeconds);
          }
          return result.grant;
        },
      },
      prove: (command: LobbyProofCommand) =>
        proveRef.current(command, async (recentAuthProof) => recentAuthProof),
      newId: createCallRequestId,
    });
  }
  const coordinator = coordinatorRef.current;
  const [state, setState] = useState<AdultLobbyState>(() => coordinator.getState());

  useEffect(() => coordinator.subscribe(setState), [coordinator]);
  useEffect(() => {
    coordinator.bindAccount(account);
  }, [account, coordinator]);
  useEffect(() => {
    if (account) void coordinator.open(callId);
  }, [account, callId, coordinator]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      coordinator.setForeground(next === "active");
    });
    coordinator.setForeground(AppState.currentState === "active" || AppState.currentState === null);
    return () => {
      subscription.remove();
      coordinator.dispose();
    };
  }, [coordinator]);
  useEffect(() => {
    if (!state.foreground) return;
    const timer = setInterval(() => {
      void coordinator.refresh();
    }, 2_000);
    return () => clearInterval(timer);
  }, [coordinator, state.foreground]);

  return { coordinator, state };
}
