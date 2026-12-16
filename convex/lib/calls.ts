import { FAMILY_TENANT_MIGRATION_VERSION } from "@storytime/validators";
import { makeFunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { adultBetaActorAllowed, adultBetaParticipantsAllowed } from "./adultBeta";
import { requireAuthenticatedUser, requireFamilyCapability } from "../guards";
import {
  acknowledgeCallPrompt,
  cancelCallPrompts,
  enqueueCallPrompts,
} from "./callNotificationJobs";
import { decideCallTransition, isJoiningLobby, type CallCommand } from "./callState";
import { schedulePreactiveLobbyShutdown } from "./callShutdown";
import { enqueueChapterShutdownForCall } from "./chapterShutdown";
import { hasLiveChapterCredit } from "./chapterCredits";
import { readProfileConsentAuthority } from "./consentGrants";
import { DomainError } from "./errors";

type Call = Doc<"callSessions">;
type Adult = Doc<"users">;
type Device = Doc<"trustedDevices">;
type ChapterStatus = Doc<"chapters">["status"];
/** Read paths (inbox queries) and write paths share the same authorization helpers. */
type Context = QueryCtx | MutationCtx;
type Participants = Pick<Call, "familyId" | "profileId" | "callerAdultId" | "recipientAdultId">;
export type ForegroundDeliveryResult = Pick<Call, "status" | "version" | "authorityRevision">;
type VersionedCommand = {
  callId: Id<"callSessions">;
  expectedVersion: number;
  requestId: string;
};
type CreateArgs = Pick<Participants, "familyId" | "profileId" | "recipientAdultId"> & {
  requestId: string;
};
type ChapterNumber = NonNullable<Doc<"chapters">["continuation"]>;
type ContinuationCreate = ChapterNumber & {
  requestFingerprint: string;
  seedOptionIds: NonNullable<Call["continuationSeedOptionIds"]>;
};
type Delivery = {
  intentId: Id<"callNotificationIntents">;
  deviceIds: Id<"trustedDevices">[];
};

const ringWindowMs = 60_000;
const expiryMutation = makeFunctionReference<"mutation", { callId: Id<"callSessions"> }>(
  "callExpiry:expireAtDeadline",
);

export function scheduleCallExpiry(
  ctx: MutationCtx,
  callId: Id<"callSessions">,
  timestamp: number,
) {
  return ctx.scheduler.runAt(timestamp, expiryMutation, { callId });
}

function deny(code: string): never {
  throw new ConvexError({ code });
}

export function requireRequestId(requestId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)) {
    deny("call_request_invalid");
  }
}

export function callEnvironment() {
  const environment = process.env.APP_ENV;
  // The existing consent and entitlement providers are only usable in the synthetic sandbox.
  if (environment !== "development" && environment !== "test") deny("calls_unavailable");
  return environment;
}

export function isClerkAdult(adult: Adult | null): adult is Adult {
  return (
    adult?.authProvider === "clerk" &&
    adult.status === "active" &&
    adult.identityStatus !== "disabled" &&
    adult.identityStatus !== "deleted"
  );
}

function boundDevice(
  device: Device | null | undefined,
  adultId: Id<"users">,
  environment: Call["environment"],
) {
  if (
    device?.status !== "active" ||
    device.adultUserId !== adultId ||
    device.environment !== environment
  ) {
    deny("call_device_unavailable");
  }
  return device;
}

/**
 * Resolves the adult and trusted device from the verified current session. Device identifiers are
 * never accepted from arguments: acknowledgements must be bound to this server-derived device.
 */
