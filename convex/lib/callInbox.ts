import { FAMILY_TENANT_MIGRATION_VERSION } from "@storytime/validators";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requireAuthenticatedUser, requireFamilyCapability } from "../guards";
import {
  adultBetaActorAllowed,
  adultBetaParticipantsAllowed,
  readAdultBetaPolicy,
} from "./adultBeta";
import {
  actingAdultDevice,
  auditCall,
  callEnvironment,
  intentFor,
  isClerkAdult,
  profileDeletionPending,
  recordForegroundDelivery,
  requireCurrentAuthority,
  requireRequestId,
} from "./calls";
import { resolveFamilyChapterEntitlement } from "./chapterCredits";
import { requireChildModeSession } from "./childMode";
import { readProfileConsentAuthority } from "./consentGrants";
import { incrementDeliveryUsage } from "./deliveryUsage";
import { DomainError } from "./errors";

/**
 * Foreground call inbox. Queries are read-only: a visible card never marks delivery. Only the
 * authenticated device's explicit acknowledgement can prove receipt, and it extends the canonical
 * delivery set for this device alone.
 */

type Context = QueryCtx | MutationCtx;
type Call = Doc<"callSessions">;
type Intent = Doc<"callNotificationIntents">;
type Device = Doc<"trustedDevices">;
type Adult = Doc<"users">;
type Membership = Doc<"familyMembers">;
type Role = "caller" | "recipient";

export type CallView = {
  callId: Id<"callSessions">;
  status: Call["status"];
  version: number;
  authorityRevision: number;
  expiresAt: number;
  role: Role;
  canAcknowledge: boolean;
  canAccept: boolean;
  canDecline: boolean;
  canCancel: boolean;
  childSafetyRequested?: true;
};

export type CallRecipient = {
  adultId: Id<"users">;
  label: string;
};

type FamilyProfile = {
  familyId: Id<"families">;
  profileId: Id<"profiles">;
};

type VersionedAcknowledgement = {
  callId: Id<"callSessions">;
  expectedVersion: number;
  requestId: string;
};

/** Families are small, but every list read still carries a hard upper bound. */
const recipientMemberLimit = 25;
/** Canonical conflict checks allow at most one open call per adult per role. */
const openCallLimit = 2;
/** Only the most recent terminal rows can be read, and only for previously eligible devices. */
const terminalCallLimit = 10;
const safetyAlertLimit = 20;
const receiptScanLimit = 4;
/** Native and web clients both reject over-long or over-populated recipient payloads. */
const labelLimit = 80;
const recipientLimit = 50;

const awaitingStatuses = new Set<Call["status"]>(["CREATED", "NOTIFYING", "RINGING"]);
const cancellableStatuses = new Set<Call["status"]>([
  "CREATED",
  "NOTIFYING",
  "RINGING",
  "ACCEPTED",
  "JOINING",
  "ADULT_LOBBY",
  "ADULT_VERIFIED",
  "HANDOFF_CONFIRMED",
]);

function deny(code: string): never {
  throw new ConvexError({ code });
}

async function requireInboxBetaActor(ctx: Context, adult: Adult, timestamp: number) {
  const policy = readAdultBetaPolicy(timestamp);
  if (!(await adultBetaActorAllowed(ctx, adult._id, policy))) deny("call_access_denied");
  return policy;
}

/**
 * The viewer's own access to the call's family and profile. Revoked membership, a deleted or
 * deleting profile, and an inactive family all hide the call instead of leaking its metadata.
 */
async function hasCallProfileAccess(ctx: Context, call: FamilyProfile, adult: Adult) {
  const profile = await ctx.db.get(call.profileId);
  if (
    !profile ||
    profile.familyId !== call.familyId ||
    profile.status !== "active" ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION ||
    (await profileDeletionPending(ctx, call.profileId))
  ) {
    return false;
  }
  try {
    await requireFamilyCapability(ctx, call.familyId, "profiles:view", {
      authenticatedUser: adult,
      profileId: call.profileId,
      profileOwnerUserId: profile.ownerUserId,
    });
    return true;
  } catch (error) {
    if (error instanceof DomainError) return false;
    throw error;
  }
}

