import { z } from "zod";

const opaqueId = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_:-]+$/);
const version = z.number().int().positive().safe();
const revision = z.number().int().nonnegative().safe();
const timestamp = z.number().int().nonnegative().safe();

export const opaqueIdSchema = opaqueId;
export const expectedVersionSchema = version;

/** Canonical call statuses. The inbox must not invent a client-only status. */
export const callStatuses = [
  "CREATED",
  "NOTIFYING",
  "RINGING",
  "ACCEPTED",
  "JOINING",
  "ADULT_LOBBY",
  "ADULT_VERIFIED",
  "HANDOFF_CONFIRMED",
  "ACTIVE",
  "RECONNECTING",
  "ENDING",
  "ENDED",
  "DECLINED",
  "MISSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
] as const;

export type CallStatus = (typeof callStatuses)[number];
export const callStatusSchema = z.enum(callStatuses);

export const adultSafetyAlertSchema = z
  .object({ callId: opaqueId, childSafetyRequested: z.literal(true) })
  .strict();
export type AdultSafetyAlert = z.infer<typeof adultSafetyAlertSchema>;

export const callViewSchema = z.object({
  callId: opaqueId,
  status: callStatusSchema,
  version,
  authorityRevision: revision,
  expiresAt: timestamp,
  role: z.enum(["caller", "recipient"]),
  canAcknowledge: z.boolean(),
  canAccept: z.boolean(),
  canDecline: z.boolean(),
  canCancel: z.boolean(),
  childSafetyRequested: z.literal(true).optional(),
});
export type CallView = z.infer<typeof callViewSchema>;

export const recipientSchema = z.object({
  adultId: opaqueId,
  label: z.string().trim().min(1).max(120),
});
export type CallRecipient = z.infer<typeof recipientSchema>;

export const callSummarySchema = z.object({
  callId: opaqueId,
  chapterId: opaqueId,
  expiresAt: timestamp,
  status: callStatusSchema,
  version,
  authorityRevision: revision,
});
export type CallSummary = z.infer<typeof callSummarySchema>;

export const deviceSummarySchema = z.object({
  deviceId: opaqueId,
  platform: z.enum(["web", "ios", "android"]),
  status: z.enum(["active", "revoked"]),
  version,
  hasPushReference: z.boolean(),
  createdAt: timestamp,
  lastSeenAt: timestamp,
  revokedAt: timestamp.nullable(),
});
export type CallDevice = z.infer<typeof deviceSummarySchema>;

export const adultSchema = z.object({ _id: opaqueId }).nullable();
export const familySchema = z.object({ _id: opaqueId, createdAt: timestamp });
export const profileSchema = z.object({
  _id: opaqueId,
  familyId: opaqueId,
  displayName: z.string().trim().min(1).max(120),
});

export const requestIdSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
export const callCommandSchema = z.enum(["accept", "decline", "cancel"]);
export type CallCommand = z.infer<typeof callCommandSchema>;

export type CallFailure =
  | "account_changed"
  | "denied"
  | "session"
  | "device"
  | "unavailable"
  | "offline"
  | "invalid"
  | "stale"
  | "expired"
  | "authority"
  | "conflict"
  | "recipient"
  | "transition"
  | "not_ready"
  | "claimed"
  | "recent_auth"
  | "rate_limited"
  | "closed"
  | "media";

export type ActionResult<T> = { ok: true; value: T } | { ok: false; reason: CallFailure };

export class CallServerFailure extends Error {
  constructor(readonly reason: CallFailure) {
    super(reason);
  }
}

export function sameSession(expected: string, actual: string | null | undefined) {
  return Boolean(actual && expected === actual);
}

