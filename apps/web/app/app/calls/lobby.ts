import { z } from "zod";
import {
  CallServerFailure,
  callStatusSchema,
  failureReason,
  opaqueIdSchema,
  requestIdSchema,
} from "./model";
import type { CallFailure, CallStatus } from "./model";

/**
 * Client contract for the explicitly unrecorded adult lobby.
 *
 * The browser never derives authority for media, recording or handoff. It renders the server's
 * view, forwards only the commands the server currently permits, and stops local media the moment
 * the call, authority revision or account no longer matches the lobby it joined.
 */

const version = z.number().int().positive().safe();
const revision = z.number().int().nonnegative().safe();
const timestamp = z.number().int().nonnegative().safe();

export const acceptanceStatusSchema = z.enum(["PENDING", "ACCEPTED", "REFUSED"]);
export type AcceptanceStatus = z.infer<typeof acceptanceStatusSchema>;

export const adultLobbyViewSchema = z.object({
  callId: opaqueIdSchema,
  status: callStatusSchema,
  version,
  authorityRevision: revision,
  role: z.enum(["remote", "nearby"]),
  noticeVersion: z.string().trim().min(1).max(128).nullable(),
  remotePresent: z.boolean(),
  nearbyPresent: z.boolean(),
  remoteAccepted: z.boolean(),
  nearbyAccepted: z.boolean(),
  canJoin: z.boolean(),
  canVerify: z.boolean(),
  canAccept: z.boolean(),
  canRefuse: z.boolean(),
  canHandoff: z.boolean(),
  canLeave: z.boolean(),
});
export type AdultLobbyView = z.infer<typeof adultLobbyViewSchema>;

export const lobbyCommandResultSchema = z.object({
  callId: opaqueIdSchema,
  status: callStatusSchema,
  version,
  authorityRevision: revision,
});
export type LobbyCommandResult = z.infer<typeof lobbyCommandResultSchema>;

export const recordingDecisionResultSchema = z.object({
  callId: opaqueIdSchema,
  chapterId: opaqueIdSchema,
  recording: z.enum(["ACCEPTED", "REFUSED", "HANDOFF_CONFIRMED"]),
  version,
  authorityRevision: revision,
  noticeVersion: z.string().trim().min(1).max(128),
  acceptances: z.object({
    remote: acceptanceStatusSchema,
    nearby: acceptanceStatusSchema,
  }),
});
export type RecordingDecisionResult = z.infer<typeof recordingDecisionResultSchema>;

const lobbyServerUrl = z
  .string()
  .url()
  .max(2_048)
  .refine((value) => {
    try {
      const url = new URL(value);
      const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
      return (
        !url.username &&
        !url.password &&
        !url.hash &&
        (url.protocol === "wss:" || (url.protocol === "ws:" && loopback))
      );
    } catch {
      return false;
    }
  });

export const lobbyTokenSchema = z.object({
  token: z.string().min(1).max(8_192),
  serverUrl: lobbyServerUrl,
  expiresAt: timestamp,
});
export type LobbyToken = z.infer<typeof lobbyTokenSchema>;

export type LobbyCommandInput = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  requestId: string;
};
export type LobbyRecordingInput = LobbyCommandInput & { noticeVersion: string };

const tokenErrorReasons: Record<string, CallFailure> = {
  unauthorized: "session",
  origin_rejected: "denied",
  invalid_request: "invalid",
  invalid_json: "invalid",
  unsupported_media_type: "invalid",
  payload_too_large: "invalid",
  media_authorization_denied: "denied",
  media_authorization_conflict: "stale",
  media_authorization_unavailable: "unavailable",
  rate_limited: "rate_limited",
  not_found: "unavailable",
};

/**
 * Requests a scoped lobby token from the same-origin BFF. The response contains only the token,
 * server URL and expiry; the browser never supplies a session, role, identity or room.
 */
