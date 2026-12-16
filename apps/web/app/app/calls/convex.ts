import { auth } from "@clerk/nextjs/server";
import { childModeStateSchema, type ChildModeReturnPayload } from "@storytime/validators";
import { z } from "zod";
import { boundaryViewSchema } from "./chapter-boundary";
import type { BoundaryBinding, BoundaryCommand, BoundaryView } from "./chapter-boundary";
import { chapterViewSchema } from "./chapter";
import type { ChapterView } from "./chapter";
import {
  chapterSetupBindingSchema,
  chapterSetupCommandSchema,
  chapterSetupViewSchema,
} from "./chapter-setup";
import type { ChapterSetupBinding, ChapterSetupCommand, ChapterSetupView } from "./chapter-setup";
import {
  chapterTurnCommandSchema,
  chapterTurnsBindingSchema,
  chapterTurnsViewSchema,
} from "./chapter-turns";
import type { ChapterTurnCommand, ChapterTurnsBinding, ChapterTurnsView } from "./chapter-turns";
import {
  CallServerFailure,
  adultSafetyAlertSchema,
  adultSchema,
  callSummarySchema,
  callStatusSchema,
  callViewSchema,
  deviceSummarySchema,
  failureFromCode,
  familySchema,
  opaqueIdSchema,
  profileSchema,
  recipientSchema,
  requestIdSchema,
  sameSession,
} from "./model";
import type {
  CallCommand,
  CallDevice,
  CallRecipient,
  CallSummary,
  CallView,
  CallWorkspace,
} from "./model";
import {
  adultLobbyViewSchema,
  lobbyCommandResultSchema,
  recordingDecisionResultSchema,
} from "./lobby";
import type {
  AdultLobbyView,
  LobbyCommandInput,
  LobbyCommandResult,
  RecordingDecisionResult,
} from "./lobby";
import {
  chapterRecordingBindingSchema,
  chapterRecordingCommandSchema,
  chapterRecordingViewSchema,
} from "./recording";
import type {
  ChapterRecordingBinding,
  ChapterRecordingCommand,
  ChapterRecordingView,
} from "./recording";

/** The server derives this from APP_ENV; the browser never chooses it. */
export const callEnvironmentSchema = z.enum(["development", "test", "preview", "production"]);
export type CallEnvironment = z.infer<typeof callEnvironmentSchema>;

const envelope = z.discriminatedUnion("status", [
  z.object({ status: z.literal("success"), value: z.unknown() }),
  z.object({
    status: z.literal("error"),
    errorData: z.object({ code: z.string() }).optional().catch(undefined),
  }),
]);

function backendOrigin() {
  const parsed = z.string().url().safeParse(process.env.NEXT_PUBLIC_CONVEX_URL);
  if (!parsed.success) throw new CallServerFailure("unavailable");
  const url = new URL(parsed.data);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const local = url.protocol === "http:" && loopback && process.env.APP_ENV !== "production";
  if (
    (url.protocol !== "https:" && !local) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    throw new CallServerFailure("unavailable");
  }
  return url.origin;
}

export function callEnvironmentFrom(value: string | undefined = process.env.APP_ENV) {
  const parsed = callEnvironmentSchema.safeParse(value);
  if (!parsed.success) throw new CallServerFailure("unavailable");
  return parsed.data;
}

