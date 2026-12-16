import { makeFunctionReference } from "convex/server";
import type { ConvexReactClient } from "convex/react";
import { useConvex } from "convex/react";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import {
  createCallRequestId,
  createCallsCoordinator,
  nativeCallPlatform,
  resolveCallEnvironment,
  type AdultId,
  type CallEnvironment,
  type CallId,
  type CallPlatform,
  type CallsCoordinator,
  type CallsState,
  type ForegroundCallsTransport,
} from "../../lib/foregroundCalls";
import type { FamilyId, ProfileId } from "../../lib/profileSetup";

const registerDevice = makeFunctionReference<
  "mutation",
  { environment: CallEnvironment; platform: CallPlatform },
  unknown
>("devices:register");
const recipientsReference = makeFunctionReference<
  "query",
  { familyId: FamilyId; profileId: ProfileId },
  unknown
>("callInbox:recipients");
const listReference = makeFunctionReference<"query", Record<string, never>, unknown>(
  "callInbox:list",
);
const detailReference = makeFunctionReference<"query", { callId: CallId }, unknown>(
  "callInbox:detail",
);
const acknowledgeReference = makeFunctionReference<
  "mutation",
  { callId: CallId; expectedVersion: number; requestId: string },
  unknown
>("callInbox:acknowledge");
const createReference = makeFunctionReference<
  "mutation",
  {
    familyId: FamilyId;
    profileId: ProfileId;
    recipientAdultId: AdultId;
    requestId: string;
  },
  unknown
>("calls:create");
const acceptReference = makeFunctionReference<
  "mutation",
  { callId: CallId; expectedVersion: number; requestId: string },
  unknown
>("calls:accept");
const declineReference = makeFunctionReference<
  "mutation",
  { callId: CallId; expectedVersion: number; requestId: string },
  unknown
>("calls:decline");
const cancelReference = makeFunctionReference<
  "mutation",
  { callId: CallId; expectedVersion: number; requestId: string },
  unknown
>("calls:cancel");

function transportFor(client: ConvexReactClient): ForegroundCallsTransport {
  return {
    registerDevice: (args) => client.mutation(registerDevice, args),
    recipients: (args) => client.query(recipientsReference, args),
    list: (args) => client.query(listReference, args),
    detail: (args) => client.query(detailReference, args),
    acknowledge: (args) => client.mutation(acknowledgeReference, args),
    create: (args) => client.mutation(createReference, args),
    accept: (args) => client.mutation(acceptReference, args),
    decline: (args) => client.mutation(declineReference, args),
    cancel: (args) => client.mutation(cancelReference, args),
  };
}

export type CallsPlatform = {
  platform: CallPlatform | null;
  environment: CallEnvironment;
};

export function callsPlatform(
  os: string,
  configuredEnvironment: string | undefined,
): CallsPlatform {
  return {
    platform: nativeCallPlatform(os),
    environment: resolveCallEnvironment(configuredEnvironment),
  };
}

/**
 * Owns one foreground-call coordinator for the signed-in adult session. An account change resets
 * every call view; the coordinator also invalidates in-flight reads when the app backgrounds or
 * the screen unmounts so no stale response can render against another account or screen state.
 */
export function useForegroundCalls(account: string | null) {
  const client = useConvex();
  const coordinatorRef = useRef<CallsCoordinator | null>(null);
  if (!coordinatorRef.current) {
    coordinatorRef.current = createCallsCoordinator({
      transport: transportFor(client),
      newId: createCallRequestId,
    });
  }
  const coordinator = coordinatorRef.current;
  const [state, setState] = useState<CallsState>(() => coordinator.getState());

  useEffect(() => coordinator.subscribe(setState), [coordinator]);
  useEffect(() => {
    coordinator.bindAccount(account);
  }, [account, coordinator]);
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

  return { coordinator, state };
}