export async function requestLobbyToken(
  input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<LobbyToken> {
  return requestCallMediaToken(input, fetchImpl);
}

export async function requestCallMediaToken(
  input: Pick<LobbyCommandInput, "callId" | "expectedCallVersion" | "expectedAuthorityRevision"> & {
    purpose?: "chapter";
  },
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<LobbyToken> {
  let response: Response;
  try {
    response = await fetchImpl("/api/livekit/token", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
  } catch {
    throw new CallServerFailure("unavailable");
  }
  if (!response.ok) {
    let code = "";
    try {
      const body: unknown = await response.json();
      if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
        code = body.error;
      }
    } catch {
      // A malformed error body is still a redacted failure.
    }
    const fallback: CallFailure =
      response.status === 401
        ? "session"
        : response.status === 403
          ? "denied"
          : response.status === 409
            ? "stale"
            : response.status === 429
              ? "rate_limited"
              : "unavailable";
    throw new CallServerFailure(tokenErrorReasons[code] ?? fallback);
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new CallServerFailure("unavailable");
  }
  const schema = input.purpose === "chapter" ? lobbyTokenSchema.strict() : lobbyTokenSchema;
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new CallServerFailure("unavailable");
  return parsed.data;
}

export type LobbyTransport = {
  view(callId: string): Promise<AdultLobbyView | null>;
  leave(input: LobbyCommandInput): Promise<LobbyCommandResult>;
  verify(input: LobbyCommandInput): Promise<LobbyCommandResult>;
  accept(input: LobbyRecordingInput): Promise<RecordingDecisionResult>;
  refuse(input: LobbyRecordingInput): Promise<RecordingDecisionResult>;
  handoff(input: LobbyCommandInput): Promise<RecordingDecisionResult>;
  token(input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
  }): Promise<LobbyToken>;
};

export type LobbyTrack = {
  sid: string;
  kind: "audio" | "video";
  attach(element: HTMLMediaElement): void;
  detach(element: HTMLMediaElement): void;
};

export type LobbyMediaSnapshot = {
  connection: "idle" | "requesting" | "connecting" | "connected" | "reconnecting" | "disconnected";
  localVideo: LobbyTrack | null;
  remoteVideo: LobbyTrack | null;
  remoteAudio: LobbyTrack | null;
  microphoneEnabled: boolean;
  cameraEnabled: boolean;
};

export function initialMediaSnapshot(): LobbyMediaSnapshot {
  return {
    connection: "idle",
    localVideo: null,
    remoteVideo: null,
    remoteAudio: null,
    microphoneEnabled: false,
    cameraEnabled: false,
  };
}

export type LobbyMediaConnection = {
  setMicrophoneEnabled(enabled: boolean): Promise<void>;
  setCameraEnabled(enabled: boolean): Promise<void>;
  /** Freeze local publication and confirm silence without leaving lobby signaling. */
  pauseForHandoff?(): Promise<void>;
  disconnect(): Promise<void>;
};

export type LobbyMediaAdapter = {
  connect(input: {
    token: string;
    serverUrl: string;
    signal: AbortSignal;
    onChange(snapshot: LobbyMediaSnapshot): void;
  }): Promise<LobbyMediaConnection>;
};

export type LobbyCommandKind = "verify" | "accept" | "refuse" | "handoff" | "leave";

export type LobbyState = {
  phase: "idle" | "loading" | "ready" | "empty" | "error";
  view: AdultLobbyView | null;
  failure: CallFailure | null;
  refreshing: boolean;
  joining: boolean;
  mediaFailure: CallFailure | null;
  media: LobbyMediaSnapshot;
  command: { kind: LobbyCommandKind } | null;
  commandFailure: CallFailure | null;
  lastSuccess: LobbyCommandKind | null;
  /** A local exit has already stopped media; it cannot be undone by a stale server view. */
  leftLocally: boolean;
  foreground: boolean;
  online: boolean;
  accountChanged: boolean;
};

const terminalStatuses = new Set<CallStatus>([
  "ENDING",
  "ENDED",
  "DECLINED",
  "MISSED",
  "CANCELLED",
  "EXPIRED",
  "FAILED",
]);

const pastLobbyStatuses = new Set<CallStatus>(["ACTIVE", "RECONNECTING"]);
/**
 * A media connection belongs to one call and authority revision. Any later view that leaves the
 * lobby, turns terminal, loses its authority revision, or belongs to another call ends it.
 */
export function lobbyMediaShouldStop(
  view: AdultLobbyView,
  joined: { callId: string; authorityRevision: number },
) {
  return (
    view.callId !== joined.callId ||
    view.authorityRevision !== joined.authorityRevision ||
    view.status === "HANDOFF_CONFIRMED" ||
    terminalStatuses.has(view.status) ||
    pastLobbyStatuses.has(view.status)
  );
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
  "closed",
  "media",
]);

function mediaFailure(error: unknown): CallFailure {
  if (error instanceof CallServerFailure) return error.reason;
  if (error instanceof Error) {
    switch (error.name) {
      case "NotAllowedError":
      case "PermissionDeniedError":
      case "NotFoundError":
      case "NotReadableError":
      case "OverconstrainedError":
        return "media";
    }
  }
  return "unavailable";
}