async function hasVisibleChildSafetyCause(ctx: Context, call: Call) {
  if (!call.childSafetyRequested) return false;
  const chapter = await ctx.db.get(call.chapterId);
  return (
    chapter?.familyId === call.familyId &&
    chapter.profileId === call.profileId &&
    chapter.status !== "DELETING" &&
    chapter.status !== "DELETED"
  );
}

/**
 * Whether every command precondition still holds for an open call. Queries use this only to make
 * the action flags truthful; the command handlers re-run the same checks before any write.
 */
async function hasCurrentCallAuthority(ctx: Context, call: Call, timestamp: number) {
  try {
    await requireCurrentAuthority(ctx, call, timestamp);
    return true;
  } catch (error) {
    if (error instanceof ConvexError || error instanceof DomainError) return false;
    throw error;
  }
}

async function readIntent(ctx: Context, call: Call): Promise<Intent | null> {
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
    return null;
  }
  return intent;
}

/** Device-scoped proof written by `acknowledge`; internal delivery receipts carry no device. */
function isAckReceipt(receipt: Doc<"callCommandReceipts">, deviceId: Id<"trustedDevices">) {
  const delivered = receipt.deliveredDeviceIds;
  return receipt.command === "deliver" && delivered?.length === 1 && delivered[0] === deviceId;
}

function readDeviceReceipts(
  ctx: Context,
  callId: Id<"callSessions">,
  deviceId: Id<"trustedDevices">,
) {
  return ctx.db
    .query("callCommandReceipts")
    .withIndex("by_call_device_request", (q) => q.eq("callId", callId).eq("deviceId", deviceId))
    .take(receiptScanLimit);
}

/**
 * Which devices may read a call. Unanswered calls are visible to every active device of the
 * recipient adult in the current environment so a second device can still prove receipt. Once a
 * call is claimed or terminal, only the claiming device and devices with a persisted receipt see
 * it, which bounds terminal reads to previously eligible devices.
 */
async function recipientCanRead(ctx: Context, call: Call, intent: Intent | null, device: Device) {
  if (call.recipientDeviceId === device._id) return true;
  if (call.open && awaitingStatuses.has(call.status)) return true;
  if (intent?.status === "DELIVERED" && intent.deliveredDeviceIds.includes(device._id)) {
    return true;
  }
  const receipts = await readDeviceReceipts(ctx, call._id, device._id);
  return receipts.some((receipt) => isAckReceipt(receipt, device._id));
}

function projectCallView(
  call: Call,
  intent: Intent | null,
  role: Role,
  device: Device,
  timestamp: number,
  actionable: boolean,
  childSafetyRequested: boolean,
): CallView {
  const live = call.open && timestamp < call.expiresAt;
  const claimed = Boolean(call.recipientDeviceId);
  const delivered =
    intent?.status === "DELIVERED" && intent.deliveredDeviceIds.includes(device._id);
  const waiting = role === "recipient" && call.open && !claimed && live;
  const canAcknowledge =
    actionable &&
    waiting &&
    !delivered &&
    ((call.status === "CREATED" && intent?.status === "PENDING") ||
      (call.status === "NOTIFYING" && intent?.status === "DISPATCHING") ||
      (call.status === "RINGING" && intent?.status === "DELIVERED"));
  const canAnswer = actionable && waiting && call.status === "RINGING" && delivered;
  return {
    callId: call._id,
    status: call.status,
    version: call.version,
    authorityRevision: call.authorityRevision,
    expiresAt: call.expiresAt,
    role,
    canAcknowledge,
    canAccept: canAnswer,
    canDecline: canAnswer,
    canCancel: role === "caller" && call.open && cancellableStatuses.has(call.status),
    ...(childSafetyRequested ? { childSafetyRequested: true as const } : {}),
  };
}

type ReadCaches = {
  access: Map<string, boolean>;
  authority: Map<Id<"callSessions">, boolean>;
};