export type CallBackend = {
  currentAdult(): Promise<{ _id: string } | null>;
  families(): Promise<{ _id: string; createdAt: number }[]>;
  profiles(): Promise<{ _id: string; familyId: string; displayName: string }[]>;
  registerDevice(environment: CallEnvironment): Promise<CallDevice>;
  recipients(familyId: string, profileId: string): Promise<CallRecipient[]>;
  inbox(): Promise<CallView[]>;
  detail(callId: string): Promise<CallView | null>;
  acknowledge(input: {
    callId: string;
    expectedVersion: number;
    requestId: string;
  }): Promise<CallView>;
  create(input: {
    familyId: string;
    profileId: string;
    recipientAdultId: string;
    requestId: string;
  }): Promise<CallSummary>;
  answer(input: {
    callId: string;
    expectedVersion: number;
    requestId: string;
    action: CallCommand;
  }): Promise<CallSummary>;
  lobby(callId: string): Promise<AdultLobbyView | null>;
  chapter(callId: string): Promise<ChapterView | null>;
  chapterBoundary(input: BoundaryBinding): Promise<BoundaryView | null>;
  commandChapterBoundary(input: BoundaryCommand): Promise<BoundaryView | null>;
  chapterRecording(input: ChapterRecordingBinding): Promise<ChapterRecordingView | null>;
  commandChapterRecording(input: ChapterRecordingCommand): Promise<ChapterRecordingView | null>;
  chapterSetup(input: ChapterSetupBinding): Promise<ChapterSetupView | null>;
  commandChapterSetup(input: ChapterSetupCommand): Promise<ChapterSetupView | null>;
  chapterTurns(input: ChapterTurnsBinding): Promise<ChapterTurnsView | null>;
  commandChapterTurn(input: ChapterTurnCommand): Promise<ChapterTurnsView | null>;
  leaveLobby(input: LobbyCommandInput): Promise<LobbyCommandResult>;
  verifyLobby(input: LobbyCommandInput & { recentAuthProof?: string }): Promise<LobbyCommandResult>;
  acceptRecording(
    input: LobbyCommandInput & { noticeVersion: string },
  ): Promise<RecordingDecisionResult>;
  refuseRecording(
    input: LobbyCommandInput & { noticeVersion: string },
  ): Promise<RecordingDecisionResult>;
  confirmHandoff(
    input: LobbyCommandInput & { recentAuthProof?: string },
  ): Promise<RecordingDecisionResult>;
};

/**
 * A server-only Convex transport bound to the exact Clerk session that rendered the page. The
 * browser receives neither the token nor an alternate session argument it can substitute.
 */