export async function actingAdultDevice(ctx: Context, environment: Call["environment"]) {
  const adult = await requireAuthenticatedUser(ctx).catch((error: unknown) => {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  });
  const identity = await ctx.auth.getUserIdentity();
  if (
    !isClerkAdult(adult) ||
    typeof identity?.sid !== "string" ||
    !/^sess_[A-Za-z0-9]{1,128}$/.test(identity.sid)
  ) {
    deny("call_device_unavailable");
  }

  // Same issuer-scoped Clerk session binding as trusted-device registration.
  const bytes = new TextEncoder().encode(JSON.stringify([identity.issuer, identity.sid]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const binding = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const rows = await ctx.db
    .query("trustedDevices")
    .withIndex("by_environment_binding", (q) =>
      q.eq("environment", environment).eq("sessionBindingHash", binding),
    )
    .take(2);
  if (rows.length !== 1) deny("call_device_unavailable");
  return { adult, device: boundDevice(rows[0], adult._id, environment) };
}

export async function actingDevice(ctx: Context, environment: Call["environment"]) {
  const { adult, device } = await actingAdultDevice(ctx, environment);
  if (!(await adultBetaActorAllowed(ctx, adult._id))) deny("call_access_denied");
  return device;
}

export async function profileDeletionPending(ctx: Context, profileId: Id<"profiles">) {
  const requests = await Promise.all(
    (["requested", "processing"] as const).map((status) =>
      ctx.db
        .query("dataRemovalRequests")
        .withIndex("by_profile_status", (q) => q.eq("profileId", profileId).eq("status", status))
        .first(),
    ),
  );
  return requests.some(Boolean);
}

async function requireParticipantScope(ctx: Context, participants: Participants) {
  const { familyId, profileId, callerAdultId, recipientAdultId } = participants;
  if (callerAdultId === recipientAdultId) deny("call_recipient_invalid");
  const [caller, recipient, profile] = await Promise.all([
    ctx.db.get(callerAdultId),
    ctx.db.get(recipientAdultId),
    ctx.db.get(profileId),
  ]);
  if (
    !isClerkAdult(caller) ||
    !isClerkAdult(recipient) ||
    profile?.familyId !== familyId ||
    profile.status !== "active" ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION
  ) {
    deny("call_access_denied");
  }

  const options = { profileId, profileOwnerUserId: profile.ownerUserId };
  // Resolve current canonical membership and assignment for both adults before reading consent.
  const requireAccess = (adult: Adult) =>
    requireFamilyCapability(ctx, familyId, "profiles:view", {
      ...options,
      authenticatedUser: adult,
    });
  let family: Doc<"families">;
  try {
    const [callerAccess] = await Promise.all([requireAccess(caller), requireAccess(recipient)]);
    family = callerAccess.family;
  } catch (error) {
    if (error instanceof DomainError) deny("call_access_denied");
    throw error;
  }

  return { caller, recipient, family, options };
}

type DeletionDenial = "call_access_denied" | "call_lobby_closed" | "chapter_media_deletion_pending";

export async function resolveAuthority(
  ctx: Context,
  participants: Participants,
  timestamp: number,
  creditCall?: Pick<Call, "_id" | "chapterId" | "environment" | "open">,
  deletionDenial: DeletionDenial = "call_access_denied",
) {
  const environment = callEnvironment();
  if (creditCall && creditCall.environment !== environment) deny("call_unavailable");
  if (!adultBetaParticipantsAllowed(participants, timestamp)) deny("call_access_denied");
  const { familyId, profileId } = participants;
  const { caller, recipient, family, options } = await requireParticipantScope(ctx, participants);
  if (await profileDeletionPending(ctx, profileId)) deny(deletionDenial);

  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId, profileId },
    ["child_session"],
    timestamp,
  );
  if (!consent.allowed) deny("call_consent_unavailable");

  try {
    await Promise.all([
      requireFamilyCapability(ctx, familyId, "chapters:start", {
        ...options,
        authenticatedUser: caller,
        consentVerified: consent.allowed,
      }),
      requireFamilyCapability(ctx, familyId, "chapters:receive", {
        ...options,
        authenticatedUser: recipient,
        consentVerified: consent.allowed,
      }),
      requireFamilyCapability(ctx, familyId, "chapters:supervise", {
        ...options,
        authenticatedUser: recipient,
        consentVerified: consent.allowed,
      }),
    ]);
  } catch (error) {
    if (error instanceof DomainError) deny("call_access_denied");
    throw error;
  }

  const funded = await hasLiveChapterCredit(
    ctx,
    { familyId, profileId, ownerUserId: family.ownerUserId, environment },
    timestamp,
    creditCall?.open ? creditCall : undefined,
  );
  if (!funded) deny("call_entitlement_unavailable");

  return {
    // The consent reader derives this value from the current stored Convex grant ID.
    consentGrantId: consent.grantId as Id<"consentGrants">,
    consentGrantVersion: consent.grantVersion,
  };
}

