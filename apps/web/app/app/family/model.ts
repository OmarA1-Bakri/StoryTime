import { consentScopeSchema, provisionalEligibilitySchema } from "@storytime/validators";
import { z } from "zod";
import { privacyExportStatusSchema } from "../../../../../packages/validators/src/privacyExport";
import { privacyExportSnapshotSchema } from "../../../../../packages/validators/src/privacyExportDelivery";
import { invitationActions, invitationEndpoints, memberRemovalAction } from "./invitation-model";

const id = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);
const version = z.number().int().positive().safe();
const timestamp = z.number().int().nonnegative().safe();
const scope = z.literal("child_session");
const noticeVersion = "2026-07-10";

const notices = z.object({
  noticeVersion: z.string(),
  termsVersion: z.string(),
  privacyPolicyVersion: z.string(),
});

export type NoticeVersions = z.infer<typeof notices>;

export function displayedNoticeKey(versions: NoticeVersions | undefined) {
  if (!versions || !Object.values(versions).every((value) => value === noticeVersion)) return null;
  return noticeVersion;
}

const grant = z.object({
  grantId: id.nullable(),
  version: version.nullable(),
  status: z.enum([
    "NOT_STARTED",
    "PENDING",
    "VERIFIED",
    "REJECTED",
    "SUPERSEDED",
    "EXPIRED",
    "REVOKED",
  ]),
  scopes: z.array(consentScopeSchema),
  expiresAt: timestamp.nullable(),
  attemptExpiresAt: timestamp.nullable().optional(),
  authority: z.discriminatedUnion("allowed", [
    z.object({ allowed: z.literal(false), reason: z.string() }),
    z.object({ allowed: z.literal(true), grantId: id, grantVersion: version }),
  ]),
});

const slot = z.object({ expiresAt: timestamp }).nullable();
const profiles = z.array(z.object({ _id: id, familyId: id, displayName: z.string() }));
export type Grant = z.infer<typeof grant>;
export type Slot = z.infer<typeof slot>;
export type Profile = z.infer<typeof profiles>[number];

export function grantReference(current: Grant | null | undefined) {
  if (!current?.grantId || !current.version) return null;
  return { grantId: current.grantId, expectedVersion: current.version };
}

export function verificationStatus(current: Grant | null | undefined, now: number) {
  if (!current) return "unavailable";
  if (current.status === "VERIFIED") {
    if (current.expiresAt !== null && current.expiresAt <= now) return "expired";
    return current.authority.allowed ? "verified" : "unavailable";
  }
  if (
    current.status === "PENDING" &&
    current.attemptExpiresAt != null &&
    current.attemptExpiresAt <= now
  ) {
    return "expired";
  }
  return (
    {
      NOT_STARTED: "not_started",
      PENDING: "pending",
      REJECTED: "rejected",
      SUPERSEDED: "superseded",
      EXPIRED: "expired",
      REVOKED: "withdrawn",
    } as const
  )[current.status];
}

export function canBeginVerification(current: Grant | null | undefined, now: number) {
  const status = verificationStatus(current, now);
  return ["not_started", "rejected", "superseded", "expired", "withdrawn"].includes(status);
}

export const mediaPermissions = [
  { scope: "chapter_capture", label: "Record story chapters" },
  { scope: "submitted_turn_processing", label: "Process submitted story turns with AI" },
  { scope: "private_replay", label: "Save recordings for private family replay" },
] as const;

export function profilePermissions(current: Grant, scopes: Grant["scopes"], now: number) {
  const status = verificationStatus(current, now);
  const verified = current.status === "VERIFIED" && status !== "expired";
  const policyChanged =
    verified && !current.authority.allowed && current.authority.reason === "policy_changed";
  const changed =
    scopes.length !== current.scopes.length ||
    scopes.some((item) => !current.scopes.includes(item));
  const canEdit = canBeginVerification(current, now) || policyChanged || status === "verified";
  return {
    canEdit,
    canSubmit: canEdit && (!verified || changed || policyChanged),
    confirm: verified && changed,
  };
}

