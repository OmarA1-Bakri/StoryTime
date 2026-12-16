import {
  decideRecordingAcceptance,
  FAMILY_TENANT_MIGRATION_VERSION,
  recordingAcceptanceSchema,
} from "@storytime/validators";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import {
  requireAuthenticatedAdultIdentity,
  requireAuthenticatedUser,
  requireFamilyCapability,
} from "../guards";
import { adultBetaActorAllowed, adultBetaParticipantsAllowed } from "./adultBeta";
import { adultLobbyVerification, connectedAdultLobby } from "./adultLobby";
import { schedulePreactiveLobbyShutdown } from "./callShutdown";
import { isAdultLobby } from "./callState";
import { commitChildModeHandoff, readActiveChildModeLock } from "./childMode";
import { readProfileConsentAuthority } from "./consentGrants";
import { DomainError } from "./errors";
import { scheduleCommittedHandoffClosure } from "./handoffClosure";
import { requireRecentAuthentication } from "./recentAuth";

type Call = Doc<"callSessions">;
type Chapter = Doc<"chapters">;
type Adult = Doc<"users">;
type Device = Doc<"trustedDevices">;
type Acceptance = Doc<"recordingAcceptances">;
type Handoff = Doc<"recordingHandoffs">;
type Receipt = Doc<"recordingCommandReceipts">;

export type RecordingCommandArgs = {
  callId: Id<"callSessions">;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
};
export type AcceptNoticeArgs = RecordingCommandArgs & { noticeVersion: string };
export type RefuseRecordingArgs = AcceptNoticeArgs;
export type ConfirmHandoffArgs = RecordingCommandArgs & {
  callerConfirmed: boolean;
  /** Optional ADR-031 proof; absent preserves the trusted-claim path. */
  recentAuthProof?: string;
};

type RecordingCommand = Receipt["command"];
type AcceptanceViewStatus = "PENDING" | Acceptance["status"];
type AcceptanceView = { remote: AcceptanceViewStatus; nearby: AcceptanceViewStatus };

const fallbackRecordingNoticeVersion = "2026-07-16-recording-1";
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function deny(code: string): never {
  throw new ConvexError({ code });
}

function callEnvironment(): Call["environment"] {
  const environment = process.env.APP_ENV;
  if (environment !== "development" && environment !== "test") deny("recording_unavailable");
  return environment;
}

function clerkAdult(adult: Adult | null | undefined): adult is Adult {
  return (
    adult?.authProvider === "clerk" &&
    adult.status === "active" &&
    adult.identityStatus !== "disabled" &&
    adult.identityStatus !== "deleted"
  );
}

export function currentRecordingNoticeVersion() {
  const configured = process.env.STORYTIME_RECORDING_NOTICE_VERSION;
  return configured && configured.trim().length > 0 && configured === configured.trim()
    ? configured
    : fallbackRecordingNoticeVersion;
}

function requireCommand(args: RecordingCommandArgs) {
  if (!requestIdPattern.test(args.requestId)) deny("recording_request_invalid");
  if (
    !Number.isSafeInteger(args.expectedCallVersion) ||
    args.expectedCallVersion < 1 ||
    !Number.isSafeInteger(args.expectedAuthorityRevision) ||
    args.expectedAuthorityRevision < 1
  ) {
    deny("recording_version_invalid");
  }
}