/**
 * Chapter states in which the recorded call remains a legitimate live authority context.
 *
 * A `HANDOFF_CONFIRMED` call still has a DRAFT chapter: the waiting grants, notice and handoff are
 * the only authority there. Once recording starts the call is ACTIVE and the chapter moves through
 * its recorded lifecycle; those states keep the same adult/consent/device/entitlement checks but are
 * no longer a pre-entry draft. This function never widens a waiting grant: it only names the recorded
 * states for a call that is already active or ending.
 */
export function allowedChapterStatuses(call: Pick<Call, "status">): readonly ChapterStatus[] {
  switch (call.status) {
    case "ACTIVE":
    case "RECONNECTING":
    case "ENDING":
      return [
        "RECORDING_STARTING",
        "SETUP_IN_PROGRESS",
        "SEED_LOCKED",
        "STORY_ACTIVE",
        "CHECKPOINT",
        "ENDING",
        "PAUSING",
        "FINALIZING",
        "RECOVERING",
        "STOPPED",
        "COMPOSING",
        "READY",
      ];
    default:
      return ["DRAFT"];
  }
}

export async function requireCurrentAuthority(
  ctx: Context,
  call: Call,
  timestamp: number,
  chapterStatuses: readonly ChapterStatus[] = allowedChapterStatuses(call),
  deletionDenial: DeletionDenial = "call_access_denied",
) {
  const [authority, callerDevice, chapter] = await Promise.all([
    resolveAuthority(ctx, call, timestamp, call, deletionDenial),
    ctx.db.get(call.callerDeviceId),
    ctx.db.get(call.chapterId),
  ]);
  boundDevice(callerDevice, call.callerAdultId, call.environment);
  if (call.recipientDeviceId) {
    boundDevice(await ctx.db.get(call.recipientDeviceId), call.recipientAdultId, call.environment);
  }
  if (
    authority.consentGrantId !== call.consentGrantId ||
    authority.consentGrantVersion !== call.consentGrantVersion ||
    !chapter ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId ||
    !chapterStatuses.includes(chapter.status)
  ) {
    deny("call_authority_changed");
  }
}

function summary(call: Call, result: Pick<Call, "status" | "version" | "authorityRevision">) {
  return {
    callId: call._id,
    chapterId: call.chapterId,
    expiresAt: call.expiresAt,
    status: result.status,
    version: result.version,
    authorityRevision: result.authorityRevision,
  };
}

export async function auditCall(
  ctx: MutationCtx,
  callId: Id<"callSessions">,
  action: CallCommand | "create" | "acknowledge",
  timestamp: number,
  actorUserId?: Id<"users">,
) {
  await ctx.db.insert("auditLogs", {
    actorUserId,
    action: `call.${action}`,
    targetType: "call_session",
    targetId: callId,
    createdAt: timestamp,
  });
}

export async function intentFor(ctx: Context, call: Call) {
  const rows = await ctx.db
    .query("callNotificationIntents")
    .withIndex("by_call", (q) => q.eq("callId", call._id))
    .take(2);
  const [intent] = rows;
  if (
    rows.length !== 1 ||
    !intent ||
    intent.recipientAdultId !== call.recipientAdultId ||
    intent.expiresAt !== call.expiresAt
  ) {
    deny("call_intent_unavailable");
  }
  return intent;
}

async function closeDraft(ctx: MutationCtx, call: Call, timestamp: number) {
  const chapter = await ctx.db.get(call.chapterId);
  if (
    !chapter ||
    chapter.status !== "DRAFT" ||
    chapter.familyId !== call.familyId ||
    chapter.profileId !== call.profileId
  ) {
    deny("call_chapter_unavailable");
  }
  await ctx.db.patch(chapter._id, {
    status: "CANCELLED",
    version: chapter.version + 1,
    updatedAt: timestamp,
  });
}