export function activationGrant(
  slot: Slot | undefined,
  current: Grant | null | undefined,
  now: number,
) {
  const reference = grantReference(current);
  if (!slot || slot.expiresAt <= now || !reference || current?.status !== "VERIFIED") return null;
  const { authority } = current;
  if (
    !authority.allowed ||
    authority.grantId !== reference.grantId ||
    authority.grantVersion !== reference.expectedVersion ||
    !current.scopes.includes(scope.value) ||
    (current.expiresAt !== null && current.expiresAt <= now)
  )
    return null;
  return reference;
}

/**
 * Identity of the exact authority that may display the activation form. Changing it must discard
 * any draft child display name, so it is the React key for that form.
 */
export function activationFormKey(
  slot: Slot | undefined,
  current: Grant | null | undefined,
  now: number,
) {
  if (!slot) return null;
  const reference = activationGrant(slot, current, now);
  if (!reference) return null;
  return `${reference.grantId}.${reference.expectedVersion}.${slot.expiresAt}`;
}

export type ActivationDraft = { editing: boolean; name: string };

export const emptyActivationDraft: ActivationDraft = { editing: false, name: "" };

export type ActivationDraftEvent =
  { type: "open" } | { type: "close" } | { type: "name"; value: string } | { type: "settled" };

/**
 * The child display name is a bounded, sensitive draft. It is never carried across a settled
 * command or a stale authority, even when the submission failed before persisting anything.
 */
export function updateActivationDraft(
  draft: ActivationDraft,
  event: ActivationDraftEvent,
): ActivationDraft {
  switch (event.type) {
    case "open":
      return { editing: true, name: "" };
    case "close":
    case "settled":
      return { editing: false, name: "" };
    case "name":
      return draft.editing ? { editing: true, name: event.value } : draft;
  }
}

/** A form may supply its own retry-stable idempotency key; otherwise use the server's. */
export function setupRequestId(candidate: unknown, fallback: string) {
  const selected =
    typeof candidate === "string" && id.safeParse(candidate).success ? candidate : fallback;
  return id.safeParse(selected).success ? selected : null;
}

export const endpoints = {
  ...invitationEndpoints,
  "users:getCurrent": ["query", z.object({ _id: id }).nullable()],
  "users:ensureCurrentAdult": ["mutation", id],
  "families:listMine": ["query", z.array(z.object({ _id: id, createdAt: timestamp }))],
  "families:createMine": ["mutation", id],
  "families:getMine": ["query", z.object({ familyId: id, status: z.literal("active") }).nullable()],
  "privacyExport:latest": ["query", privacyExportStatusSchema.nullable()],
  "privacyExport:status": ["query", privacyExportStatusSchema.nullable()],
  "privacyExport:request": ["mutation", privacyExportStatusSchema],
  "privacyExportDelivery:download": ["mutation", privacyExportSnapshotSchema],
  "consentOps:noticeVersions": ["query", notices],
  "consentOps:getCurrent": [
    "query",
    z.object({ status: z.literal("pending"), acceptedAt: timestamp }).nullable(),
  ],
  "consentOps:acceptCurrentNotices": ["mutation", id],
  "childSlots:current": ["query", slot],
  "childSlots:begin": ["mutation", slot.unwrap()],
  "consentOps:current": ["query", grant],
  "consentOps:begin": ["mutation", grant],
  "consentOps:renew": ["mutation", grant],
  "consentOps:withdraw": ["mutation", grant],
  "profiles:listMine": ["query", profiles],
  "profiles:activateFirst": ["mutation", z.object({ profileId: id })],
  "profiles:activationStatus": ["query", z.object({ profileId: id }).nullable()],
} as const;

export type Endpoint = keyof typeof endpoints;
export type Backend = <P extends Endpoint>(
  path: P,
  args: Record<string, string | number | boolean | string[]>,
) => Promise<z.output<(typeof endpoints)[P][1]>>;