async function readCallView(
  ctx: Context,
  call: Call,
  adult: Adult,
  device: Device,
  timestamp: number,
  caches?: ReadCaches,
): Promise<CallView | null> {
  if (!adultBetaParticipantsAllowed(call, timestamp)) return null;
  const role: Role | null =
    call.callerAdultId === adult._id && call.callerDeviceId === device._id
      ? "caller"
      : call.recipientAdultId === adult._id
        ? "recipient"
        : null;
  if (!role) return null;

  const accessKey = `${call.familyId}:${call.profileId}`;
  let visible = caches?.access.get(accessKey);
  if (visible === undefined) {
    visible = await hasCallProfileAccess(ctx, call, adult);
    caches?.access.set(accessKey, visible);
  }
  if (!visible) return null;

  const intent = await readIntent(ctx, call);
  if (role === "recipient" && !(await recipientCanRead(ctx, call, intent, device))) {
    return null;
  }

  let actionable = true;
  if (call.open) {
    const cached = caches?.authority.get(call._id);
    if (cached === undefined) {
      actionable = await hasCurrentCallAuthority(ctx, call, timestamp);
      caches?.authority.set(call._id, actionable);
    } else {
      actionable = cached;
    }
  }
  return projectCallView(
    call,
    intent,
    role,
    device,
    timestamp,
    actionable,
    await hasVisibleChildSafetyCause(ctx, call),
  );
}

function compareViews(left: CallView, right: CallView) {
  if (left.expiresAt !== right.expiresAt) return right.expiresAt - left.expiresAt;
  return left.callId < right.callId ? -1 : left.callId > right.callId ? 1 : 0;
}