async function persistTransition(
  ctx: MutationCtx,
  call: Call,
  command: CallCommand,
  transition: Extract<ReturnType<typeof decideCallTransition>, { status: Call["status"] }>,
  timestamp: number,
  device?: Device,
  deliveredDeviceIds?: Id<"trustedDevices">[],
) {
  const intent = await intentFor(ctx, call);
  const next = {
    status: transition.status,
    open: transition.open,
    version: call.version + 1,
    authorityRevision: call.authorityRevision + Number(transition.authorityChanged),
    updatedAt: timestamp,
  };

  if (command === "dispatch") {
    if (intent.status !== "PENDING") deny("call_intent_unavailable");
    await ctx.db.patch(intent._id, { status: "DISPATCHING", updatedAt: timestamp });
  } else if (command === "deliver") {
    if (intent.status !== "DISPATCHING" || !deliveredDeviceIds?.length)
      deny("call_delivery_unproven");
    await ctx.db.patch(intent._id, {
      status: "DELIVERED",
      deliveredDeviceIds,
      updatedAt: timestamp,
    });
  } else {
    await ctx.db.patch(intent._id, {
      status: "CLOSED",
      deliveredDeviceIds: [],
      updatedAt: timestamp,
    });
  }
  if (!next.open) await closeDraft(ctx, call, timestamp);
  if (!next.open && (command === "cancel" || command === "fail")) {
    // A completed chapter-room provision has no other teardown owner. The call close and the exact
    // room-shutdown intent commit together; incomplete provisioning stays with its fenced discard.
    await enqueueChapterShutdownForCall(
      ctx,
      call,
      command,
      {
        adultId: device?.adultUserId ?? call.callerAdultId,
        deviceId: device?._id ?? call.callerDeviceId,
      },
      next.version,
      next.authorityRevision,
      timestamp,
    );
  }
  if (!next.open && call.adultLobby) {
    // A bound lobby has live media even before handoff. Pair its removal with the terminal close in
    // this transaction; no later command can still observe the closed call and invent the binding.
    if (command !== "cancel" && command !== "fail") {
      throw new Error("unexpected bound lobby terminal transition");
    }
    await schedulePreactiveLobbyShutdown(
      ctx,
      call,
      {
        status: command === "fail" ? "FAILED" : "CANCELLED",
        version: next.version,
        authorityRevision: next.authorityRevision,
        command,
        actorAdultId: device?.adultUserId ?? call.callerAdultId,
        actorDeviceId: device?._id ?? call.callerDeviceId,
      },
      timestamp,
    );
  }
  await ctx.db.patch(call._id, {
    ...next,
    ...(command === "accept" && device ? { recipientDeviceId: device._id } : {}),
    ...(!next.open && call.adultLobby ? { adultLobby: undefined } : {}),
  });
  if (!next.open || command === "accept") await cancelCallPrompts(ctx, call._id, timestamp);
  await auditCall(ctx, call._id, command, timestamp, device?.adultUserId);
  return next;
}

async function rejectActiveConflicts(
  ctx: MutationCtx,
  participants: Participants,
  timestamp: number,
) {
  const { familyId, profileId, callerAdultId, recipientAdultId } = participants;
  const byCaller = (adultId: Id<"users">) =>
    ctx.db
      .query("callSessions")
      .withIndex("by_caller_open", (q) => q.eq("callerAdultId", adultId).eq("open", true))
      .take(2);
  const byRecipient = (adultId: Id<"users">) =>
    ctx.db
      .query("callSessions")
      .withIndex("by_recipient_open", (q) => q.eq("recipientAdultId", adultId).eq("open", true))
      .take(2);
  const conflicts = await Promise.all([
    ctx.db
      .query("callSessions")
      .withIndex("by_family_profile_open", (q) =>
        q.eq("familyId", familyId).eq("profileId", profileId).eq("open", true),
      )
      .take(2),
    byCaller(callerAdultId),
    byRecipient(callerAdultId),
    byCaller(recipientAdultId),
    byRecipient(recipientAdultId),
  ]);
  if (conflicts.some((rows) => rows.length > 1)) deny("call_conflict");
  const unique = new Map(conflicts.flat().map((call) => [call._id, call]));
  for (const call of unique.values()) {
    const transition = decideCallTransition(call, "expire", timestamp);
    if ("code" in transition) deny("call_conflict");
    await persistTransition(ctx, call, "expire", transition, timestamp);
  }
}