async function actingRecordingDevice(
  ctx: MutationCtx,
  environment: Call["environment"],
  callId: Call["_id"],
  authenticate = requireAuthenticatedUser,
) {
  let adult: Adult;
  try {
    adult = await authenticate(ctx);
  } catch (error) {
    if (error instanceof DomainError) {
      if (
        error.code === "child_mode_locked" &&
        (await readActiveChildModeLock(ctx))?.callId === callId
      ) {
        deny("recording_closed");
      }
      deny("recording_device_unavailable");
    }
    throw error;
  }
  const identity = await ctx.auth.getUserIdentity();
  if (
    !clerkAdult(adult) ||
    typeof identity?.sid !== "string" ||
    !/^sess_[A-Za-z0-9]{1,128}$/.test(identity.sid)
  ) {
    deny("recording_device_unavailable");
  }

  // Same issuer-scoped Clerk session binding as trusted-device registration and canonical calls.
  const bytes = new TextEncoder().encode(JSON.stringify([identity.issuer, identity.sid]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const binding = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const rows = await ctx.db
    .query("trustedDevices")
    .withIndex("by_environment_binding", (q) =>
      q.eq("environment", environment).eq("sessionBindingHash", binding),
    )
    .take(2);
  const [device] = rows;
  if (
    rows.length !== 1 ||
    device.status !== "active" ||
    device.adultUserId !== adult._id ||
    device.environment !== environment
  ) {
    deny("recording_device_unavailable");
  }
  return { adult, device };
}

function boundDevice(
  device: Device | null | undefined,
  adultId: Id<"users">,
  environment: Call["environment"],
): Device {
  if (
    device?.status !== "active" ||
    device.adultUserId !== adultId ||
    device.environment !== environment
  ) {
    deny("recording_device_unavailable");
  }
  return device;
}

async function loadCall(
  ctx: MutationCtx,
  callId: Id<"callSessions">,
  environment: Call["environment"],
) {
  const call = await ctx.db.get(callId);
  if (!call || call.environment !== environment) deny("recording_unavailable");
  return call;
}

async function requireRecordingBetaAuthority(
  ctx: MutationCtx,
  call: Call,
  adultId: Id<"users">,
  timestamp: number,
) {
  if (
    !(await adultBetaActorAllowed(ctx, adultId)) ||
    !adultBetaParticipantsAllowed(call, timestamp)
  ) {
    deny("recording_access_denied");
  }
}

async function deletionPending(ctx: MutationCtx, profileId: Id<"profiles">) {
  const [requested, processing] = await Promise.all(
    (["requested", "processing"] as const).map((status) =>
      ctx.db
        .query("dataRemovalRequests")
        .withIndex("by_profile_status", (q) => q.eq("profileId", profileId).eq("status", status))
        .take(1),
    ),
  );
  return requested.length > 0 || processing.length > 0;
}

async function loadParticipants(ctx: MutationCtx, call: Call) {
  const [remote, nearby, profile, chapter] = await Promise.all([
    ctx.db.get(call.callerAdultId),
    ctx.db.get(call.recipientAdultId),
    ctx.db.get(call.profileId),
    ctx.db.get(call.chapterId),
  ]);
  if (!chapter || chapter.familyId !== call.familyId || chapter.profileId !== call.profileId) {
    deny("recording_chapter_unavailable");
  }
  if (chapter.status !== "DRAFT") deny("recording_closed");
  if (
    !clerkAdult(remote) ||
    !clerkAdult(nearby) ||
    !profile ||
    profile.familyId !== call.familyId ||
    profile.status !== "active" ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION
  ) {
    deny("recording_access_denied");
  }
  return { remote, nearby, profile, chapter };
}

async function requireParticipantAccess(
  ctx: MutationCtx,
  call: Call,
  profile: Doc<"profiles">,
  adult: Adult,
) {
  try {
    await requireFamilyCapability(ctx, call.familyId, "profiles:view", {
      profileId: call.profileId,
      profileOwnerUserId: profile.ownerUserId,
      authenticatedUser: adult,
    });
  } catch (error) {
    if (error instanceof DomainError) deny("recording_access_denied");
    throw error;
  }
}

async function requireBothParticipantAccess(
  ctx: MutationCtx,
  call: Call,
  profile: Doc<"profiles">,
  remote: Adult,
  nearby: Adult,
) {
  await Promise.all([
    requireParticipantAccess(ctx, call, profile, remote),
    requireParticipantAccess(ctx, call, profile, nearby),
  ]);
}

async function requireHandoffCapabilities(
  ctx: MutationCtx,
  call: Call,
  profile: Doc<"profiles">,
  remote: Adult,
  nearby: Adult,
) {
  const options = {
    profileId: call.profileId,
    profileOwnerUserId: profile.ownerUserId,
    consentVerified: true,
  };
  try {
    await Promise.all([
      requireFamilyCapability(ctx, call.familyId, "chapters:start", {
        ...options,
        authenticatedUser: remote,
      }),
      requireFamilyCapability(ctx, call.familyId, "chapters:receive", {
        ...options,
        authenticatedUser: nearby,
      }),
      requireFamilyCapability(ctx, call.familyId, "chapters:supervise", {
        ...options,
        authenticatedUser: nearby,
      }),
    ]);
  } catch (error) {
    if (error instanceof DomainError) deny("recording_access_denied");
    throw error;
  }
}

function participantRole(call: Call, device: Device): Acceptance["role"] {
  if (device.adultUserId === call.callerAdultId) {
    if (call.callerDeviceId !== device._id) deny("recording_device_unavailable");
    return "remote";
  }
  if (device.adultUserId === call.recipientAdultId) {
    if (!call.recipientDeviceId || call.recipientDeviceId !== device._id) {
      deny("recording_device_unavailable");
    }
    return "nearby";
  }
  deny("recording_access_denied");
}

async function requireAcceptanceContext(
  ctx: MutationCtx,
  call: Call,
  device: Device,
  args: AcceptNoticeArgs,
) {
  if (args.noticeVersion !== currentRecordingNoticeVersion()) deny("recording_notice_stale");
  const connected = connectedAdultLobby(call);
  if (!call.open || !isAdultLobby(call.status) || !connected) {
    deny("recording_closed");
  }
  if (call.version !== args.expectedCallVersion) deny("recording_version_conflict");
  if (call.authorityRevision !== args.expectedAuthorityRevision) {
    deny("recording_authority_changed");
  }
  const participants = await loadParticipants(ctx, call);
  const role = participantRole(call, device);
  if (await deletionPending(ctx, call.profileId)) deny("recording_deletion_pending");
  await requireBothParticipantAccess(
    ctx,
    call,
    participants.profile,
    participants.remote,
    participants.nearby,
  );
  return { ...participants, role, state: call.status, lobby: connected.lobby };
}

function chapterContext(
  call: Call,
  noticeVersion: string,
  state: "ADULT_LOBBY" | "ADULT_VERIFIED",
) {
  return {
    familyId: call.familyId,
    childProfileId: call.profileId,
    chapterId: call.chapterId,
    callId: call._id,
    noticeVersion,
    authorityRevision: call.authorityRevision,
    remoteAdultId: call.callerAdultId,
    nearbyAdultId: call.recipientAdultId,
    state,
    accessCurrent: true,
    deletionRequested: false,
  };
}

function acceptanceDenial(reason: string) {
  switch (reason) {
    case "duplicate":
      return "recording_request_conflict";
    case "stale":
      return "recording_authority_changed";
    case "adult_mismatch":
      return "recording_access_denied";
    case "acceptance_closed":
      return "recording_closed";
    default:
      return "recording_unavailable";
  }
}

async function acceptanceFor(ctx: MutationCtx, callId: Id<"callSessions">, adultId: Id<"users">) {
  const rows = await ctx.db
    .query("recordingAcceptances")
    .withIndex("by_call_adult", (q) => q.eq("callId", callId).eq("adultId", adultId))
    .take(2);
  if (rows.length > 1) deny("recording_acceptance_conflict");
  return rows[0] ?? null;
}

async function acceptanceRows(ctx: MutationCtx, callId: Id<"callSessions">) {
  const rows = await ctx.db
    .query("recordingAcceptances")
    .withIndex("by_call", (q) => q.eq("callId", callId))
    .take(3);
  if (rows.length > 2) deny("recording_acceptance_conflict");
  return rows;
}

async function acceptanceView(ctx: MutationCtx, call: Call): Promise<AcceptanceView> {
  const rows = await acceptanceRows(ctx, call._id);
  const stateFor = (adultId: Id<"users">): AcceptanceViewStatus =>
    rows.find((row) => row.adultId === adultId)?.status ?? "PENDING";
  return { remote: stateFor(call.callerAdultId), nearby: stateFor(call.recipientAdultId) };
}

async function receiptFor(
  ctx: MutationCtx,
  callId: Id<"callSessions">,
  actorUserId: Id<"users">,
  requestId: string,
) {
  return ctx.db
    .query("recordingCommandReceipts")
    .withIndex("by_call_actor_request", (q) =>
      q.eq("callId", callId).eq("actorUserId", actorUserId).eq("requestId", requestId),
    )
    .unique();
}

function receiptMatches(
  receipt: Receipt,
  command: RecordingCommand,
  args: RecordingCommandArgs,
  device: Device,
) {
  if (receipt.command !== command || receipt.deviceId !== device._id) return false;
  if (
    receipt.expectedCallVersion !== args.expectedCallVersion ||
    receipt.expectedAuthorityRevision !== args.expectedAuthorityRevision
  ) {
    return false;
  }
  if (command === "handoff") {
    return (
      receipt.callerConfirmed === ((args as ConfirmHandoffArgs).callerConfirmed === true) &&
      receipt.noticeVersion === undefined
    );
  }
  return (
    receipt.noticeVersion === (args as AcceptNoticeArgs).noticeVersion &&
    receipt.callerConfirmed === undefined
  );
}

async function writeReceipt(ctx: MutationCtx, fields: Omit<Receipt, "_id" | "_creationTime">) {
  await ctx.db.insert("recordingCommandReceipts", fields);
}

/** `recentAuthProof` itself is excluded from the proof's command payload. */
function handoffRecentAuthentication(args: ConfirmHandoffArgs) {
  return {
    action: "recordingOps:confirmHandoff" as const,
    payload: {
      callId: args.callId,
      expectedCallVersion: args.expectedCallVersion,
      expectedAuthorityRevision: args.expectedAuthorityRevision,
      requestId: args.requestId,
      callerConfirmed: true,
    },
    proof: args.recentAuthProof,
  };
}

async function audit(
  ctx: MutationCtx,
  actorUserId: Id<"users">,
  action: "recording.accept" | "recording.refuse" | "recording.handoff",
  targetType: "recording_acceptance" | "recording_handoff",
  targetId: string,
  timestamp: number,
) {
  await ctx.db.insert("auditLogs", {
    actorUserId,
    action,
    targetType,
    targetId,
    createdAt: timestamp,
  });
}

type ResultVersions = {
  resultCallVersion: number;
  resultAuthorityRevision: number;
};

function acceptanceResult(
  call: Call,
  versions: ResultVersions,
  row: Acceptance,
  acceptances: AcceptanceView,
) {
  return {
    callId: call._id,
    chapterId: call.chapterId,
    recording: row.status,
    version: versions.resultCallVersion,
    authorityRevision: versions.resultAuthorityRevision,
    noticeVersion: row.noticeVersion,
    acceptances,
    acceptance: {
      adultId: row.adultId,
      status: row.status,
      version: row.version,
    },
  };
}

export async function acceptRecordingNotice(ctx: MutationCtx, args: AcceptNoticeArgs) {
  const environment = callEnvironment();
  const { adult, device } = await actingRecordingDevice(ctx, environment, args.callId);
  requireCommand(args);
  const timestamp = Date.now();
  const call = await loadCall(ctx, args.callId, environment);
  await requireRecordingBetaAuthority(ctx, call, adult._id, timestamp);

  const receipt = await receiptFor(ctx, call._id, adult._id, args.requestId);
  if (receipt) {
    if (!receiptMatches(receipt, "accept", args, device)) deny("recording_request_conflict");
    const context = await requireAcceptanceContext(ctx, call, device, args);
    await requireRecordingConsent(ctx, call, ["child_session"], timestamp);
    await requireRecordingDevices(ctx, call);
    if (
      call.version !== receipt.resultCallVersion ||
      call.authorityRevision !== receipt.resultAuthorityRevision
    ) {
      deny("recording_authority_changed");
    }
    if (!receipt.acceptanceId) deny("recording_unavailable");
    const row = await ctx.db.get(receipt.acceptanceId);
    if (
      !row ||
      row.status !== "ACCEPTED" ||
      row.adultId !== adult._id ||
      row.lobbyOpenedFromVersion !== context.lobby.openedFromVersion
    ) {
      deny("recording_unavailable");
    }
    return acceptanceResult(call, receipt, row, await acceptanceView(ctx, call));
  }

  const context = await requireAcceptanceContext(ctx, call, device, args);
  await requireRecordingConsent(ctx, call, ["child_session"], timestamp);
  await requireRecordingDevices(ctx, call);
  const existing = await acceptanceFor(ctx, call._id, adult._id);
  if (existing) {
    if (existing.lobbyOpenedFromVersion !== context.lobby.openedFromVersion) {
      deny("recording_authority_changed");
    }
    if (existing.status === "ACCEPTED") deny("recording_already_accepted");
    if (existing.status === "REFUSED") deny("recording_already_refused");
    deny("recording_acceptance_closed");
  }

  const decision = decideRecordingAcceptance(
    null,
    chapterContext(call, args.noticeVersion, context.state),
    {
      action: "accept",
      commandVersion: 1,
      binding: {
        familyId: call.familyId,
        childProfileId: call.profileId,
        chapterId: call.chapterId,
        callId: call._id,
        noticeVersion: args.noticeVersion,
        authorityRevision: call.authorityRevision,
      },
      adultId: adult._id,
      authenticatedAdultId: adult._id,
      expectedVersion: 0,
      requestId: args.requestId,
      requestPreviouslyApplied: false,
      now: timestamp,
    },
  );
  if (!decision.ok) deny(acceptanceDenial(decision.reason));

  const acceptanceId = await ctx.db.insert("recordingAcceptances", {
    schemaVersion: 1,
    callId: call._id,
    chapterId: call.chapterId,
    familyId: call.familyId,
    profileId: call.profileId,
    adultId: adult._id,
    deviceId: device._id,
    role: context.role,
    noticeVersion: decision.acceptance.noticeVersion,
    authorityRevision: decision.acceptance.authorityRevision,
    lobbyOpenedFromVersion: context.lobby.openedFromVersion,
    status: "ACCEPTED",
    version: 1,
    acceptedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await audit(ctx, adult._id, "recording.accept", "recording_acceptance", acceptanceId, timestamp);
  await writeReceipt(ctx, {
    callId: call._id,
    actorUserId: adult._id,
    deviceId: device._id,
    requestId: args.requestId,
    command: "accept",
    expectedCallVersion: args.expectedCallVersion,
    expectedAuthorityRevision: args.expectedAuthorityRevision,
    noticeVersion: args.noticeVersion,
    acceptanceId,
    resultStatus: "ACCEPTED",
    resultCallVersion: call.version,
    resultAuthorityRevision: call.authorityRevision,
    createdAt: timestamp,
  });

  const row = await ctx.db.get(acceptanceId);
  if (!row) deny("recording_unavailable");
  return acceptanceResult(
    call,
    {
      resultCallVersion: call.version,
      resultAuthorityRevision: call.authorityRevision,
    },
    row,
    await acceptanceView(ctx, call),
  );
}

async function closeCallForRefusal(
  ctx: MutationCtx,
  call: Call,
  chapter: Chapter,
  timestamp: number,
  actor: { adultId: Id<"users">; deviceId: Id<"trustedDevices"> },
) {
  const intents = await ctx.db
    .query("callNotificationIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (intents.length > 1) deny("recording_unavailable");
  if (intents[0]) {
    await ctx.db.patch(intents[0]._id, {
      status: "CLOSED",
      deliveredDeviceIds: [],
      updatedAt: timestamp,
    });
  }
  await ctx.db.patch(call.chapterId, {
    status: "CANCELLED",
    version: chapter.version + 1,
    updatedAt: timestamp,
  });
  if (call.adultLobby) {
    // Refusal closes a bound lobby before any recording exists. Remove the room through the same
    // fenced teardown path rather than leaving live adult media behind a terminal call.
    await schedulePreactiveLobbyShutdown(
      ctx,
      call,
      {
        status: "CANCELLED",
        version: call.version + 1,
        authorityRevision: call.authorityRevision + 1,
        command: "refuse",
        actorAdultId: actor.adultId,
        actorDeviceId: actor.deviceId,
      },
      timestamp,
    );
  }
  await ctx.db.patch(call._id, {
    status: "CANCELLED",
    open: false,
    version: call.version + 1,
    authorityRevision: call.authorityRevision + 1,
    ...(call.adultLobby ? { adultLobby: undefined } : {}),
    updatedAt: timestamp,
  });
}

export async function refuseRecordingNotice(ctx: MutationCtx, args: RefuseRecordingArgs) {
  const environment = callEnvironment();
  const { adult, device } = await actingRecordingDevice(ctx, environment, args.callId);
  requireCommand(args);
  const timestamp = Date.now();
  const call = await loadCall(ctx, args.callId, environment);

  const receipt = await receiptFor(ctx, call._id, adult._id, args.requestId);
  if (receipt) {
    if (!receiptMatches(receipt, "refuse", args, device)) deny("recording_request_conflict");
    if (
      call.version !== receipt.resultCallVersion ||
      call.authorityRevision !== receipt.resultAuthorityRevision
    ) {
      deny("recording_authority_changed");
    }
    if (!receipt.acceptanceId) deny("recording_unavailable");
    const row = await ctx.db.get(receipt.acceptanceId);
    if (!row || row.status !== "REFUSED" || row.adultId !== adult._id) {
      deny("recording_unavailable");
    }
    return acceptanceResult(call, receipt, row, await acceptanceView(ctx, call));
  }

  const context = await requireAcceptanceContext(ctx, call, device, args);
  const existing = await acceptanceFor(ctx, call._id, adult._id);
  if (existing) {
    if (existing.status === "ACCEPTED") deny("recording_already_accepted");
    if (existing.status === "REFUSED") deny("recording_already_refused");
    deny("recording_acceptance_closed");
  }

  const resultVersions = {
    resultCallVersion: call.version + 1,
    resultAuthorityRevision: call.authorityRevision + 1,
  };
  const acceptanceId = await ctx.db.insert("recordingAcceptances", {
    schemaVersion: 1,
    callId: call._id,
    chapterId: call.chapterId,
    familyId: call.familyId,
    profileId: call.profileId,
    adultId: adult._id,
    deviceId: device._id,
    role: context.role,
    noticeVersion: args.noticeVersion,
    authorityRevision: call.authorityRevision,
    lobbyOpenedFromVersion: context.lobby.openedFromVersion,
    status: "REFUSED",
    version: 1,
    refusedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await closeCallForRefusal(ctx, call, context.chapter, timestamp, {
    adultId: adult._id,
    deviceId: device._id,
  });
  await audit(ctx, adult._id, "recording.refuse", "recording_acceptance", acceptanceId, timestamp);
  await writeReceipt(ctx, {
    callId: call._id,
    actorUserId: adult._id,
    deviceId: device._id,
    requestId: args.requestId,
    command: "refuse",
    expectedCallVersion: args.expectedCallVersion,
    expectedAuthorityRevision: args.expectedAuthorityRevision,
    noticeVersion: args.noticeVersion,
    acceptanceId,
    resultStatus: "REFUSED",
    ...resultVersions,
    createdAt: timestamp,
  });

  const row = await ctx.db.get(acceptanceId);
  if (!row) deny("recording_unavailable");
  return acceptanceResult(call, resultVersions, row, await acceptanceView(ctx, call));
}

async function requireRecordingConsent(
  ctx: MutationCtx,
  call: Call,
  scopes: Parameters<typeof readProfileConsentAuthority>[2],
  timestamp: number,
) {
  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId: call.familyId, profileId: call.profileId },
    scopes,
    timestamp,
  );
  if (!consent.allowed) deny("recording_consent_unavailable");
  if (
    consent.grantId !== call.consentGrantId ||
    consent.grantVersion !== call.consentGrantVersion
  ) {
    deny("recording_authority_changed");
  }
  return consent;
}

async function requireRecordingDevices(ctx: MutationCtx, call: Call) {
  if (!call.recipientDeviceId) deny("recording_device_unavailable");
  const [caller, recipient] = await Promise.all([
    ctx.db.get(call.callerDeviceId),
    ctx.db.get(call.recipientDeviceId),
  ]);
  boundDevice(caller, call.callerAdultId, call.environment);
  boundDevice(recipient, call.recipientAdultId, call.environment);
}

async function requireHandoffContext(
  ctx: MutationCtx,
  call: Call,
  options:
    | { replay: false; args: ConfirmHandoffArgs; timestamp: number }
    | { replay: true; handoff: Handoff; timestamp: number },
) {
  const { timestamp } = options;
  const acceptanceRevision = options.replay
    ? options.handoff.authorityRevision
    : call.authorityRevision;
  const verification = adultLobbyVerification(call, acceptanceRevision);
  if (options.replay) {
    if (!call.open || call.status !== "HANDOFF_CONFIRMED") deny("recording_closed");
    const { handoff } = options;
    if (
      !verification ||
      handoff.lobbyVerificationVersion !== verification.version ||
      verification.version !== call.version - 1 ||
      verification.verifiedAt > handoff.committedAt ||
      handoff.committedAt > timestamp ||
      acceptanceRevision !== call.authorityRevision - 1 ||
      handoff.callId !== call._id ||
      handoff.chapterId !== call.chapterId ||
      handoff.familyId !== call.familyId ||
      handoff.profileId !== call.profileId ||
      handoff.remoteAdultId !== call.callerAdultId ||
      handoff.nearbyAdultId !== call.recipientAdultId ||
      handoff.supervisorDeviceId !== call.recipientDeviceId ||
      handoff.consentGrantId !== call.consentGrantId ||
      handoff.consentGrantVersion !== call.consentGrantVersion ||
      !handoff.callerConfirmed
    ) {
      deny("recording_handoff_invalid");
    }
  } else {
    if (!call.open || call.status !== "ADULT_VERIFIED") deny("recording_closed");
    if (
      !verification ||
      verification.version !== call.version ||
      verification.verifiedAt > timestamp
    ) {
      deny("recording_caller_unverified");
    }
    if (call.version !== options.args.expectedCallVersion) deny("recording_version_conflict");
    if (call.authorityRevision !== options.args.expectedAuthorityRevision) {
      deny("recording_authority_changed");
    }
  }

  const participants = await loadParticipants(ctx, call);
  if (await deletionPending(ctx, call.profileId)) deny("recording_deletion_pending");
  await requireBothParticipantAccess(
    ctx,
    call,
    participants.profile,
    participants.remote,
    participants.nearby,
  );
  await requireRecordingDevices(ctx, call);

  const consent = await requireRecordingConsent(
    ctx,
    call,
    ["child_session", "chapter_capture"],
    timestamp,
  );
  await requireHandoffCapabilities(
    ctx,
    call,
    participants.profile,
    participants.remote,
    participants.nearby,
  );

  const configuredNotice = currentRecordingNoticeVersion();
  const noticeVersion = options.replay ? options.handoff.noticeVersion : configuredNotice;
  if (configuredNotice !== noticeVersion) deny("recording_notice_stale");

  const rows = await acceptanceRows(ctx, call._id);
  const remoteRow = rows.find((row) => row.adultId === call.callerAdultId);
  const nearbyRow = rows.find((row) => row.adultId === call.recipientAdultId);
  if (rows.length !== 2 || !remoteRow || !nearbyRow) {
    deny("recording_acceptance_required");
  }
  if (remoteRow.status !== "ACCEPTED" || nearbyRow.status !== "ACCEPTED") {
    deny("recording_acceptance_required");
  }
  if (remoteRow.version !== 1 || nearbyRow.version !== 1) {
    deny("recording_acceptance_required");
  }
  if (
    remoteRow.authorityRevision !== acceptanceRevision ||
    nearbyRow.authorityRevision !== acceptanceRevision
  ) {
    deny("recording_authority_changed");
  }
  if (remoteRow.noticeVersion !== noticeVersion || nearbyRow.noticeVersion !== noticeVersion) {
    deny("recording_notice_stale");
  }
  if (remoteRow.deviceId !== call.callerDeviceId || nearbyRow.deviceId !== call.recipientDeviceId) {
    deny("recording_device_unavailable");
  }
  const acceptanceDeadline = options.replay ? options.handoff.committedAt : timestamp;
  const matchesChapter = (row: Acceptance) => {
    const parsed = recordingAcceptanceSchema.safeParse({
      familyId: row.familyId,
      childProfileId: row.profileId,
      chapterId: row.chapterId,
      callId: row.callId,
      noticeVersion: row.noticeVersion,
      authorityRevision: row.authorityRevision,
      schemaVersion: row.schemaVersion,
      adultId: row.adultId,
      acceptedAt: row.acceptedAt,
      status: row.status,
      version: row.version,
    });
    return (
      parsed.success &&
      row.familyId === call.familyId &&
      row.profileId === call.profileId &&
      row.chapterId === call.chapterId &&
      row.callId === call._id &&
      call.adultLobby !== undefined &&
      row.lobbyOpenedFromVersion === call.adultLobby.openedFromVersion &&
      parsed.data.acceptedAt >= call.adultLobby.openedAt &&
      parsed.data.acceptedAt <= acceptanceDeadline
    );
  };
  if (
    remoteRow.role !== "remote" ||
    nearbyRow.role !== "nearby" ||
    !matchesChapter(remoteRow) ||
    !matchesChapter(nearbyRow)
  ) {
    deny("recording_acceptance_required");
  }

  return { noticeVersion, consent, acceptances: await acceptanceView(ctx, call) };
}

function handoffResult(
  call: Call,
  versions: ResultVersions,
  handoff: Handoff,
  acceptances: AcceptanceView,
) {
  return {
    callId: call._id,
    chapterId: call.chapterId,
    recording: "HANDOFF_CONFIRMED" as const,
    version: versions.resultCallVersion,
    authorityRevision: versions.resultAuthorityRevision,
    noticeVersion: handoff.noticeVersion,
    acceptances,
    handoff: {
      handoffId: handoff._id,
      committedAt: handoff.committedAt,
      consentGrantVersion: handoff.consentGrantVersion,
    },
  };
}

export async function confirmRecordingHandoff(ctx: MutationCtx, args: ConfirmHandoffArgs) {
  const environment = callEnvironment();
  // A locked session can recover its own receipt after a lost response.
  const lock = await readActiveChildModeLock(ctx);
  const { adult, device } = await actingRecordingDevice(
    ctx,
    environment,
    args.callId,
    lock ? requireAuthenticatedAdultIdentity : requireAuthenticatedUser,
  );
  requireCommand(args);
  if (
    lock &&
    (lock.callId !== args.callId || lock.deviceId !== device._id || lock.userId !== adult._id)
  ) {
    deny("child_mode_locked");
  }
  const timestamp = Date.now();
  const call = await loadCall(ctx, args.callId, environment);
  if (device.adultUserId !== call.recipientAdultId) {
    deny("recording_handoff_actor_invalid");
  }
  if (!call.recipientDeviceId || call.recipientDeviceId !== device._id) {
    deny("recording_device_unavailable");
  }
  if (args.callerConfirmed !== true) deny("recording_caller_unverified");
  await requireRecordingBetaAuthority(ctx, call, adult._id, timestamp);
  // Consume a supplied proof before the idempotent receipt replay so a consumed proof can never
  // authorize a second command. A fresh proof with the original request ID recovers a lost response.
  try {
    await requireRecentAuthentication(ctx, timestamp, handoffRecentAuthentication(args));
  } catch (error) {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  }

  if (lock && lock.requestId !== args.requestId) deny("recording_handoff_committed");
  const receipt = await receiptFor(ctx, call._id, adult._id, args.requestId);
  if (receipt) {
    if (!receiptMatches(receipt, "handoff", args, device)) {
      deny("recording_request_conflict");
    }
    if (
      call.version !== receipt.resultCallVersion ||
      call.authorityRevision !== receipt.resultAuthorityRevision
    ) {
      deny("recording_authority_changed");
    }
    if (!receipt.handoffId) deny("recording_unavailable");
    const handoff = await ctx.db.get(receipt.handoffId);
    if (!handoff || handoff.status !== "COMMITTED") deny("recording_unavailable");
    if (!lock || lock.handedOffAt !== handoff.committedAt) deny("recording_handoff_invalid");
    const context = await requireHandoffContext(ctx, call, {
      replay: true,
      handoff,
      timestamp,
    });
    return handoffResult(call, receipt, handoff, context.acceptances);
  }

  if (lock) deny("child_mode_locked");
  if (call.status === "HANDOFF_CONFIRMED") deny("recording_handoff_committed");
  const existing = await ctx.db
    .query("recordingHandoffs")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  if (existing.length > 0) deny("recording_handoff_committed");

  const context = await requireHandoffContext(ctx, call, {
    replay: false,
    args,
    timestamp,
  });
  const nextVersion = call.version + 1;
  const nextAuthorityRevision = call.authorityRevision + 1;
  const handoffId = await ctx.db.insert("recordingHandoffs", {
    schemaVersion: 1,
    callId: call._id,
    chapterId: call.chapterId,
    familyId: call.familyId,
    profileId: call.profileId,
    remoteAdultId: call.callerAdultId,
    nearbyAdultId: call.recipientAdultId,
    supervisorDeviceId: device._id,
    consentGrantId: context.consent.grantId as Id<"consentGrants">,
    consentGrantVersion: context.consent.grantVersion,
    noticeVersion: context.noticeVersion,
    authorityRevision: call.authorityRevision,
    callerConfirmed: true,
    lobbyVerificationVersion: call.version,
    status: "COMMITTED",
    version: 1,
    committedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await commitChildModeHandoff(ctx, {
    callId: call._id,
    requestId: args.requestId,
    deviceId: device._id,
    handedOffAt: timestamp,
  });
  await scheduleCommittedHandoffClosure(ctx, call, handoffId, timestamp);
  await ctx.db.patch(call._id, {
    status: "HANDOFF_CONFIRMED",
    open: true,
    version: nextVersion,
    authorityRevision: nextAuthorityRevision,
    updatedAt: timestamp,
  });
  await audit(ctx, adult._id, "recording.handoff", "recording_handoff", handoffId, timestamp);
  await writeReceipt(ctx, {
    callId: call._id,
    actorUserId: adult._id,
    deviceId: device._id,
    requestId: args.requestId,
    command: "handoff",
    expectedCallVersion: args.expectedCallVersion,
    expectedAuthorityRevision: args.expectedAuthorityRevision,
    callerConfirmed: true,
    handoffId,
    resultStatus: "HANDOFF_CONFIRMED",
    resultCallVersion: nextVersion,
    resultAuthorityRevision: nextAuthorityRevision,
    createdAt: timestamp,
  });

  const handoff = await ctx.db.get(handoffId);
  if (!handoff) deny("recording_unavailable");
  return handoffResult(
    call,
    {
      resultCallVersion: nextVersion,
      resultAuthorityRevision: nextAuthorityRevision,
    },
    handoff,
    context.acceptances,
  );
}