export async function clerkCallBackend(
  expectedSession: string,
  tokenOverride?: () => string | undefined,
) {
  const session = await auth();
  if (!session.userId || !sameSession(expectedSession, session.sessionId)) {
    throw new CallServerFailure("account_changed");
  }
  const origin = backendOrigin();
  const audience = session.sessionClaims?.aud;
  const defaultHasConvexAudience =
    audience === "convex" || (Array.isArray(audience) && audience.includes("convex"));
  const issuedToken = tokenOverride?.();
  let ordinaryToken: Promise<string | null> | undefined;
  const token = await (issuedToken ??
    (ordinaryToken ??= defaultHasConvexAudience
      ? session.getToken()
      : session.getToken({ template: "convex" })));
  if (!token) throw new CallServerFailure("session");

  async function post<T>(
    kind: "query" | "mutation",
    path: string,
    args: Record<string, unknown>,
    schema: z.ZodType<T>,
  ): Promise<T> {
    let response: Response;
    try {
      response = await fetch(`${origin}/api/${kind}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new CallServerFailure("unavailable");
    }
    if (response.status === 401 || response.status === 403) {
      throw new CallServerFailure("session");
    }
    // Convex uses 560 for application-level failures with a JSON envelope.
    if (!response.ok && response.status !== 560) {
      throw new CallServerFailure("unavailable");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new CallServerFailure("unavailable");
    }
    const parsed = envelope.safeParse(body);
    if (!parsed.success) throw new CallServerFailure("unavailable");
    if (parsed.data.status === "error") {
      throw new CallServerFailure(failureFromCode(parsed.data.errorData?.code ?? ""));
    }
    const value = schema.safeParse(parsed.data.value);
    if (!value.success) throw new CallServerFailure("unavailable");
    return value.data;
  }

  const commandArgs = (input: { callId: string; expectedVersion: number; requestId: string }) => {
    if (!requestIdSchema.safeParse(input.requestId).success) {
      throw new CallServerFailure("invalid");
    }
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) {
      throw new CallServerFailure("invalid");
    }
    return {
      callId: input.callId,
      expectedVersion: input.expectedVersion,
      requestId: input.requestId,
    };
  };

  const lobbyCommandArgs = (input: LobbyCommandInput) => {
    if (!requestIdSchema.safeParse(input.requestId).success) {
      throw new CallServerFailure("invalid");
    }
    if (
      !Number.isSafeInteger(input.expectedCallVersion) ||
      input.expectedCallVersion < 1 ||
      !Number.isSafeInteger(input.expectedAuthorityRevision) ||
      input.expectedAuthorityRevision < 1
    ) {
      throw new CallServerFailure("invalid");
    }
    return {
      callId: input.callId,
      expectedCallVersion: input.expectedCallVersion,
      expectedAuthorityRevision: input.expectedAuthorityRevision,
      requestId: input.requestId,
    };
  };

  const proof = (value: string | undefined) => {
    if (value === undefined) return {};
    if (value.length === 0 || value.length > 4_096) throw new CallServerFailure("invalid");
    return { recentAuthProof: value };
  };

  const call: CallBackend = {
    currentAdult: () => post("query", "users:getCurrent", {}, adultSchema),
    families: () => post("query", "families:listMine", {}, z.array(familySchema)),
    profiles: () => post("query", "profiles:listMine", {}, z.array(profileSchema)),
    registerDevice: (environment) =>
      post("mutation", "devices:register", { environment, platform: "web" }, deviceSummarySchema),
    recipients: (familyId, profileId) =>
      post("query", "callInbox:recipients", { familyId, profileId }, z.array(recipientSchema)),
    inbox: () => post("query", "callInbox:list", {}, z.array(callViewSchema)),
    detail: (callId) => post("query", "callInbox:detail", { callId }, callViewSchema.nullable()),
    acknowledge: (input) =>
      post("mutation", "callInbox:acknowledge", commandArgs(input), callViewSchema),
    create: async (input) => {
      if (!requestIdSchema.safeParse(input.requestId).success) {
        throw new CallServerFailure("invalid");
      }
      return post(
        "mutation",
        "calls:create",
        {
          familyId: input.familyId,
          profileId: input.profileId,
          recipientAdultId: input.recipientAdultId,
          requestId: input.requestId,
        },
        callSummarySchema,
      );
    },
    answer: async (input) => {
      const command = commandArgs(input);
      return post("mutation", `calls:${input.action}`, command, callSummarySchema);
    },
    lobby: (callId) => {
      if (!opaqueIdSchema.safeParse(callId).success) {
        throw new CallServerFailure("invalid");
      }
      return post("query", "adultLobbyView:read", { callId }, adultLobbyViewSchema.nullable());
    },
    chapter: (callId) =>
      post("query", "chapterView:read", { callId }, chapterViewSchema.nullable()),
    chapterBoundary: (input) =>
      post("query", "chapterBoundary:read", input, boundaryViewSchema.nullable()),
    commandChapterBoundary: (input) =>
      post("mutation", "chapterBoundary:command", input, boundaryViewSchema.nullable()),
    chapterRecording: (input) => {
      const parsed = chapterRecordingBindingSchema.safeParse(input);
      if (!parsed.success) throw new CallServerFailure("invalid");
      return post(
        "query",
        "chapterRecording:read",
        parsed.data,
        chapterRecordingViewSchema.nullable(),
      );
    },
    commandChapterRecording: (input) => {
      const parsed = chapterRecordingCommandSchema.safeParse(input);
      if (!parsed.success) throw new CallServerFailure("invalid");
      return post(
        "mutation",
        "chapterRecording:command",
        parsed.data,
        chapterRecordingViewSchema.nullable(),
      );
    },
    chapterSetup: (input) => {
      const parsed = chapterSetupBindingSchema.safeParse(input);
      if (!parsed.success) throw new CallServerFailure("invalid");
      return post("query", "chapterSetup:read", parsed.data, chapterSetupViewSchema.nullable());
    },
    commandChapterSetup: (input) => {
      const parsed = chapterSetupCommandSchema.safeParse(input);
      if (!parsed.success) throw new CallServerFailure("invalid");
      return post(
        "mutation",
        "chapterSetup:command",
        parsed.data,
        chapterSetupViewSchema.nullable(),
      );
    },
    chapterTurns: (input) => {
      const parsed = chapterTurnsBindingSchema.safeParse(input);
      if (!parsed.success) throw new CallServerFailure("invalid");
      return post("query", "chapterTurns:read", parsed.data, chapterTurnsViewSchema.nullable());
    },
    commandChapterTurn: (input) => {
      const parsed = chapterTurnCommandSchema.safeParse(input);
      if (!parsed.success) throw new CallServerFailure("invalid");
      return post(
        "mutation",
        "chapterTurns:command",
        parsed.data,
        chapterTurnsViewSchema.nullable(),
      );
    },
    leaveLobby: (input) =>
      post("mutation", "adultLobbyExit:leave", lobbyCommandArgs(input), lobbyCommandResultSchema),
    verifyLobby: (input) =>
      post(
        "mutation",
        "adultLobby:verify",
        { ...lobbyCommandArgs(input), callerConfirmed: true, ...proof(input.recentAuthProof) },
        lobbyCommandResultSchema,
      ),
    acceptRecording: (input) => {
      if (input.noticeVersion.trim() !== input.noticeVersion || input.noticeVersion.length === 0) {
        throw new CallServerFailure("invalid");
      }
      return post(
        "mutation",
        "recordingOps:accept",
        { ...lobbyCommandArgs(input), noticeVersion: input.noticeVersion },
        recordingDecisionResultSchema,
      );
    },
    refuseRecording: (input) => {
      if (input.noticeVersion.trim() !== input.noticeVersion || input.noticeVersion.length === 0) {
        throw new CallServerFailure("invalid");
      }
      return post(
        "mutation",
        "recordingOps:refuse",
        { ...lobbyCommandArgs(input), noticeVersion: input.noticeVersion },
        recordingDecisionResultSchema,
      );
    },
    confirmHandoff: (input) =>
      post(
        "mutation",
        "recordingOps:confirmHandoff",
        { ...lobbyCommandArgs(input), callerConfirmed: true, ...proof(input.recentAuthProof) },
        recordingDecisionResultSchema,
      ),
  };
  return {
    ...call,
    pendingSafetyAlerts: () =>
      post("query", "callInbox:pendingSafetyAlerts", {}, z.array(adultSafetyAlertSchema)),
    acknowledgeSafetyAlert: (callId: string) =>
      post(
        "mutation",
        "callInbox:acknowledgeSafetyAlert",
        { callId },
        z.object({ ok: z.literal(true) }).strict(),
      ),
    sessionMode: () => post("query", "childMode:state", {}, childModeStateSchema),
    reconcileHandoff: (input: { callId: string; requestId: string }) =>
      post("mutation", "childMode:reconcileHandoff", input, childModeStateSchema),
    returnToAdult: (input: ChildModeReturnPayload & { recentAuthProof: string }) =>
      post(
        "mutation",
        "childMode:returnToAdult",
        input,
        z.object({ state: z.literal("adult") }).strict(),
      ),
    childCallStatus: async (callId: string) => {
      const detail = await post(
        "query",
        "childMode:call",
        { callId },
        z.object({ status: callStatusSchema }).strict().nullable(),
      );
      return detail?.status ?? null;
    },
    stopChildCall: (callId: string) =>
      post("mutation", "childMode:stop", { callId }, z.object({ ok: z.literal(true) }).strict()),
  };
}

export async function loadCallWorkspace(call: CallBackend): Promise<CallWorkspace> {
  const adult = await call.currentAdult();
  if (!adult) throw new CallServerFailure("denied");
  const [families, profiles] = await Promise.all([call.families(), call.profiles()]);
  return {
    adultId: adult._id,
    families: families.map((family) => ({ familyId: family._id, createdAt: family.createdAt })),
    profiles: profiles.map((profile) => ({
      profileId: profile._id,
      familyId: profile.familyId,
      displayName: profile.displayName,
    })),
  };
}