export async function expireCallAtDeadline(ctx: MutationCtx, callId: Id<"callSessions">) {
  const call = await ctx.db.get(callId);
  if (!call?.open) return;

  const timestamp = Date.now();
  const transition = decideCallTransition(call, "expire", timestamp);
  if ("code" in transition) return;

  // Read and write the current call version in one transaction, including any concurrent claim.
  await persistTransition(ctx, call, "expire", transition, timestamp);
}

export async function nextAdventureChapterNumber(
  ctx: Context,
  { familyId, profileId }: Pick<Participants, "familyId" | "profileId">,
  lineageKey: string,
) {
  const latest = await ctx.db
    .query("chapters")
    .withIndex("by_adventure_chapter", (q) =>
      q
        .eq("familyId", familyId)
        .eq("profileId", profileId)
        .eq("continuation.lineageKey", lineageKey)
        .gte("continuation.chapterNumber", 2),
    )
    .order("desc")
    .first();
  const next = (latest?.continuation?.chapterNumber ?? 1) + 1;
  if (!Number.isSafeInteger(next)) deny("call_chapter_unavailable");
  return next;
}

export async function requireCallRecipientDevice(
  ctx: Context,
  recipientAdultId: Id<"users">,
  environment: Call["environment"],
) {
  const device = await ctx.db
    .query("trustedDevices")
    .withIndex("by_adult_environment_status", (q) =>
      q.eq("adultUserId", recipientAdultId).eq("environment", environment).eq("status", "active"),
    )
    .first();
  if (!device) deny("call_recipient_device_unavailable");
}