const errorReasons: Record<string, CallFailure> = {
  authentication_required: "session",
  adult_not_registered: "denied",
  adult_identity_inactive: "denied",
  adult_identity_deleted: "denied",
  child_mode_locked: "denied",
  child_mode_session_unavailable: "denied",
  family_missing: "denied",
  membership_missing: "denied",
  call_access_denied: "denied",
  call_consent_unavailable: "denied",
  call_entitlement_unavailable: "denied",
  call_recipient_invalid: "recipient",
  call_recipient_device_unavailable: "recipient",
  call_device_unavailable: "device",
  device_unavailable: "device",
  device_revoked: "device",
  device_session_required: "device",
  device_environment_mismatch: "device",
  device_binding_conflict: "device",
  device_version_conflict: "stale",
  call_version_conflict: "stale",
  call_version_invalid: "invalid",
  call_unavailable: "unavailable",
  call_claimed: "claimed",
  call_expired: "expired",
  call_authority_changed: "authority",
  call_conflict: "conflict",
  call_transition_invalid: "transition",
  call_request_invalid: "invalid",
  call_request_conflict: "invalid",
  call_delivery_unproven: "not_ready",
  call_intent_unavailable: "not_ready",
  calls_unavailable: "unavailable",
  call_lobby_closed: "closed",
  call_lobby_conflict: "conflict",
  call_lobby_evidence_invalid: "invalid",
  call_lobby_incomplete: "closed",
  call_lobby_verifier_invalid: "denied",
  call_lobby_confirmation_required: "invalid",
  media_authorization_denied: "denied",
  media_authorization_conflict: "stale",
  media_authorization_unavailable: "unavailable",
  recording_access_denied: "denied",
  recording_acceptance_closed: "closed",
  recording_acceptance_required: "not_ready",
  recording_acceptance_conflict: "conflict",
  recording_already_accepted: "closed",
  recording_already_refused: "closed",
  recording_authority_changed: "authority",
  recording_caller_unverified: "not_ready",
  recording_chapter_unavailable: "closed",
  recording_closed: "closed",
  recording_command_conflict: "conflict",
  recording_consent_unavailable: "authority",
  recording_deletion_pending: "authority",
  recording_device_unavailable: "device",
  recording_handoff_actor_invalid: "denied",
  recording_handoff_committed: "closed",
  recording_handoff_invalid: "transition",
  recording_notice_stale: "stale",
  recording_request_conflict: "conflict",
  recording_request_invalid: "invalid",
  recording_unavailable: "unavailable",
  recording_version_conflict: "stale",
  recording_version_invalid: "invalid",
  recent_authentication_required: "recent_auth",
  rate_limited: "rate_limited",
};

export function failureFromCode(code: string): CallFailure {
  return errorReasons[code] ?? "unavailable";
}

export function failureReason(error: unknown): CallFailure {
  return error instanceof CallServerFailure ? error.reason : "unavailable";
}

export function failure(error: unknown): { ok: false; reason: CallFailure } {
  return { ok: false, reason: failureReason(error) };
}

export function unwrap<T>(result: ActionResult<T>): T {
  if (!result.ok) throw new CallServerFailure(result.reason);
  return result.value;
}

const awaitingStatuses = new Set<CallStatus>(["CREATED", "NOTIFYING", "RINGING"]);
const terminalStatuses = new Set<CallStatus>([
  "ENDED",
  "DECLINED",
  "MISSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
]);

export type CallPhase =
  | "pending"
  | "notifying"
  | "receiving"
  | "ringing_outgoing"
  | "incoming"
  | "ringing_elsewhere"
  | "accepted"
  | "accepted_local"
  | "answered_elsewhere"
  | "active"
  | "chapter_active"
  | "reconnecting"
  | "chapter"
  | "ending"
  | "ended"
  | "declined"
  | "missed"
  | "cancelled"
  | "expired"
  | "failed";

export type CallPresentation = {
  phase: CallPhase;
  expired: boolean;
  terminal: boolean;
  canAcknowledge: boolean;
  canAccept: boolean;
  canDecline: boolean;
  canCancel: boolean;
};

/**
 * The server owns every transition. This projection only decides what the adult can see and
 * which actions are safe to offer; an awaiting call at or past its deadline is already unusable
 * even before the expiry job persists the terminal state.
 */
