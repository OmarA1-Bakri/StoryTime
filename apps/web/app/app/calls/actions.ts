"use server";

import { childModeReturnPayloadSchema, recentAuthPayloadSchema } from "@storytime/validators";
import type { ChildModeReturnPayload } from "@storytime/validators";
import { reverificationError } from "@clerk/nextjs/server";
import { z } from "zod";
import {
  checkWebActionFreshness,
  issueWebActionAuthorization,
} from "../../api/adult/reverification/issuer";
import type { IssuanceResult } from "../../api/adult/reverification/issuer";
import { boundaryBindingSchema, boundaryCommandSchema } from "./chapter-boundary";
import type { BoundaryBinding, BoundaryCommand } from "./chapter-boundary";
import { chapterSetupBindingSchema, chapterSetupCommandSchema } from "./chapter-setup";
import type { ChapterSetupBinding, ChapterSetupCommand } from "./chapter-setup";
import { chapterTurnsBindingSchema, chapterTurnCommandSchema } from "./chapter-turns";
import type { ChapterTurnsBinding, ChapterTurnCommand } from "./chapter-turns";
import { callEnvironmentFrom, clerkCallBackend, loadCallWorkspace } from "./convex";
import {
  CallServerFailure,
  callCommandSchema,
  expectedVersionSchema,
  failure,
  opaqueIdSchema,
  requestIdSchema,
} from "./model";
import type { ActionResult } from "./model";
import { chapterRecordingBindingSchema, chapterRecordingCommandSchema } from "./recording";
import type { ChapterRecordingBinding, ChapterRecordingCommand } from "./recording";

const sessionIdSchema = z.string().min(1).max(256);
const acknowledgement = z.object({
  callId: opaqueIdSchema,
  expectedVersion: expectedVersionSchema,
  requestId: requestIdSchema,
});
const start = z.object({
  familyId: opaqueIdSchema,
  profileId: opaqueIdSchema,
  recipientAdultId: opaqueIdSchema,
  requestId: requestIdSchema,
});
const answer = z.object({
  callId: opaqueIdSchema,
  expectedVersion: expectedVersionSchema,
  requestId: requestIdSchema,
  action: callCommandSchema,
});
const target = z.object({
  familyId: opaqueIdSchema,
  profileId: opaqueIdSchema,
});
const lobbyCommand = z.object({
  callId: opaqueIdSchema,
  expectedCallVersion: expectedVersionSchema,
  expectedAuthorityRevision: z.number().int().positive().safe(),
  requestId: requestIdSchema,
});
const recordingCommand = lobbyCommand.extend({
  noticeVersion: z
    .string()
    .min(1)
    .max(128)
    .refine((value) => value === value.trim()),
});
const handoffIntent = lobbyCommand.pick({ callId: true, requestId: true });

function invalid(): { ok: false; reason: "invalid" } {
  return { ok: false, reason: "invalid" };
}

async function attempt<T>(run: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return failure(error);
  }
}

function issuanceFailure(result: Extract<IssuanceResult, { ok: false }>): never {
  switch (result.code) {
    case "recent_authentication_required":
      throw new CallServerFailure("recent_auth");
    case "rate_limited":
      throw new CallServerFailure("rate_limited");
    case "reverification_disabled":
    case "reverification_unavailable":
    case "invalid_request":
      throw new CallServerFailure("unavailable");
  }
}

/**
 * Only the first attempt of a user command may open a Clerk challenge. The client retries the
 * same server action after the challenge; that retry must return a stable failure instead of
 * prompting again forever.
 */
function challengeFailure(error: unknown, canPrompt: boolean) {
  const result = failure(error);
  return canPrompt && result.reason === "recent_auth"
    ? {
        ...result,
        ...reverificationError({ level: "first_factor", afterMinutes: 5 }),
      }
    : result;
}

async function proofFor(
  action: "adultLobby:verify" | "recordingOps:confirmHandoff",
  sessionId: string,
  payload: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
    callerConfirmed: true;
  },
) {
  const command = recentAuthPayloadSchema.safeParse({ action, payload });
  if (!command.success) throw new CallServerFailure("invalid");
  const issued = await issueWebActionAuthorization({
    command: command.data,
    expectedSession: sessionId,
  });
  if (!issued.ok) issuanceFailure(issued);
  return issued;
}

export async function loadCallsWorkspace(sessionId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  if (!session.success) return invalid();
  return attempt(async () => loadCallWorkspace(await clerkCallBackend(session.data)));
}