/**
 * Each protected command needs a server-issued, action-bound proof in addition to
 * Convex's independent identity, authority, notice and state checks.
 */
export const protectedEndpoints = [
  ...invitationActions,
  memberRemovalAction,
  "consentOps:begin",
  "consentOps:renew",
  "consentOps:withdraw",
  "profiles:activateFirst",
  "privacyExport:request",
  "privacyExportDelivery:download",
] as const satisfies readonly Endpoint[];

export type ProtectedEndpoint = (typeof protectedEndpoints)[number];

/**
 * Server-only issuance of the opaque proof. The web action supplies it; neither its return value
 * nor the proof argument ever reaches the browser.
 */
export type AuthorizeRecentAuth = (
  action: ProtectedEndpoint,
  payload: Record<string, unknown>,
) => Promise<string>;

const reference = { grantId: id, expectedVersion: z.coerce.number().pipe(version) };
const command = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("create") }),
  z.object({
    operation: z.literal("accept"),
    notice: z.literal(noticeVersion),
    recording: z.literal("on"),
    ai: z.literal("on"),
    deletion: z.literal("on"),
  }),
  provisionalEligibilitySchema.extend({ operation: z.literal("eligibility") }).strip(),
  z.object({
    operation: z.literal("verify"),
    notice: z.literal(noticeVersion),
    guardian: z.literal("on"),
  }),
  z.object({ operation: z.literal("activate"), ...reference, displayName: z.string() }),
  z.object({
    operation: z.literal("profile_permissions"),
    profileId: id,
    grantId: reference.grantId.optional(),
    expectedVersion: reference.expectedVersion.optional(),
    notice: z.literal(noticeVersion),
    guardian: z.literal("on"),
    chapter_capture: z.literal("on").optional(),
    submitted_turn_processing: z.literal("on").optional(),
    private_replay: z.literal("on").optional(),
    confirm: z.literal("on").optional(),
  }),
  z.object({
    operation: z.literal("withdraw"),
    ...reference,
    profileId: id.optional(),
    confirm: z.literal("on"),
  }),
]);

export type Failure =
  | "denied"
  | "adult_not_registered"
  | "child_mode_locked"
  | "invitation_expired"
  | "invitation_terminal"
  | "invitation_unavailable"
  | "invitation_already_pending"
  | "invitee_unavailable"
  | "unavailable"
  | "export_unavailable"
  | "recent_auth"
  | "verification_cancelled"
  | "provider"
  | "stale"
  | "invalid"
  | "account_changed"
  | "confirm_supersession"
  | "rate_limited";
export type Result =
  { ok: true; familyId?: string } | { ok: false; reason: Failure; retryAfterSeconds?: number };

export type PrivacyExportReceipt = z.output<typeof privacyExportStatusSchema>;
export type PrivacyExportResult<T = PrivacyExportReceipt | null> =
  { ok: true; receipt: T } | Extract<Result, { ok: false }>;
export type PrivacyExportDownloadResult =
  | { ok: true; snapshot: z.output<typeof privacyExportSnapshotSchema> }
  | Extract<Result, { ok: false }>;

export function privacyExportEnabled(env: Readonly<Record<string, string | undefined>>) {
  return (
    (env.APP_ENV === "development" || env.APP_ENV === "test") &&
    env.STORYTIME_PRIVACY_EXPORT_POLICY === "synthetic_v1"
  );
}

export class SetupFailure extends Error {
  constructor(
    readonly reason: Failure,
    readonly retryAfterSeconds?: number,
  ) {
    super(reason);
  }
}

export function failure(error: unknown): {
  ok: false;
  reason: Failure;
  retryAfterSeconds?: number;
} {
  if (!(error instanceof SetupFailure)) return { ok: false, reason: "unavailable" };
  return {
    ok: false,
    reason: error.reason,
    ...(error.retryAfterSeconds === undefined
      ? {}
      : { retryAfterSeconds: error.retryAfterSeconds }),
  };
}