export function classifyCall(
  view: CallView,
  options: { now: number; locallyAccepted?: boolean; observedRinging?: boolean },
): CallPresentation {
  const expired =
    view.status === "EXPIRED" ||
    (awaitingStatuses.has(view.status) && view.expiresAt <= options.now);
  if (expired) {
    return {
      phase: "expired",
      expired: true,
      terminal: true,
      canAcknowledge: false,
      canAccept: false,
      canDecline: false,
      canCancel: false,
    };
  }

  const terminal = terminalStatuses.has(view.status);
  const actions = {
    canAcknowledge: view.canAcknowledge,
    canAccept: view.canAccept,
    canDecline: view.canDecline,
    canCancel: view.canCancel,
  };
  const stopped = {
    canAcknowledge: false,
    canAccept: false,
    canDecline: false,
    canCancel: false,
  };

  switch (view.status) {
    case "CREATED":
    case "NOTIFYING":
      if (view.role === "recipient") {
        // A foreground receipt can advance CREATED/NOTIFYING to RINGING, so this is already the
        // recipient's incoming card even before accept/decline become available.
        return {
          phase: "receiving",
          expired: false,
          terminal: false,
          ...actions,
          canAccept: false,
          canDecline: false,
          canCancel: false,
        };
      }
      return {
        phase: view.status === "CREATED" ? "pending" : "notifying",
        expired: false,
        terminal: false,
        ...actions,
      };
    case "RINGING":
      return {
        phase:
          view.role === "caller"
            ? "ringing_outgoing"
            : view.canAccept || view.canDecline
              ? "incoming"
              : view.canAcknowledge
                ? "receiving"
                : "ringing_elsewhere",
        expired: false,
        terminal: false,
        ...actions,
      };
    case "ACCEPTED":
      return {
        phase: options.locallyAccepted
          ? "accepted_local"
          : options.observedRinging
            ? "answered_elsewhere"
            : "accepted",
        expired: false,
        terminal: false,
        ...actions,
      };
    case "JOINING":
    case "ADULT_LOBBY":
    case "ADULT_VERIFIED":
      return { phase: "active", expired: false, terminal: false, ...actions };
    case "ACTIVE":
      // The adult lobby is over and the chapter recording is authoritative; this is no longer an
      // unrecorded lobby and must not be labelled as one.
      return { phase: "chapter_active", expired: false, terminal: false, ...actions };
    case "RECONNECTING":
      // The chapter is still the server's active call, but this browser must not present it as a
      // live connection until an explicit rejoin restores the exact room and authority.
      return { phase: "reconnecting", expired: false, terminal: false, ...actions };
    case "HANDOFF_CONFIRMED":
      return { phase: "chapter", expired: false, terminal: false, ...actions };
    case "ENDING":
      return { phase: "ending", expired: false, terminal: false, ...stopped };
    case "ENDED":
      return { phase: "ended", expired: false, terminal: true, ...stopped };
    case "DECLINED":
      return { phase: "declined", expired: false, terminal: true, ...stopped };
    case "MISSED":
      return { phase: "missed", expired: false, terminal: true, ...stopped };
    case "CANCELLED":
      return { phase: "cancelled", expired: false, terminal: true, ...stopped };
    case "EXPIRED":
      return { phase: "expired", expired: true, terminal: true, ...stopped };
    case "FAILED":
      return { phase: "failed", expired: false, terminal: true, ...stopped };
  }
}

/** A recipient card that may need a visible foreground receipt before it can be answered. */
export function isIncomingCall(view: CallView) {
  return view.role === "recipient" && awaitingStatuses.has(view.status);
}

const lobbySurfaceStatuses = new Set<CallStatus>([
  "ACCEPTED",
  "JOINING",
  "ADULT_LOBBY",
  "ADULT_VERIFIED",
]);
const chapterSurfaceStatuses = new Set<CallStatus>([
  "HANDOFF_CONFIRMED",
  "ACTIVE",
  "RECONNECTING",
  "ENDING",
]);

/**
 * The chapter surface must stay mounted once the same room connection is established. A recording
 * start advances the call to ACTIVE; treating that as "not a call surface" would unmount the
 * recording controller and stop media at the exact transition it exists to maintain.
 */
export function isChapterSurfaceOpen(call: CallView) {
  return chapterSurfaceStatuses.has(call.status);
}