function isUnsafeLabelCode(code: number) {
  return (
    code <= 0x1f ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

function safeAdultLabel(adult: Adult, role: Membership["role"]) {
  const fallback =
    role === "owner" ? "Family owner" : role === "guardian" ? "Guardian" : "Approved adult";
  if (typeof adult.displayName !== "string") return fallback;
  // Control characters, line separators and bidi overrides are never safe in a display label.
  const normalized = [...adult.displayName]
    .map((character) => (isUnsafeLabelCode(character.codePointAt(0) ?? 0) ? " " : character))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  let label = "";
  for (const character of normalized) {
    if (label.length + character.length > labelLimit) break;
    label += character;
  }
  return label.trim() || fallback;
}

function compareRecipients(left: CallRecipient, right: CallRecipient) {
  const leftLabel = left.label.toLowerCase();
  const rightLabel = right.label.toLowerCase();
  if (leftLabel !== rightLabel) return leftLabel < rightLabel ? -1 : 1;
  return left.adultId < right.adultId ? -1 : left.adultId > right.adultId ? 1 : 0;
}

/**
 * Adults the current caller may target for this profile. The exact create-call gates are reused:
 * current membership and profile assignment, verified child-session consent, the family's net
 * available chapter credits, an active recipient device in this environment, and no self-targeting.
 */
export async function listCallRecipients(
  ctx: QueryCtx,
  args: FamilyProfile,
): Promise<CallRecipient[]> {
  const environment = callEnvironment();
  const timestamp = Date.now();
  const caller = await requireAuthenticatedUser(ctx).catch((error: unknown) => {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  });
  if (!isClerkAdult(caller)) deny("call_access_denied");
  const policy = await requireInboxBetaActor(ctx, caller, timestamp);
  if (
    policy.mode === "hosted" &&
    (args.familyId !== policy.familyId || args.profileId !== policy.syntheticProfileId)
  ) {
    deny("call_access_denied");
  }

  const [profile, family] = await Promise.all([
    ctx.db.get(args.profileId),
    ctx.db.get(args.familyId),
  ]);
  if (
    !profile ||
    !family ||
    profile.familyId !== args.familyId ||
    profile.status !== "active" ||
    profile.tenantMigrationVersion !== FAMILY_TENANT_MIGRATION_VERSION ||
    (await profileDeletionPending(ctx, profile._id))
  ) {
    deny("call_access_denied");
  }

  const options = {
    authenticatedUser: caller,
    profileId: profile._id,
    profileOwnerUserId: profile.ownerUserId,
  };
  try {
    await requireFamilyCapability(ctx, args.familyId, "profiles:view", options);
  } catch (error) {
    if (error instanceof DomainError) deny("call_access_denied");
    throw error;
  }

  const consent = await readProfileConsentAuthority(
    ctx,
    { familyId: args.familyId, profileId: args.profileId },
    ["child_session"],
    timestamp,
  );
  if (!consent.allowed) deny("call_consent_unavailable");

  try {
    await requireFamilyCapability(ctx, args.familyId, "chapters:start", {
      ...options,
      consentVerified: true,
    });
  } catch (error) {
    if (error instanceof DomainError) deny("call_access_denied");
    throw error;
  }

  const entitlement = await resolveFamilyChapterEntitlement(
    ctx,
    { familyId: family._id, ownerUserId: family.ownerUserId, environment },
    timestamp,
  );
  if (!entitlement || entitlement.available < 1) deny("call_entitlement_unavailable");

  const memberships: Membership[] = [];
  for (const role of ["owner", "guardian", "approved_adult"] as const) {
    memberships.push(
      ...(await ctx.db
        .query("familyMembers")
        .withIndex("by_family_role_status", (q) =>
          q.eq("familyId", args.familyId).eq("role", role).eq("status", "active"),
        )
        .take(recipientMemberLimit)),
    );
  }

  const recipients: CallRecipient[] = [];
  const seen = new Set<Id<"users">>();
  for (const membership of memberships) {
    const adultId = membership.adultUserId;
    if (adultId === caller._id || seen.has(adultId)) continue;
    if (policy.mode === "hosted" && !policy.adultIds.includes(adultId)) continue;
    seen.add(adultId);
    const adult = await ctx.db.get(adultId);
    if (!adult || !isClerkAdult(adult)) continue;
    try {
      await requireFamilyCapability(ctx, args.familyId, "chapters:receive", {
        ...options,
        authenticatedUser: adult,
        consentVerified: true,
      });
      await requireFamilyCapability(ctx, args.familyId, "chapters:supervise", {
        ...options,
        authenticatedUser: adult,
        consentVerified: true,
      });
    } catch (error) {
      if (error instanceof DomainError) continue;
      throw error;
    }
    const device = await ctx.db
      .query("trustedDevices")
      .withIndex("by_adult_environment_status", (q) =>
        q.eq("adultUserId", adultId).eq("environment", environment).eq("status", "active"),
      )
      .first();
    if (!device) continue;
    recipients.push({ adultId, label: safeAdultLabel(adult, membership.role) });
  }
  return recipients.sort(compareRecipients).slice(0, recipientLimit);
}

export async function listCallInbox(ctx: QueryCtx): Promise<CallView[]> {
  const environment = callEnvironment();
  const timestamp = Date.now();
  const { adult, device } = await actingAdultDevice(ctx, environment);
  await requireInboxBetaActor(ctx, adult, timestamp);

  const [recipientOpen, callerOpen, recipientClosed, callerClosed] = await Promise.all([
    ctx.db
      .query("callSessions")
      .withIndex("by_recipient_open", (q) => q.eq("recipientAdultId", adult._id).eq("open", true))
      .take(openCallLimit),
    ctx.db
      .query("callSessions")
      .withIndex("by_caller_open", (q) => q.eq("callerAdultId", adult._id).eq("open", true))
      .take(openCallLimit),
    ctx.db
      .query("callSessions")
      .withIndex("by_recipient_open", (q) => q.eq("recipientAdultId", adult._id).eq("open", false))
      .order("desc")
      .take(terminalCallLimit),
    ctx.db
      .query("callSessions")
      .withIndex("by_caller_open", (q) => q.eq("callerAdultId", adult._id).eq("open", false))
      .order("desc")
      .take(terminalCallLimit),
  ]);

  const candidates = new Map<Id<"callSessions">, Call>();
  for (const call of recipientOpen) candidates.set(call._id, call);
  for (const call of recipientClosed) candidates.set(call._id, call);
  for (const call of callerOpen) {
    if (call.callerDeviceId === device._id) candidates.set(call._id, call);
  }
  for (const call of callerClosed) {
    if (call.callerDeviceId === device._id) candidates.set(call._id, call);
  }

  const caches: ReadCaches = { access: new Map(), authority: new Map() };
  const views: CallView[] = [];
  for (const call of candidates.values()) {
    if (call.environment !== environment) continue;
    const view = await readCallView(ctx, call, adult, device, timestamp, caches);
    if (view) views.push(view);
  }
  return views.sort(compareViews);
}

export async function readCallDetail(
  ctx: QueryCtx,
  callId: Id<"callSessions">,
): Promise<CallView | null> {
  const environment = callEnvironment();
  const timestamp = Date.now();
  const { adult, device } = await actingAdultDevice(ctx, environment);
  await requireInboxBetaActor(ctx, adult, timestamp);
  const call = await ctx.db.get(callId);
  if (!call || call.environment !== environment) return null;
  return readCallView(ctx, call, adult, device, timestamp);
}

async function actingSafetyAlertAdult(ctx: Context, timestamp: number) {
  const adult = await requireAuthenticatedUser(ctx).catch((error: unknown) => {
    if (error instanceof DomainError) deny(error.code);
    throw error;
  });
  if (!isClerkAdult(adult)) deny("call_access_denied");
  await requireChildModeSession(ctx);
  await requireInboxBetaActor(ctx, adult, timestamp);
  return adult;
}

export async function listPendingSafetyAlerts(ctx: QueryCtx) {
  const environment = callEnvironment();
  const timestamp = Date.now();
  const adult = await actingSafetyAlertAdult(ctx, timestamp);
  const [caller, recipient] = await Promise.all([
    ctx.db
      .query("callSessions")
      .withIndex("by_caller_safety_alert", (q) =>
        q
          .eq("environment", environment)
          .eq("callerAdultId", adult._id)
          .eq("callerSafetyAlertPending", true),
      )
      .order("desc")
      .take(safetyAlertLimit),
    ctx.db
      .query("callSessions")
      .withIndex("by_recipient_safety_alert", (q) =>
        q
          .eq("environment", environment)
          .eq("recipientAdultId", adult._id)
          .eq("recipientSafetyAlertPending", true),
      )
      .order("desc")
      .take(safetyAlertLimit),
  ]);
  const calls = [...caller, ...recipient].sort(
    (left, right) => right._creationTime - left._creationTime,
  );
  const alerts: { callId: Id<"callSessions">; childSafetyRequested: true }[] = [];
  for (const call of calls) {
    if (
      adultBetaParticipantsAllowed(call, timestamp) &&
      (await hasCallProfileAccess(ctx, call, adult)) &&
      (await hasVisibleChildSafetyCause(ctx, call))
    ) {
      alerts.push({ callId: call._id, childSafetyRequested: true });
      if (alerts.length === safetyAlertLimit) break;
    }
  }
  return alerts;
}

export async function acknowledgePendingSafetyAlert(
  ctx: MutationCtx,
  { callId }: { callId: Id<"callSessions"> },
) {
  const environment = callEnvironment();
  const timestamp = Date.now();
  const adult = await actingSafetyAlertAdult(ctx, timestamp);
  const call = await ctx.db.get(callId);
  if (
    !call ||
    call.environment !== environment ||
    (call.callerAdultId !== adult._id && call.recipientAdultId !== adult._id) ||
    !adultBetaParticipantsAllowed(call, timestamp) ||
    !(await hasCallProfileAccess(ctx, call, adult)) ||
    !(await hasVisibleChildSafetyCause(ctx, call))
  ) {
    deny("call_access_denied");
  }
  const pending =
    call.callerAdultId === adult._id ? "callerSafetyAlertPending" : "recipientSafetyAlertPending";
  if (call[pending]) await ctx.db.patch(callId, { [pending]: undefined });
  return { ok: true } as const;
}

function assertForegroundReceipt(call: Call, intent: Intent, timestamp: number) {
  if (!call.open) deny("call_transition_invalid");
  if (timestamp >= call.expiresAt) deny("call_expired");
  switch (call.status) {
    case "CREATED":
      if (intent.status !== "PENDING") deny("call_intent_unavailable");
      break;
    case "NOTIFYING":
      if (intent.status !== "DISPATCHING") deny("call_intent_unavailable");
      break;
    case "RINGING":
      if (intent.status !== "DELIVERED") deny("call_intent_unavailable");
      break;
    default:
      deny("call_transition_invalid");
  }
}

/**
 * A foreground device proves it displayed the call. Receipt is persisted for this device only and
 * replays by request ID; a claimed call keeps its single accepting device and other devices see a
 * safe, read-only projection instead of overwriting delivery state.
 */
export async function acknowledgeCall(
  ctx: MutationCtx,
  args: VersionedAcknowledgement,
): Promise<CallView> {
  requireRequestId(args.requestId);
  if (!Number.isSafeInteger(args.expectedVersion) || args.expectedVersion < 1) {
    deny("call_version_invalid");
  }
  const environment = callEnvironment();
  const timestamp = Date.now();
  const { adult, device } = await actingAdultDevice(ctx, environment);
  await requireInboxBetaActor(ctx, adult, timestamp);
  const call = await ctx.db.get(args.callId);
  if (!call || call.environment !== environment) deny("call_unavailable");
  if (call.callerAdultId === device.adultUserId || call.recipientAdultId !== device.adultUserId) {
    deny("call_access_denied");
  }
  if (
    !adultBetaParticipantsAllowed(call, timestamp) ||
    !(await hasCallProfileAccess(ctx, call, adult))
  ) {
    deny("call_access_denied");
  }
  if (call.open) await requireCurrentAuthority(ctx, call, timestamp);
  const intent = await intentFor(ctx, call);

  const receipt = await ctx.db
    .query("callCommandReceipts")
    .withIndex("by_call_device_request", (q) =>
      q.eq("callId", call._id).eq("deviceId", device._id).eq("requestId", args.requestId),
    )
    .unique();
  if (receipt) {
    if (!isAckReceipt(receipt, device._id) || receipt.expectedVersion !== args.expectedVersion) {
      deny("call_request_conflict");
    }
    return projectCallView(
      call,
      intent,
      "recipient",
      device,
      timestamp,
      true,
      await hasVisibleChildSafetyCause(ctx, call),
    );
  }

  if (call.recipientDeviceId) deny("call_claimed");
  assertForegroundReceipt(call, intent, timestamp);
  if (call.version !== args.expectedVersion) deny("call_version_conflict");

  const priorReceipts = await readDeviceReceipts(ctx, call._id, device._id);
  // A full read could hide an older acknowledgement beyond the bound.
  const firstAcknowledgement =
    priorReceipts.length < receiptScanLimit &&
    !priorReceipts.some((prior) => isAckReceipt(prior, device._id));
  const result = await recordForegroundDelivery(ctx, call, device, timestamp);
  await ctx.db.insert("callCommandReceipts", {
    callId: call._id,
    deviceId: device._id,
    requestId: args.requestId,
    // The device-scoped receipt records the foreground delivery proof; it never grants the
    // internal multi-device delivery authority that only the trusted adapter can attest.
    command: "deliver",
    expectedVersion: args.expectedVersion,
    deliveredDeviceIds: [device._id],
    status: result.status,
    version: result.version,
    authorityRevision: result.authorityRevision,
  });
  if (firstAcknowledgement) await incrementDeliveryUsage(ctx, call, "foregroundAcks", 1);
  await auditCall(ctx, call._id, "acknowledge", timestamp, device.adultUserId);

  const fresh = await ctx.db.get(call._id);
  if (!fresh) deny("call_unavailable");
  const freshIntent = await intentFor(ctx, fresh);
  return projectCallView(fresh, freshIntent, "recipient", device, timestamp, true, false);
}