export async function registerCallsDevice(sessionId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  if (!session.success) return invalid();
  return attempt(async () => {
    const call = await clerkCallBackend(session.data);
    return call.registerDevice(callEnvironmentFrom());
  });
}

export async function loadCallsInbox(sessionId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  if (!session.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).inbox());
}

export async function loadAdultSafetyAlerts(sessionId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  if (!session.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).pendingSafetyAlerts());
}

export async function dismissAdultSafetyAlert(sessionId: string, callId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  const id = opaqueIdSchema.safeParse(callId);
  if (!session.success || !id.success) return invalid();
  return attempt(async () =>
    (await clerkCallBackend(session.data)).acknowledgeSafetyAlert(id.data),
  );
}

export async function loadCallRecipients(sessionId: string, familyId: string, profileId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  const ids = target.safeParse({ familyId, profileId });
  if (!session.success || !ids.success) return invalid();
  return attempt(async () =>
    (await clerkCallBackend(session.data)).recipients(ids.data.familyId, ids.data.profileId),
  );
}

export async function loadCallDetail(sessionId: string, callId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  const id = opaqueIdSchema.safeParse(callId);
  if (!session.success || !id.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).detail(id.data));
}

export async function acknowledgeIncomingCall(
  sessionId: string,
  input: {
    callId: string;
    expectedVersion: number;
    requestId: string;
  },
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = acknowledgement.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => {
    const call = await clerkCallBackend(session.data);
    return call.acknowledge(command.data);
  });
}

export async function startForegroundCall(
  sessionId: string,
  input: {
    familyId: string;
    profileId: string;
    recipientAdultId: string;
    requestId: string;
  },
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = start.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).create(command.data));
}

export async function answerForegroundCall(
  sessionId: string,
  input: {
    callId: string;
    expectedVersion: number;
    requestId: string;
    action: "accept" | "decline" | "cancel";
  },
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = answer.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).answer(command.data));
}

export async function loadAdultLobbyCall(sessionId: string, callId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  const id = opaqueIdSchema.safeParse(callId);
  if (!session.success || !id.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).lobby(id.data));
}

export async function loadChapterWaitingRoom(sessionId: string, callId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  const id = opaqueIdSchema.safeParse(callId);
  if (!session.success || !id.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).chapter(id.data);
  });
}

export async function loadChapterBoundary(sessionId: string, input: BoundaryBinding) {
  const session = sessionIdSchema.safeParse(sessionId);
  const binding = boundaryBindingSchema.safeParse(input);
  if (!session.success || !binding.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).chapterBoundary(binding.data);
  });
}

export async function changeChapterBoundary(sessionId: string, input: BoundaryCommand) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = boundaryCommandSchema.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).commandChapterBoundary(command.data);
  });
}

export async function loadChapterRecording(sessionId: string, input: ChapterRecordingBinding) {
  const session = sessionIdSchema.safeParse(sessionId);
  const binding = chapterRecordingBindingSchema.safeParse(input);
  if (!session.success || !binding.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).chapterRecording(binding.data);
  });
}

export async function loadChapterSetup(sessionId: string, input: ChapterSetupBinding) {
  const session = sessionIdSchema.safeParse(sessionId);
  const binding = chapterSetupBindingSchema.safeParse(input);
  if (!session.success || !binding.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).chapterSetup(binding.data);
  });
}

export async function loadChapterTurns(sessionId: string, input: ChapterTurnsBinding) {
  const session = sessionIdSchema.safeParse(sessionId);
  const binding = chapterTurnsBindingSchema.safeParse(input);
  if (!session.success || !binding.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).chapterTurns(binding.data);
  });
}

export async function changeChapterTurn(sessionId: string, input: ChapterTurnCommand) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = chapterTurnCommandSchema.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).commandChapterTurn(command.data);
  });
}

export async function changeChapterSetup(sessionId: string, input: ChapterSetupCommand) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = chapterSetupCommandSchema.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).commandChapterSetup(command.data);
  });
}

export async function changeChapterRecording(sessionId: string, input: ChapterRecordingCommand) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = chapterRecordingCommandSchema.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => {
    const environment = callEnvironmentFrom();
    if (environment !== "development" && environment !== "test") return null;
    return (await clerkCallBackend(session.data)).commandChapterRecording(command.data);
  });
}

export async function leaveAdultLobbyCall(
  sessionId: string,
  input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
  },
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = lobbyCommand.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).leaveLobby(command.data));
}