/** Statuses that still render the lobby controller so its chapter handoff branch can run. */
export function isLobbySurfaceOpen(call: CallView) {
  return lobbySurfaceStatuses.has(call.status) || isChapterSurfaceOpen(call);
}

/**
 * The receipt hint follows the call, not a single snapshot version. After the server advances
 * RINGING to ACCEPTED, `canAcknowledge` is correctly false, but the browser must still show that
 * this foreground card confirmed receipt.
 */
export function receiptHint(
  call: CallView,
  receivedCalls: Record<string, true>,
): "received" | "prompt" | null {
  if (
    call.role !== "recipient" ||
    terminalStatuses.has(call.status) ||
    (!awaitingStatuses.has(call.status) && call.status !== "ACCEPTED")
  ) {
    return null;
  }
  if (receivedCalls[call.callId]) return "received";
  return call.canAcknowledge ? "prompt" : null;
}

const presentationRank: Record<CallPhase, number> = {
  receiving: 0,
  incoming: 0,
  accepted_local: 1,
  ringing_outgoing: 1,
  notifying: 1,
  pending: 1,
  ringing_elsewhere: 1,
  accepted: 2,
  answered_elsewhere: 2,
  active: 2,
  chapter_active: 2,
  reconnecting: 2,
  chapter: 2,
  ending: 2,
  expired: 3,
  missed: 3,
  declined: 3,
  cancelled: 3,
  failed: 3,
  ended: 3,
};

export function sortCalls(calls: CallView[], now: number): CallView[] {
  return [...calls].sort((left, right) => {
    const leftPhase = classifyCall(left, { now });
    const rightPhase = classifyCall(right, { now });
    const rank = presentationRank[leftPhase.phase] - presentationRank[rightPhase.phase];
    if (rank !== 0) return rank;
    if (left.expiresAt !== right.expiresAt) return left.expiresAt - right.expiresAt;
    return left.callId.localeCompare(right.callId);
  });
}

/**
 * Invalidates responses from an earlier foreground/session generation. Reads are additionally
 * sequenced so a slow list response can never overwrite a newer one.
 */
export class CallSessionGate {
  #foreground = true;
  #closed = false;
  #lifecycle = 0;
  #read = 0;

  get foreground() {
    return this.#foreground;
  }

  get closed() {
    return this.#closed;
  }