function initialState(online: boolean): LobbyState {
  return {
    phase: "idle",
    view: null,
    failure: null,
    refreshing: false,
    joining: false,
    mediaFailure: null,
    media: initialMediaSnapshot(),
    command: null,
    commandFailure: null,
    lastSuccess: null,
    leftLocally: false,
    foreground: true,
    online,
    accountChanged: false,
  };
}

type PendingCommand = {
  requestId: string;
  input: {
    callId: string;
    expectedCallVersion: number;
    expectedAuthorityRevision: number;
    noticeVersion?: string;
  };
};

/**
 * Foreground lobby orchestration. Reads are sequenced so an older server view cannot overwrite a
 * newer one. Each media attempt can be cancelled before token issuance, during SDK setup, and
 * after connection.
 */
export class LobbyController {
  #state: LobbyState;
  #listeners = new Set<() => void>();
  #transport: LobbyTransport;
  #media: LobbyMediaAdapter;
  #uuid: () => string;
  #callId: string;
  #read = 0;
  #mediaAttempt: { callId: string; authorityRevision: number; abort: AbortController } | null =
    null;
  #connection: LobbyMediaConnection | null = null;
  #lastDisconnect: Promise<void> | undefined;
  #joining: Promise<void> | undefined;
  #handoffClosed = false;
  #pending = new Map<string, PendingCommand>();
  #disposed = false;
  #refreshing = false;

  constructor({
    callId,
    transport,
    media,
    uuid = () => crypto.randomUUID(),
    online = true,
  }: {
    callId: string;
    transport: LobbyTransport;
    media: LobbyMediaAdapter;
    uuid?: () => string;
    online?: boolean;
  }) {
    this.#callId = callId;
    this.#transport = transport;
    this.#media = media;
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

  #patch(partial: Partial<LobbyState>) {
    if (this.#disposed) return;
    this.#state = { ...this.#state, ...partial };
    for (const listener of this.#listeners) listener();
  }

  #requestId(key: string, input: PendingCommand["input"]) {
    const existing = this.#pending.get(key);
    if (existing) return existing;
    const requestId = this.#uuid();
    if (!requestIdSchema.safeParse(requestId).success) {
      throw new CallServerFailure("invalid");
    }
    const created = { requestId, input: { ...input } };
    this.#pending.set(key, created);
    return created;
  }

  #stopMedia() {
    const attempt = this.#mediaAttempt;
    const connection = this.#connection;
    this.#mediaAttempt = null;
    this.#connection = null;
    attempt?.abort.abort();
    if (connection) {
      try {
        this.#lastDisconnect = connection.disconnect().catch(() => undefined);
      } catch {
        // A transport failure must not keep the lobby marked active.
      }
    }
    if (this.#disposed) {
      this.#state = { ...this.#state, media: initialMediaSnapshot(), joining: false };
    } else {
      this.#patch({ media: initialMediaSnapshot(), joining: false });
    }
  }

  #stopObsoleteMedia(view: AdultLobbyView) {
    if (!this.#mediaAttempt || !lobbyMediaShouldStop(view, this.#mediaAttempt)) return false;
    this.#stopMedia();
    return true;
  }