export function sameSession(expected: string, actual: string | null | undefined) {
  return Boolean(actual && expected === actual);
}

/**
 * A protected mutation is only attempted when the web action supplies the server-only issuer.
 * The exact payload object that is forwarded is the one bound into the proof, so a changed
 * argument or a reused proof cannot repeat the write. A missing issuer fails closed rather than
 * relying on the legacy trusted-claim fallback.
 */
async function recentAuthArgs(
  authorize: AuthorizeRecentAuth | undefined,
  action: ProtectedEndpoint,
  payload: Record<string, unknown>,
) {
  if (!authorize) throw new SetupFailure("recent_auth");
  return { recentAuthProof: await authorize(action, payload) };
}

const activationReference = z.object(reference);

async function readActivationGrant(call: Backend, familyId: string, now: () => number) {
  const [currentSlot, currentGrant] = await Promise.all([
    call("childSlots:current", { familyId }),
    call("consentOps:current", { familyId }),
  ]);
  return { currentSlot, current: activationGrant(currentSlot, currentGrant, now()) };
}

export async function checkActivation(
  call: Backend,
  familyId: string | undefined,
  requestId: string,
  input: unknown,
  now: () => number = Date.now,
): Promise<(Result & { ok: false }) | { ok: true; committed: boolean }> {
  if (!familyId || !id.safeParse(familyId).success) return { ok: false, reason: "denied" };
  const parsed = activationReference.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const key = { familyId, requestId, ...parsed.data };
  if (await call("profiles:activationStatus", key)) return { ok: true, committed: true };

  const { current } = await readActivationGrant(call, familyId, now);
  if (current?.grantId !== key.grantId || current.expectedVersion !== key.expectedVersion) {
    return { ok: false, reason: "stale" };
  }
  return { ok: true, committed: false };
}