  beginRead(): number | null {
    if (!this.#foreground || this.#closed) return null;
    return ++this.#read;
  }

  acceptRead(token: number): boolean {
    return !this.#closed && this.#foreground && token === this.#read;
  }

  beginCommand(): number | null {
    if (!this.#foreground || this.#closed) return null;
    return this.#lifecycle;
  }

  acceptCommand(token: number): boolean {
    return !this.#closed && this.#foreground && token === this.#lifecycle;
  }

  setForeground(visible: boolean): boolean {
    if (visible === this.#foreground) return false;
    this.#foreground = visible;
    this.#lifecycle += 1;
    this.#read += 1;
    return true;
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#lifecycle += 1;
    this.#read += 1;
  }
}

export type CallWorkspace = {
  adultId: string;
  families: { familyId: string; createdAt: number }[];
  profiles: { profileId: string; familyId: string; displayName: string }[];
};

export type CallTransport = {
  workspace(): Promise<CallWorkspace>;
  registerDevice(): Promise<CallDevice>;
  inbox(): Promise<CallView[]>;
  detail(callId: string): Promise<CallView | null>;
  recipients(familyId: string, profileId: string): Promise<CallRecipient[]>;
  acknowledge(input: {
    callId: string;
    expectedVersion: number;
    requestId: string;
  }): Promise<CallView | null>;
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
};

export type CallInboxState = {
  workspace: CallWorkspace | null;
  loadingWorkspace: boolean;
  workspaceFailure: CallFailure | null;
  selectedFamilyId: string | null;
  selectedProfileId: string | null;
  device: CallDevice | null;
  registering: boolean;
  registrationFailure: CallFailure | null;
  inboxStatus: "idle" | "loading" | "ready" | "error";
  inbox: CallView[];
  inboxFailure: CallFailure | null;
  recipientsStatus: "idle" | "loading" | "ready" | "error";
  recipients: CallRecipient[];
  recipientsFailure: CallFailure | null;
  command: { kind: "start" | CallCommand; callId: string | null } | null;
  commandFailure: CallFailure | null;
  lastSuccess: "start" | CallCommand | null;
  acknowledgementFailure: CallFailure | null;
  acknowledged: Record<string, true>;
  /** Call-level receipt so a fresh server version cannot erase a visible foreground receipt. */
  receivedCalls: Record<string, true>;
  locallyAccepted: Record<string, true>;
  foreground: boolean;
  online: boolean;
  accountChanged: boolean;
};

export function acknowledgementKey(callId: string, expectedVersion: number) {
  return `ack|${callId}|${expectedVersion}`;
}

const definitiveFailures = new Set<CallFailure>([
  "denied",
  "session",
  "invalid",
  "stale",
  "expired",
  "authority",
  "conflict",
  "recipient",
  "transition",
  "claimed",
  "not_ready",
]);

function initialState(online: boolean): CallInboxState {
  return {
    workspace: null,
    loadingWorkspace: false,
    workspaceFailure: null,
    selectedFamilyId: null,
    selectedProfileId: null,
    device: null,
    registering: false,
    registrationFailure: null,
    inboxStatus: "idle",
    inbox: [],
    inboxFailure: null,
    recipientsStatus: "idle",
    recipients: [],
    recipientsFailure: null,
    command: null,
    commandFailure: null,
    lastSuccess: null,
    acknowledgementFailure: null,
    acknowledged: {},
    receivedCalls: {},
    locallyAccepted: {},
    foreground: true,
    online,
    accountChanged: false,
  };
}

/**
 * Foreground-only orchestration for the call inbox. Every server response is checked against the
 * current foreground/session generation before it can change rendered state. The controller has
 * no timers: the page schedules bounded polling and passes visibility changes in explicitly.
 */
export class CallInboxController {
  #state: CallInboxState;
  #listeners = new Set<() => void>();
  #gate = new CallSessionGate();
  #outgoingReads = new CallSessionGate();
  #transport: CallTransport;
  #uuid: () => string;
  #requestIds = new Map<string, string>();
  #inflight = new Map<string, Promise<void>>();
  #inflightAcks = new Map<string, Promise<void>>();
  #blockedAcknowledgements = new Set<string>();
  #disposed = false;

  constructor({
    transport,
    uuid = () => crypto.randomUUID(),
    online = true,
  }: {
    transport: CallTransport;
    uuid?: () => string;
    online?: boolean;
  }) {
    this.#transport = transport;
    this.#uuid = uuid;
    this.#state = initialState(online);
  }

  readonly getState = () => this.#state;

  readonly subscribe = (listener: () => void) => {
    if (this.#disposed) return () => undefined;
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #patch(partial: Partial<CallInboxState>) {
    if (this.#disposed) return;
    this.#state = { ...this.#state, ...partial };
    for (const listener of this.#listeners) listener();
  }

  #accountChanged() {
    this.#gate.close();
    this.#outgoingReads.close();
    this.#patch({
      accountChanged: true,
      command: null,
      registering: false,
      loadingWorkspace: false,
    });
  }

  #requestId(key: string) {
    const existing = this.#requestIds.get(key);
    if (existing) return existing;
    const created = this.#uuid();
    if (!requestIdSchema.safeParse(created).success) {
      throw new CallServerFailure("invalid");
    }
    this.#requestIds.set(key, created);
    return created;
  }

  async loadWorkspace() {
    if (this.#state.loadingWorkspace || this.#state.accountChanged) return;
    if (!this.#state.online) {
      this.#patch({ workspaceFailure: "offline", loadingWorkspace: false });
      return;
    }
    const token = this.#outgoingReads.beginRead();
    if (token === null) return;
    this.#patch({ loadingWorkspace: true, workspaceFailure: null });
    try {
      const workspace = await this.#transport.workspace();
      if (!this.#outgoingReads.acceptRead(token)) return;
      this.#patch({ workspace, loadingWorkspace: false, workspaceFailure: null });
      const selected = workspace.profiles.find(
        (profile) => profile.profileId === this.#state.selectedProfileId,
      );
      const first = selected ?? workspace.profiles[0];
      if (first) {
        await this.selectProfile(first.familyId, first.profileId);
      } else {
        this.#patch({
          selectedFamilyId: workspace.families[0]?.familyId ?? null,
          selectedProfileId: null,
          recipients: [],
          recipientsStatus: "idle",
        });
      }
    } catch (error) {
      if (!this.#outgoingReads.acceptRead(token)) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.#accountChanged();
        return;
      }
      this.#patch({ loadingWorkspace: false, workspaceFailure: reason });
    }
  }

  async selectProfile(familyId: string, profileId: string) {
    if (this.#state.loadingWorkspace) return;
    const profile = this.#state.workspace?.profiles.find(
      (candidate) => candidate.profileId === profileId && candidate.familyId === familyId,
    );
    if (!profile) {
      this.#patch({
        recipients: [],
        recipientsStatus: "error",
        recipientsFailure: "invalid",
      });
      return;
    }
    if (
      this.#state.selectedFamilyId === familyId &&
      this.#state.selectedProfileId === profileId &&
      this.#state.recipientsStatus === "ready"
    ) {
      return;
    }
    const token = this.#outgoingReads.beginRead();
    if (token === null) return;
    this.#patch({
      selectedFamilyId: familyId,
      selectedProfileId: profileId,
      recipients: [],
      recipientsStatus: "loading",
      recipientsFailure: null,
    });
    try {
      const recipients = await this.#transport.recipients(familyId, profileId);
      if (!this.#outgoingReads.acceptRead(token)) return;
      this.#patch({
        recipients: recipients.filter(
          (recipient) => recipient.adultId !== this.#state.workspace?.adultId,
        ),
        recipientsStatus: "ready",
      });
    } catch (error) {
      if (!this.#outgoingReads.acceptRead(token)) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.#accountChanged();
        return;
      }
      this.#patch({ recipientsStatus: "error", recipientsFailure: reason });
    }
  }

  async registerDevice() {
    if (this.#state.registering) return;
    if (!this.#state.online) {
      this.#patch({ registrationFailure: "offline" });
      return;
    }
    const token = this.#gate.beginCommand();
    if (token === null) return;
    this.#patch({ registering: true, registrationFailure: null });
    try {
      const device = await this.#transport.registerDevice();
      if (!this.#gate.acceptCommand(token)) return;
      if (device.status !== "active") {
        this.#patch({ registering: false, registrationFailure: "device" });
        return;
      }
      this.#patch({ device, registering: false });
      await this.refreshInbox();
    } catch (error) {
      if (!this.#gate.acceptCommand(token)) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.#accountChanged();
        return;
      }
      this.#patch({ registering: false, registrationFailure: reason });
    }
  }

  async refreshInbox() {
    if (!this.#state.device || !this.#state.online || this.#state.accountChanged) return;
    const token = this.#gate.beginRead();
    if (token === null) return;
    if (this.#state.inbox.length === 0 || this.#state.inboxStatus === "error") {
      this.#patch({ inboxStatus: "loading", inboxFailure: null });
    }
    try {
      const inbox = await this.#transport.inbox();
      if (!this.#gate.acceptRead(token)) return;
      this.#patch({
        inbox: sortCalls(inbox, Date.now()),
        inboxStatus: "ready",
        inboxFailure: null,
      });
    } catch (error) {
      if (!this.#gate.acceptRead(token)) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.#accountChanged();
        return;
      }
      this.#patch({ inboxStatus: "error", inboxFailure: reason });
    }
  }

  #mergeCall(call: CallView | null) {
    if (!call) return;
    const without = this.#state.inbox.filter((item) => item.callId !== call.callId);
    this.#patch({ inbox: sortCalls([call, ...without], Date.now()) });
  }

  async #refreshCall(callId: string) {
    const token = this.#gate.beginRead();
    if (token === null) return;
    try {
      const call = await this.#transport.detail(callId);
      if (!this.#gate.acceptRead(token)) return;
      if (call) {
        this.#mergeCall(call);
      } else {
        this.#patch({
          inbox: this.#state.inbox.filter((item) => item.callId !== callId),
        });
      }
    } catch (error) {
      if (!this.#gate.acceptRead(token)) return;
      if (failureReason(error) === "account_changed") this.#accountChanged();
    }
  }

  #settleCommand({
    key,
    token,
    callId,
    success,
    run,
  }: {
    key: string;
    token: number;
    callId: string | null;
    success: "start" | CallCommand;
    run: (requestId: string) => Promise<unknown>;
  }): Promise<void> {
    const settled = (async () => {
      try {
        const requestId = this.#requestId(key);
        await run(requestId);
        if (!this.#gate.acceptCommand(token)) {
          this.#patch({ command: null, registering: false });
          return;
        }
        this.#requestIds.delete(key);
        this.#patch({
          command: null,
          commandFailure: null,
          lastSuccess: success,
          ...(success === "accept" && callId
            ? { locallyAccepted: { ...this.#state.locallyAccepted, [callId]: true } }
            : {}),
        });
        // The list is authoritative for membership; the focused detail is read last so a slower
        // list projection cannot overwrite the state this command just settled.
        await this.refreshInbox();
        if (callId) await this.#refreshCall(callId);
      } catch (error) {
        if (!this.#gate.acceptCommand(token)) {
          this.#patch({ command: null, registering: false });
          return;
        }
        const reason = failureReason(error);
        if (reason === "account_changed") {
          this.#accountChanged();
          return;
        }
        if (definitiveFailures.has(reason)) this.#requestIds.delete(key);
        this.#patch({ command: null, commandFailure: reason });
        // A lost response may hide a committed command. Re-read before offering another write.
        await this.refreshInbox();
        if (callId) await this.#refreshCall(callId);
      } finally {
        this.#inflight.delete(key);
      }
    })();
    this.#inflight.set(key, settled);
    return settled;
  }

  startCall(recipientAdultId: string): Promise<void> {
    const { selectedFamilyId: familyId, selectedProfileId: profileId } = this.#state;
    const key = `start|${familyId}|${profileId}|${recipientAdultId}`;
    const existing = this.#inflight.get(key);
    if (existing) return existing;
    if (!this.#state.device) {
      this.#patch({ commandFailure: "device" });
      return Promise.resolve();
    }
    if (!familyId || !profileId) {
      this.#patch({ commandFailure: "invalid" });
      return Promise.resolve();
    }
    if (!this.#state.recipients.some((recipient) => recipient.adultId === recipientAdultId)) {
      this.#patch({ commandFailure: "recipient" });
      return Promise.resolve();
    }
    if (this.#state.command) return Promise.resolve();
    if (!this.#state.online) {
      this.#patch({ commandFailure: "offline" });
      return Promise.resolve();
    }
    const token = this.#gate.beginCommand();
    if (token === null) return Promise.resolve();
    this.#patch({
      command: { kind: "start", callId: null },
      commandFailure: null,
      lastSuccess: null,
    });
    return this.#settleCommand({
      key,
      token,
      callId: null,
      success: "start",
      run: (requestId) =>
        this.#transport.create({ familyId, profileId, recipientAdultId, requestId }),
    });
  }

  answer(callId: string, action: CallCommand, expectedVersion: number): Promise<void> {
    const key = `answer|${callId}|${action}`;
    const existing = this.#inflight.get(key);
    if (existing) return existing;
    if (this.#state.command) return Promise.resolve();
    if (!this.#state.device) {
      this.#patch({ commandFailure: "device" });
      return Promise.resolve();
    }
    if (!this.#state.online) {
      this.#patch({ commandFailure: "offline" });
      return Promise.resolve();
    }
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      this.#patch({ commandFailure: "invalid" });
      return Promise.resolve();
    }
    const token = this.#gate.beginCommand();
    if (token === null) return Promise.resolve();
    this.#patch({
      command: { kind: action, callId },
      commandFailure: null,
      lastSuccess: null,
    });
    return this.#settleCommand({
      key,
      token,
      callId,
      success: action,
      run: (requestId) => this.#transport.answer({ callId, expectedVersion, requestId, action }),
    });
  }

  acknowledge(callId: string, expectedVersion: number): Promise<void> {
    if (!this.#gate.foreground || this.#state.accountChanged || !this.#state.online) {
      return Promise.resolve();
    }
    if (!this.#state.device) {
      this.#patch({ acknowledgementFailure: "device" });
      return Promise.resolve();
    }
    if (this.#blockedAcknowledgements.has(callId)) return Promise.resolve();
    // A receipt belongs to the call, not one server snapshot. A later version must not create a
    // second receipt or erase the visible confirmation after the call advances.
    if (this.#state.receivedCalls[callId]) return Promise.resolve();
    const key = acknowledgementKey(callId, expectedVersion);
    if (this.#state.acknowledged[key]) return Promise.resolve();
    const existing = this.#inflightAcks.get(key);
    if (existing) return existing;
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) return Promise.resolve();
    const token = this.#gate.beginCommand();
    if (token === null) return Promise.resolve();

    const settled = (async () => {
      try {
        const fresh = await this.#transport.acknowledge({
          callId,
          expectedVersion,
          requestId: this.#requestId(key),
        });
        if (!this.#gate.acceptCommand(token)) return;
        this.#requestIds.delete(key);
        this.#patch({
          acknowledged: { ...this.#state.acknowledged, [key]: true },
          receivedCalls: { ...this.#state.receivedCalls, [callId]: true },
          acknowledgementFailure: null,
        });
        // The mutation response is already the fresh CallView. Fall back to detail only for a
        // transport that cannot supply it.
        if (fresh) this.#mergeCall(fresh);
        else await this.#refreshCall(callId);
      } catch (error) {
        if (!this.#gate.acceptCommand(token)) return;
        const reason = failureReason(error);
        if (reason === "account_changed") {
          this.#accountChanged();
          return;
        }
        // Keep the same request ID so a retry after a lost response cannot create a second receipt.
        this.#patch({ acknowledgementFailure: reason });
        if (
          reason === "denied" ||
          reason === "session" ||
          reason === "expired" ||
          reason === "claimed" ||
          reason === "transition" ||
          reason === "authority"
        ) {
          this.#blockedAcknowledgements.add(callId);
        }
        if (definitiveFailures.has(reason) && reason !== "not_ready") {
          this.#requestIds.delete(key);
        }
      } finally {
        this.#inflightAcks.delete(key);
      }
    })();
    this.#inflightAcks.set(key, settled);
    return settled;
  }

  async #refreshOutgoing() {
    if (!this.#state.workspace) {
      await this.loadWorkspace();
      return;
    }
    const { selectedFamilyId, selectedProfileId, recipientsStatus } = this.#state;
    if (
      selectedFamilyId &&
      selectedProfileId &&
      recipientsStatus !== "ready" &&
      recipientsStatus !== "loading"
    ) {
      await this.selectProfile(selectedFamilyId, selectedProfileId);
    }
  }

  async #refreshVisibleState() {
    await Promise.all([this.refreshInbox(), this.#refreshOutgoing()]);
  }

  async setForeground(visible: boolean) {
    const changed = this.#gate.setForeground(visible);
    if (!changed) return;
    this.#outgoingReads.setForeground(visible);
    this.#patch({
      foreground: this.#gate.foreground,
      ...(visible
        ? {}
        : {
            command: null,
            registering: false,
            loadingWorkspace: false,
            ...(this.#state.recipientsStatus === "loading" ? { recipientsStatus: "idle" } : {}),
          }),
    });
    if (visible) await this.#refreshVisibleState();
  }

  async setOnline(online: boolean) {
    if (online === this.#state.online) return;
    this.#patch({ online });
    if (!online) return;
    await this.#refreshVisibleState();
  }

  accountChanged() {
    if (this.#state.accountChanged) return;
    this.#accountChanged();
  }

  clearFeedback() {
    this.#patch({
      commandFailure: null,
      lastSuccess: null,
      acknowledgementFailure: null,
      registrationFailure: null,
    });
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#gate.close();
    this.#outgoingReads.close();
    this.#listeners.clear();
  }
}