  async refresh() {
    if (this.#disposed || this.#state.accountChanged) return;
    if (this.#refreshing) return;
    this.#refreshing = true;
    const token = ++this.#read;
    const first = this.#state.phase !== "ready" || this.#state.view === null;
    this.#patch({
      refreshing: true,
      phase: first ? "loading" : this.#state.phase,
      failure: first ? null : this.#state.failure,
    });
    try {
      const view = await this.#transport.view(this.#callId);
      if (this.#disposed || token !== this.#read) return;
      if (!view) {
        this.#stopMedia();
        this.#pending.clear();
        if (
          this.#state.view?.status === "HANDOFF_CONFIRMED" ||
          this.#state.lastSuccess === "refuse"
        ) {
          // The server stops projecting a lobby once handoff or recording refusal closes it.
          // Keep the outcome the server command returned rather than replacing it with "no lobby".
          this.#patch({ phase: "ready", failure: null, refreshing: false, command: null });
          return;
        }
        this.#patch({
          phase: "empty",
          view: null,
          failure: null,
          refreshing: false,
          command: null,
        });
        return;
      }
      if (view.callId !== this.#callId) {
        this.#stopMedia();
        this.#patch({
          phase: "error",
          failure: "unavailable",
          refreshing: false,
        });
        return;
      }
      const stopped = this.#stopObsoleteMedia(view);
      if (stopped) this.#pending.clear();
      this.#patch({
        phase: "ready",
        view,
        failure: null,
        refreshing: false,
        ...(stopped && view.status === "HANDOFF_CONFIRMED"
          ? { command: null, commandFailure: null }
          : {}),
      });
    } catch (error) {
      if (this.#disposed || token !== this.#read) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.accountChanged();
        return;
      }
      if (
        reason === "authority" ||
        reason === "session" ||
        reason === "closed" ||
        reason === "denied"
      ) {
        this.#stopMedia();
      }
      this.#patch({
        refreshing: false,
        failure: reason,
        phase: first ? "error" : this.#state.phase,
      });
    } finally {
      this.#refreshing = false;
    }
  }

  #canJoinNow(view: AdultLobbyView, allowReconnect: boolean) {
    if (this.#handoffClosed || this.#state.command?.kind === "handoff") return false;
    if (this.#state.leftLocally || this.#state.accountChanged || this.#disposed) return false;
    if (this.#state.joining || !["idle", "disconnected"].includes(this.#state.media.connection)) {
      return false;
    }
    if (!this.#state.online) return false;
    if (
      lobbyMediaShouldStop(view, {
        callId: this.#callId,
        authorityRevision: view.authorityRevision,
      })
    ) {
      return false;
    }
    return allowReconnect || view.canJoin;
  }

  #canReconnect(view: AdultLobbyView) {
    return (
      this.#connection !== null && this.#mediaAttempt?.authorityRevision === view.authorityRevision
    );
  }

  join(options: { permission: boolean; allowReconnect?: boolean }) {
    if (this.#state.joining) return Promise.resolve();
    const joining = this.#join(options);
    this.#joining = joining;
    return joining;
  }

  async closeForHandoff() {
    this.#handoffClosed = true;
    this.#stopMedia();
    await this.#joining;
    await this.#lastDisconnect;
  }

  async #join({
    permission,
    allowReconnect = false,
  }: {
    permission: boolean;
    allowReconnect?: boolean;
  }) {
    const view = this.#state.view;
    if (!view || !this.#canJoinNow(view, allowReconnect || this.#canReconnect(view))) {
      return;
    }
    if (!permission) {
      this.#patch({ mediaFailure: "media" });
      return;
    }
    if (this.#mediaAttempt) this.#stopMedia();
    const abort = new AbortController();
    this.#mediaAttempt = { callId: this.#callId, authorityRevision: view.authorityRevision, abort };
    const { signal } = abort;
    this.#patch({
      joining: true,
      mediaFailure: null,
      commandFailure: null,
      lastSuccess: null,
      media: { ...initialMediaSnapshot(), connection: "requesting" },
    });
    if (signal.aborted) return;
    try {
      const token = await this.#transport.token({
        callId: this.#callId,
        expectedCallVersion: view.version,
        expectedAuthorityRevision: view.authorityRevision,
      });
      if (signal.aborted) return;
      this.#patch({ media: { ...initialMediaSnapshot(), connection: "connecting" } });
      if (signal.aborted) return;
      let connection: LobbyMediaConnection;
      try {
        connection = await this.#media.connect({
          token: token.token,
          serverUrl: token.serverUrl,
          signal,
          onChange: (media) => {
            if (signal.aborted) return;
            this.#patch({ media });
          },
        });
      } catch (error) {
        if (signal.aborted) return;
        this.#stopMedia();
        this.#patch({
          joining: false,
          mediaFailure: mediaFailure(error),
          media: { ...initialMediaSnapshot(), connection: "disconnected" },
        });
        return;
      }
      if (signal.aborted) {
        await connection.disconnect().catch(() => undefined);
        return;
      }
      this.#connection = connection;
      this.#patch({
        joining: false,
        mediaFailure: null,
        media: { ...this.#state.media, connection: "connected" },
      });
      await this.refresh();
    } catch (error) {
      if (signal.aborted) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.accountChanged();
        return;
      }
      this.#stopMedia();
      this.#patch({
        joining: false,
        mediaFailure: reason,
        media: initialMediaSnapshot(),
      });
    }
  }

  async retryMedia() {
    const view = this.#state.view;
    if (!view || this.#state.joining || this.#state.command?.kind === "handoff") return;
    const allowReconnect = this.#canReconnect(view);
    this.#stopMedia();
    await this.join({ permission: true, allowReconnect });
  }

  async setMicrophoneEnabled(enabled: boolean) {
    const connection = this.#connection;
    if (!connection || this.#state.command?.kind === "handoff") return;
    try {
      await connection.setMicrophoneEnabled(enabled);
      if (this.#connection !== connection || this.getState().command?.kind === "handoff") return;
      this.#patch({
        media: { ...this.#state.media, microphoneEnabled: enabled },
        mediaFailure: null,
      });
    } catch (error) {
      if (this.#connection === connection) this.#patch({ mediaFailure: mediaFailure(error) });
    }
  }

  async setCameraEnabled(enabled: boolean) {
    const connection = this.#connection;
    if (!connection || this.#state.command?.kind === "handoff") return;
    try {
      await connection.setCameraEnabled(enabled);
      if (this.#connection !== connection || this.getState().command?.kind === "handoff") return;
      this.#patch({
        media: { ...this.#state.media, cameraEnabled: enabled },
        mediaFailure: null,
      });
    } catch (error) {
      if (this.#connection === connection) this.#patch({ mediaFailure: mediaFailure(error) });
    }
  }

  #input(view: AdultLobbyView) {
    return {
      callId: this.#callId,
      expectedCallVersion: view.version,
      expectedAuthorityRevision: view.authorityRevision,
    };
  }

  async #command<T>(
    kind: LobbyCommandKind,
    key: string,
    input: PendingCommand["input"],
    run: (command: LobbyCommandInput & { noticeVersion?: string }) => Promise<T>,
  ): Promise<T | null> {
    if (
      this.#disposed ||
      this.#state.accountChanged ||
      (this.#state.leftLocally && kind !== "leave")
    ) {
      return null;
    }
    if (!this.#state.online) {
      this.#patch({ commandFailure: "offline" });
      return null;
    }
    if (this.#state.command) return null;
    const pending = this.#requestId(key, input);
    this.#patch({ command: { kind }, commandFailure: null, lastSuccess: null });
    try {
      const value = await run({ ...pending.input, requestId: pending.requestId });
      if (this.#disposed) return null;
      this.#pending.delete(key);
      this.#patch({ command: null, commandFailure: null, lastSuccess: kind });
      return value;
    } catch (error) {
      if (this.#disposed) return null;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.accountChanged();
        return null;
      }
      if (definitiveFailures.has(reason)) this.#pending.delete(key);
      this.#patch({ command: null, commandFailure: reason });
      if (reason === "authority" || reason === "session" || reason === "closed") {
        if (kind !== "leave") this.#stopMedia();
      }
      return null;
    }
  }

  async verifyLobby() {
    const view = this.#state.view;
    if (!view?.canVerify || view.role !== "nearby") return null;
    const result = await this.#command(
      "verify",
      `verify|${this.#callId}`,
      this.#input(view),
      (input) => this.#transport.verify(input),
    );
    if (!result) return null;
    this.#mergeResult(result);
    await this.refresh();
    return result;
  }

  async acceptRecording() {
    const view = this.#state.view;
    const noticeVersion = view?.noticeVersion;
    if (!view?.canAccept || !noticeVersion) return null;
    const input = { ...this.#input(view), noticeVersion };
    const result = await this.#command(
      "accept",
      `accept|${this.#callId}|${noticeVersion}`,
      input,
      (command) => this.#transport.accept({ ...command, noticeVersion }),
    );
    if (!result || result.recording !== "ACCEPTED") return result;
    this.#mergeRecordingResult(result);
    await this.refresh();
    return result;
  }

  async refuseRecording() {
    const view = this.#state.view;
    const noticeVersion = view?.noticeVersion;
    if (!view?.canRefuse || !noticeVersion) return null;
    const input = { ...this.#input(view), noticeVersion };
    const result = await this.#command(
      "refuse",
      `refuse|${this.#callId}|${noticeVersion}`,
      input,
      (command) => this.#transport.refuse({ ...command, noticeVersion }),
    );
    if (!result) return null;
    this.#stopMedia();
    this.#mergeRecordingResult(result);
    await this.refresh();
    return result;
  }

  assertHandoffReady(input: LobbyCommandInput) {
    const { view, command, online, media, leftLocally, accountChanged } = this.#state;
    if (
      this.#disposed ||
      this.#handoffClosed ||
      leftLocally ||
      accountChanged ||
      command?.kind !== "handoff" ||
      !view?.canHandoff ||
      view.status !== "ADULT_VERIFIED" ||
      view.callId !== input.callId ||
      view.version !== input.expectedCallVersion ||
      view.authorityRevision !== input.expectedAuthorityRevision
    ) {
      throw new CallServerFailure("stale");
    }
    if (!online) throw new CallServerFailure("offline");
    if (
      !this.#connection ||
      media.connection !== "connected" ||
      media.microphoneEnabled ||
      media.cameraEnabled
    ) {
      throw new CallServerFailure("media");
    }
  }

  async confirmHandoff() {
    const view = this.#state.view;
    if (!view?.canHandoff || view.status !== "ADULT_VERIFIED" || this.#state.joining) return null;
    const result = await this.#command(
      "handoff",
      `handoff|${this.#callId}`,
      this.#input(view),
      async (input) => {
        const connection = this.#connection;
        if (!connection || this.#state.media.connection !== "connected") {
          throw new CallServerFailure("media");
        }
        try {
          if (connection.pauseForHandoff) {
            await connection.pauseForHandoff();
          } else {
            await Promise.all([
              connection.setCameraEnabled(false),
              connection.setMicrophoneEnabled(false),
            ]);
          }
        } catch {
          if (this.#connection === connection) this.#stopMedia();
          throw new CallServerFailure("media");
        }
        this.#patch({
          media: {
            ...this.#state.media,
            localVideo: null,
            cameraEnabled: false,
            microphoneEnabled: false,
          },
        });
        this.assertHandoffReady(input);
        return this.#transport.handoff(input);
      },
    );
    if (!result || result.recording !== "HANDOFF_CONFIRMED") return result;
    this.#stopMedia();
    this.#mergeRecordingResult(result);
    await this.refresh();
    return result;
  }

  async leave() {
    const view = this.#state.view;
    if (!view || (this.#state.leftLocally && this.#state.commandFailure === null)) return null;
    const joinedRevision = view.authorityRevision;
    this.#stopMedia();
    this.#patch({ leftLocally: true });
    const result = await this.#command(
      "leave",
      `leave|${this.#callId}`,
      this.#input(view),
      (input) => this.#transport.leave(input),
    );
    if (result) {
      this.#mergeResult(result);
      this.#patch({
        view: this.#state.view
          ? {
              ...this.#state.view,
              canJoin: false,
              canLeave: false,
              canVerify: false,
              canHandoff: false,
            }
          : null,
      });
      await this.refresh();
    } else if (this.#state.view?.authorityRevision !== joinedRevision) {
      this.#stopMedia();
    }
    return result;
  }

  #mergeResult(result: LobbyCommandResult) {
    const view = this.#state.view;
    if (!view || view.callId !== result.callId) return;
    const updated = {
      ...view,
      status: result.status,
      version: result.version,
      authorityRevision: result.authorityRevision,
    };
    this.#stopObsoleteMedia(updated);
    this.#patch({ view: updated });
  }

  #mergeRecordingResult(result: RecordingDecisionResult) {
    const view = this.#state.view;
    if (!view || view.callId !== result.callId) return;
    const updated: AdultLobbyView = {
      ...view,
      status: result.recording === "HANDOFF_CONFIRMED" ? "HANDOFF_CONFIRMED" : view.status,
      version: result.version,
      authorityRevision: result.authorityRevision,
      noticeVersion: result.noticeVersion,
      remoteAccepted: result.acceptances.remote === "ACCEPTED",
      nearbyAccepted: result.acceptances.nearby === "ACCEPTED",
      ...(result.recording === "HANDOFF_CONFIRMED" || result.recording === "REFUSED"
        ? {
            canJoin: false,
            canLeave: false,
            canVerify: false,
            canAccept: false,
            canRefuse: false,
            canHandoff: false,
          }
        : {}),
    };
    this.#stopObsoleteMedia(updated);
    this.#patch({ view: updated });
  }

  setForeground(visible: boolean) {
    if (this.#disposed) return;
    this.#patch({ foreground: visible });
  }

  setOnline(online: boolean) {
    if (this.#disposed || this.#state.online === online) return;
    this.#patch({ online });
  }

  accountChanged() {
    if (this.#disposed || this.#state.accountChanged) return;
    this.#stopMedia();
    this.#pending.clear();
    this.#read += 1;
    this.#patch({
      accountChanged: true,
      command: null,
      commandFailure: null,
      joining: false,
      refreshing: false,
    });
  }

  clearFeedback() {
    this.#patch({ commandFailure: null, mediaFailure: null, lastSuccess: null });
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#read += 1;
    this.#stopMedia();
    this.#pending.clear();
    this.#listeners.clear();
  }
}