export async function runSetup(
  call: Backend,
  familyId: string | undefined,
  requestId: string,
  input: unknown,
  now: () => number = Date.now,
  recover = false,
  authorize?: AuthorizeRecentAuth,
): Promise<Result> {
  const parsed = command.safeParse(input);
  if (!parsed.success) return { ok: false, reason: "invalid" };
  const args = parsed.data;
  if (args.operation === "create") {
    await call("users:ensureCurrentAdult", {});
    const families = await call("families:listMine", {});
    const existing = families[0];
    const selected =
      existing?._id ??
      (await call("families:createMine", { creationRequestId: "web_first_family_v1" }));
    return { ok: true, familyId: selected };
  }
  if (!familyId || !id.safeParse(familyId).success) return { ok: false, reason: "denied" };

  switch (args.operation) {
    case "accept":
    case "verify": {
      const versions = await call("consentOps:noticeVersions", {});
      if (displayedNoticeKey(versions) !== args.notice) return { ok: false, reason: "stale" };
      if (args.operation === "accept") {
        await call("consentOps:acceptCurrentNotices", {
          ...versions,
          acceptedRecordingNotice: true,
          acceptedAiProcessingNotice: true,
          acceptedDeletionNotice: true,
        });
        break;
      }
      const [receipt, currentSlot, currentGrant] = await Promise.all([
        call("consentOps:getCurrent", {}),
        call("childSlots:current", { familyId }),
        call("consentOps:current", { familyId }),
      ]);
      const checkedAt = now();
      if (
        !receipt ||
        !currentSlot ||
        currentSlot.expiresAt <= checkedAt ||
        !canBeginVerification(currentGrant, checkedAt)
      ) {
        return { ok: false, reason: "stale" };
      }
      const begin = { ...versions, familyId, requestId, scopes: [scope.value] };
      await call("consentOps:begin", {
        ...begin,
        ...(await recentAuthArgs(authorize, "consentOps:begin", begin)),
      });
      break;
    }
    case "profile_permissions": {
      const scopes: Grant["scopes"] = [scope.value];
      for (const permission of mediaPermissions) {
        if (args[permission.scope]) scopes.push(permission.scope);
      }
      if (!args.chapter_capture && (args.submitted_turn_processing || args.private_replay)) {
        return { ok: false, reason: "invalid" };
      }
      const owned = await call("profiles:listMine", {});
      if (
        !owned.some((profile) => profile._id === args.profileId && profile.familyId === familyId)
      ) {
        return { ok: false, reason: "denied" };
      }
      const target = { familyId, profileId: args.profileId };
      const [versions, receipt, current] = await Promise.all([
        call("consentOps:noticeVersions", {}),
        call("consentOps:getCurrent", {}),
        call("consentOps:current", target),
      ]);
      const predecessor = grantReference(current);
      if (
        displayedNoticeKey(versions) !== args.notice ||
        !receipt ||
        predecessor?.grantId !== args.grantId ||
        predecessor?.expectedVersion !== args.expectedVersion
      ) {
        return { ok: false, reason: "stale" };
      }
      const permission = profilePermissions(current, scopes, now());
      if (!permission.canSubmit) return { ok: false, reason: "stale" };
      if (permission.confirm && !args.confirm) {
        return { ok: false, reason: "confirm_supersession" };
      }
      const attempt = { ...target, ...versions, scopes, requestId };
      if (predecessor) {
        const renewal = { ...attempt, ...predecessor, confirmSupersession: args.confirm === "on" };
        await call("consentOps:renew", {
          ...renewal,
          ...(await recentAuthArgs(authorize, "consentOps:renew", renewal)),
        });
      } else {
        if (
          current.status !== "NOT_STARTED" ||
          current.grantId !== null ||
          current.version !== null
        ) {
          return { ok: false, reason: "stale" };
        }
        await call("consentOps:begin", {
          ...attempt,
          ...(await recentAuthArgs(authorize, "consentOps:begin", attempt)),
        });
      }
      break;
    }
    case "eligibility": {
      const [versions, receipt] = await Promise.all([
        call("consentOps:noticeVersions", {}),
        call("consentOps:getCurrent", {}),
      ]);
      if (!displayedNoticeKey(versions) || !receipt) return { ok: false, reason: "stale" };
      await call("childSlots:begin", {
        familyId,
        jurisdiction: args.jurisdiction,
        ageBand: args.ageBand,
      });
      break;
    }
    case "activate": {
      const activationKey = {
        familyId,
        grantId: args.grantId,
        expectedVersion: args.expectedVersion,
        requestId,
      };
      // A retry after an ambiguous failure must prove the earlier request did not already
      // commit before any stale slot or grant projection is trusted or the child's display
      // name is transmitted again. The receipt is keyed to this request ID.
      if (recover && (await call("profiles:activationStatus", activationKey))) break;
      const { currentSlot, current } = await readActivationGrant(call, familyId, now);
      if (current?.grantId !== args.grantId || current.expectedVersion !== args.expectedVersion) {
        if (!currentSlot && (await call("profiles:activationStatus", activationKey))) break;
        return { ok: false, reason: "stale" };
      }
      const displayName = z.string().trim().min(1).max(40).safeParse(args.displayName);
      if (!displayName.success) return { ok: false, reason: "invalid" };
      const activation = { ...activationKey, displayName: displayName.data };
      try {
        await call("profiles:activateFirst", {
          ...activation,
          ...(await recentAuthArgs(authorize, "profiles:activateFirst", activation)),
        });
      } catch (error) {
        if (error instanceof SetupFailure && error.reason !== "unavailable") throw error;
        if (!(await call("profiles:activationStatus", activationKey))) throw error;
      }
      break;
    }
    case "withdraw": {
      const withdrawal = {
        familyId,
        grantId: args.grantId,
        expectedVersion: args.expectedVersion,
        requestId,
        ...(args.profileId ? { profileId: args.profileId } : {}),
      };
      await call("consentOps:withdraw", {
        ...withdrawal,
        ...(await recentAuthArgs(authorize, "consentOps:withdraw", withdrawal)),
      });
      break;
    }
  }
  return { ok: true };
}