export async function createCall(
  ctx: MutationCtx,
  args: CreateArgs,
  continuation?: ContinuationCreate,
) {
  requireRequestId(args.requestId);
  const environment = callEnvironment();
  const device = await actingDevice(ctx, environment);
  const timestamp = Date.now();
  const participants = {
    familyId: args.familyId,
    profileId: args.profileId,
    recipientAdultId: args.recipientAdultId,
    callerAdultId: device.adultUserId,
  };
  if (!adultBetaParticipantsAllowed(participants, timestamp)) deny("call_access_denied");
  const receipt = await ctx.db
    .query("callCreateReceipts")
    .withIndex("by_caller_request", (q) =>
      q.eq("callerAdultId", device.adultUserId).eq("requestId", args.requestId),
    )
    .unique();
  if (receipt) {
    const call = await ctx.db.get(receipt.callId);
    if (
      !call ||
      call.environment !== environment ||
      call.callerAdultId !== device.adultUserId ||
      call.callerDeviceId !== device._id ||
      call.familyId !== args.familyId ||
      call.profileId !== args.profileId ||
      call.recipientAdultId !== args.recipientAdultId ||
      receipt.callerDeviceId !== device._id ||
      receipt.continuationFingerprint !== continuation?.requestFingerprint
    ) {
      // Only an authorized request may learn that this caller's key conflicts.
      await requireParticipantScope(ctx, participants);
      deny("call_request_conflict");
    }
    if (continuation) {
      const [chapter, deletion] = await Promise.all([
        ctx.db.get(call.chapterId),
        ctx.db
          .query("chapterDeletionRequests")
          .withIndex("by_chapter", (q) => q.eq("chapterId", call.chapterId))
          .first(),
      ]);
      if (
        !chapter ||
        chapter.familyId !== call.familyId ||
        chapter.profileId !== call.profileId ||
        chapter.status === "DELETING" ||
        chapter.status === "DELETED" ||
        deletion ||
        chapter.continuation?.lineageKey !== continuation.lineageKey ||
        chapter.continuation.chapterNumber !== continuation.chapterNumber
      ) {
        deny("call_chapter_unavailable");
      }
    }
    if (call.open) await requireCurrentAuthority(ctx, call, timestamp);
    else await resolveAuthority(ctx, participants, timestamp);
    return summary(call, { status: "CREATED", version: 1, authorityRevision: 1 });
  }

  const authority = await resolveAuthority(ctx, participants, timestamp);
  if (
    continuation &&
    continuation.chapterNumber !==
      (await nextAdventureChapterNumber(ctx, participants, continuation.lineageKey))
  ) {
    deny("call_version_conflict");
  }
  await requireCallRecipientDevice(ctx, args.recipientAdultId, environment);

  await rejectActiveConflicts(ctx, participants, timestamp);
  const chapterId = await ctx.db.insert("chapters", {
    schemaVersion: 1,
    familyId: args.familyId,
    profileId: args.profileId,
    status: "DRAFT",
    ...(continuation && {
      continuation: {
        lineageKey: continuation.lineageKey,
        chapterNumber: continuation.chapterNumber,
      },
    }),
    version: 1,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  const expiresAt = timestamp + ringWindowMs;
  const initial = { status: "CREATED", version: 1, authorityRevision: 1 } as const;
  const callId = await ctx.db.insert("callSessions", {
    ...participants,
    ...authority,
    ...initial,
    ...(continuation && { continuationSeedOptionIds: continuation.seedOptionIds }),
    schemaVersion: 1,
    environment,
    chapterId,
    expiresAt,
    open: true,
    callerDeviceId: device._id,
    createdAt: timestamp,
    updatedAt: timestamp,
  });
  await ctx.db.insert("callNotificationIntents", {
    callId,
    recipientAdultId: args.recipientAdultId,
    expiresAt,
    status: "PENDING",
    deliveredDeviceIds: [],
    updatedAt: timestamp,
  });
  await enqueueCallPrompts(
    ctx,
    {
      _id: callId,
      environment,
      recipientAdultId: args.recipientAdultId,
      authorityRevision: initial.authorityRevision,
      expiresAt,
    },
    timestamp,
  );
  await ctx.db.insert("callCreateReceipts", {
    callerAdultId: device.adultUserId,
    callerDeviceId: device._id,
    callId,
    requestId: args.requestId,
    ...(continuation && { continuationFingerprint: continuation.requestFingerprint }),
  });
  await scheduleCallExpiry(ctx, callId, expiresAt);
  await auditCall(ctx, callId, "create", timestamp, device.adultUserId);
  return { callId, chapterId, expiresAt, ...initial };
}

async function runCommand(
  ctx: MutationCtx,
  args: VersionedCommand,
  command: CallCommand,
  device?: Device,
  delivery?: Delivery,
) {
  requireRequestId(args.requestId);
  if (!Number.isSafeInteger(args.expectedVersion) || args.expectedVersion < 1) {
    deny("call_version_invalid");
  }
  const call = await ctx.db.get(args.callId);
  if (!call || call.environment !== callEnvironment()) deny("call_unavailable");
  const timestamp = Date.now();
  const shouldAnswer = command === "accept" || command === "decline";
  if (device) {
    if (shouldAnswer && call.recipientAdultId !== device.adultUserId) deny("call_access_denied");
    if (command === "cancel" && call.callerDeviceId !== device._id) deny("call_access_denied");
  }

  let deliveredDeviceIds: Id<"trustedDevices">[] | undefined;
  if (delivery) {
    if (delivery.deviceIds.length < 1 || delivery.deviceIds.length > 25)
      deny("call_delivery_unproven");
    deliveredDeviceIds = [...new Set(delivery.deviceIds)].sort();
    const intent = await intentFor(ctx, call);
    if (intent._id !== delivery.intentId) deny("call_delivery_unproven");
  }

  if (shouldAnswer || command === "dispatch" || command === "deliver") {
    if (call.open) await requireCurrentAuthority(ctx, call, timestamp);
    else if (command !== "decline" && !adultBetaParticipantsAllowed(call, timestamp)) {
      deny("call_access_denied");
    }
  }
  const receipt = await ctx.db
    .query("callCommandReceipts")
    .withIndex("by_call_device_request", (q) =>
      q.eq("callId", call._id).eq("deviceId", device?._id).eq("requestId", args.requestId),
    )
    .unique();
  if (receipt) {
    if (
      receipt.command !== command ||
      receipt.expectedVersion !== args.expectedVersion ||
      JSON.stringify(receipt.deliveredDeviceIds) !== JSON.stringify(deliveredDeviceIds)
    ) {
      deny("call_request_conflict");
    }
    if (command === "accept" && call.status !== "ACCEPTED" && !isJoiningLobby(call.status)) {
      deny("call_transition_invalid");
    }
    return summary(call, receipt);
  }

  if (shouldAnswer && call.recipientDeviceId) deny("call_claimed");
  const transition = decideCallTransition(call, command, timestamp);
  if ("code" in transition) deny(transition.code);
  if (call.version !== args.expectedVersion) deny("call_version_conflict");

  if (shouldAnswer) {
    const intent = await intentFor(ctx, call);
    if (
      !device ||
      intent.status !== "DELIVERED" ||
      !intent.deliveredDeviceIds.includes(device._id)
    ) {
      deny("call_delivery_unproven");
    }
  }
  if (deliveredDeviceIds) {
    for (const id of deliveredDeviceIds) {
      boundDevice(await ctx.db.get(id), call.recipientAdultId, call.environment);
    }
  }

  const result = await persistTransition(
    ctx,
    call,
    command,
    transition,
    timestamp,
    device,
    deliveredDeviceIds,
  );
  await ctx.db.insert("callCommandReceipts", {
    callId: call._id,
    deviceId: device?._id,
    requestId: args.requestId,
    command,
    expectedVersion: args.expectedVersion,
    deliveredDeviceIds,
    status: result.status,
    version: result.version,
    authorityRevision: result.authorityRevision,
  });
  return summary(call, result);
}

export async function runAdultCallCommand(
  ctx: MutationCtx,
  args: VersionedCommand,
  command: "accept" | "decline" | "cancel",
) {
  const environment = callEnvironment();
  const device =
    command === "cancel"
      ? (await actingAdultDevice(ctx, environment)).device
      : await actingDevice(ctx, environment);
  return runCommand(ctx, args, command, device);
}

export async function runInternalCallCommand(
  ctx: MutationCtx,
  args: VersionedCommand,
  command: "dispatch" | "expire" | "fail",
) {
  return runCommand(ctx, args, command);
}

export async function recordCallDelivery(ctx: MutationCtx, args: VersionedCommand & Delivery) {
  return runCommand(ctx, args, "deliver", undefined, args);
}

/**
 * Proves foreground receipt for exactly one server-derived device using the canonical dispatch and
 * delivery transitions. Existing deliveries are extended, never replaced, and no other device is
 * marked delivered: accepting a call still requires this device to be in the intent's delivery set.
 */
export async function recordForegroundDelivery(
  ctx: MutationCtx,
  call: Call,
  device: Device,
  timestamp: number,
): Promise<ForegroundDeliveryResult> {
  const intent = await intentFor(ctx, call);
  await acknowledgeCallPrompt(ctx, call, device, timestamp);

  if (call.status === "CREATED") {
    // The recipient already holds the visible intent, so prove the dispatch claim and delivery in
    // one transaction instead of waiting on an unavailable push provider.
    if (intent.status !== "PENDING") deny("call_intent_unavailable");
    const dispatch = decideCallTransition(call, "dispatch", timestamp);
    if ("code" in dispatch) deny(dispatch.code);
    const dispatched = await persistTransition(ctx, call, "dispatch", dispatch, timestamp, device);
    const afterDispatch: Call = { ...call, ...dispatched };
    const delivery = decideCallTransition(afterDispatch, "deliver", timestamp);
    if ("code" in delivery) deny(delivery.code);
    return persistTransition(ctx, afterDispatch, "deliver", delivery, timestamp, device, [
      device._id,
    ]);
  }

  if (call.status === "NOTIFYING") {
    if (intent.status !== "DISPATCHING") deny("call_intent_unavailable");
    const delivery = decideCallTransition(call, "deliver", timestamp);
    if ("code" in delivery) deny(delivery.code);
    return persistTransition(
      ctx,
      call,
      "deliver",
      delivery,
      timestamp,
      device,
      [...new Set([...intent.deliveredDeviceIds, device._id])].sort(),
    );
  }

  if (call.status === "RINGING") {
    if (intent.status !== "DELIVERED") deny("call_intent_unavailable");
    // The call is already ringing. Another eligible device extends the proven delivery set without
    // changing the call version, so its later claim still competes on the same canonical version.
    await ctx.db.patch(intent._id, {
      status: "DELIVERED",
      deliveredDeviceIds: [...new Set([...intent.deliveredDeviceIds, device._id])].sort(),
      updatedAt: timestamp,
    });
    return {
      status: call.status,
      version: call.version,
      authorityRevision: call.authorityRevision,
    };
  }

  const transition = decideCallTransition(call, "deliver", timestamp);
  if ("code" in transition) deny(transition.code);
  deny("call_transition_invalid");
}