export async function verifyAdultLobbyCall(
  sessionId: string,
  input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
  },
  canPrompt = false,
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = lobbyCommand.safeParse(input);
  if (!session.success || !command.success) return invalid();
  try {
    const payload = { ...command.data, callerConfirmed: true } as const;
    const issued = await proofFor("adultLobby:verify", session.data, payload);
    const call = await clerkCallBackend(session.data, () => issued.convexToken);
    return {
      ok: true as const,
      value: await call.verifyLobby({
        ...command.data,
        recentAuthProof: issued.recentAuthProof,
      }),
    };
  } catch (error) {
    return challengeFailure(error, canPrompt);
  }
}

export async function acceptAdultRecordingNotice(
  sessionId: string,
  input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
    noticeVersion: string;
  },
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = recordingCommand.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).acceptRecording(command.data));
}

export async function refuseAdultRecordingNotice(
  sessionId: string,
  input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
    noticeVersion: string;
  },
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = recordingCommand.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).refuseRecording(command.data));
}

export async function confirmAdultLobbyHandoff(
  sessionId: string,
  input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    requestId: string;
  },
  canPrompt = false,
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = lobbyCommand.safeParse(input);
  if (!session.success || !command.success) return invalid();
  try {
    const payload = { ...command.data, callerConfirmed: true } as const;
    const issued = await proofFor("recordingOps:confirmHandoff", session.data, payload);
    const call = await clerkCallBackend(session.data, () => issued.convexToken);
    return {
      ok: true as const,
      value: await call.confirmHandoff({
        ...command.data,
        recentAuthProof: issued.recentAuthProof,
      }),
    };
  } catch (error) {
    return challengeFailure(error, canPrompt);
  }
}

export async function prepareAdultLobbyHandoff(sessionId: string, canPrompt: boolean) {
  const session = sessionIdSchema.safeParse(sessionId);
  if (!session.success) return invalid();
  try {
    const result = await checkWebActionFreshness({ expectedSession: session.data });
    if (!result.ok) issuanceFailure(result);
    return { ok: true as const, value: null };
  } catch (error) {
    return challengeFailure(error, canPrompt);
  }
}

export async function loadWebChildMode(sessionId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  if (!session.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).sessionMode());
}

export async function reconcileWebHandoff(
  sessionId: string,
  input: { callId: string; requestId: string },
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const command = handoffIntent.safeParse(input);
  if (!session.success || !command.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).reconcileHandoff(command.data));
}

export async function loadChildChapterStatus(sessionId: string, callId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  const id = opaqueIdSchema.safeParse(callId);
  if (!session.success || !id.success) return invalid();
  return attempt(async () => {
    const call = await clerkCallBackend(session.data);
    const mode = await call.sessionMode();
    if (mode.state !== "child" || mode.callId !== id.data) {
      throw new CallServerFailure("denied");
    }
    return call.childCallStatus(mode.callId);
  });
}

export async function stopChildChapter(sessionId: string, callId: string) {
  const session = sessionIdSchema.safeParse(sessionId);
  const id = opaqueIdSchema.safeParse(callId);
  if (!session.success || !id.success) return invalid();
  return attempt(async () => (await clerkCallBackend(session.data)).stopChildCall(id.data));
}

export async function returnWebSessionToAdult(
  sessionId: string,
  input: ChildModeReturnPayload,
  canPrompt = false,
) {
  const session = sessionIdSchema.safeParse(sessionId);
  const payload = childModeReturnPayloadSchema.safeParse(input);
  if (!session.success || !payload.success) return invalid();
  try {
    const command = { action: "childMode:returnToAdult", payload: payload.data } as const;
    const backend = await clerkCallBackend(session.data);
    const mode = await backend.sessionMode();
    if (
      mode.state !== "child" ||
      mode.lockId !== payload.data.lockId ||
      mode.revision !== payload.data.expectedRevision ||
      !mode.canReturn
    ) {
      throw new CallServerFailure("stale");
    }
    const issued = await issueWebActionAuthorization({ command, expectedSession: session.data });
    if (!issued.ok) issuanceFailure(issued);
    const call = await clerkCallBackend(session.data, () => issued.convexToken);
    const result = await call.returnToAdult({
      ...payload.data,
      recentAuthProof: issued.recentAuthProof,
    });
    return { ok: true as const, value: result };
  } catch (error) {
    return challengeFailure(error, canPrompt);
  }
}
