import { z } from "zod";
import { chapterParticipantSidSchema } from "./chapter-boundary";
import { CallServerFailure, expectedVersionSchema, failureReason, opaqueIdSchema } from "./model";
import type { CallFailure, CallStatus } from "./model";
import { requestCallMediaToken } from "./lobby";
import type { LobbyToken, LobbyTrack } from "./lobby";

export const chapterViewSchema = z
  .object({
    callId: opaqueIdSchema,
    version: expectedVersionSchema,
    authorityRevision: expectedVersionSchema,
    role: z.enum(["remote", "child"]),
    stage: z.enum(["preparing", "ready", "failed"]),
    remotePresent: z.boolean(),
    childPresent: z.boolean(),
  })
  .strict();

export type ChapterView = z.infer<typeof chapterViewSchema>;

type ChapterTokenInput = {
  callId: string;
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
};

export function requestChapterToken(
  { callId, expectedCallVersion, expectedAuthorityRevision }: ChapterTokenInput,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
) {
  return requestCallMediaToken(
    { purpose: "chapter", callId, expectedCallVersion, expectedAuthorityRevision },
    fetchImpl,
    signal,
  );
}

/**
 * A joined chapter room remains join-only until the server grants chapter media. The connector
 * never captures, subscribes to or plays a track from this snapshot change alone: the recording
 * controller must first see an explicit server `canPublish` and the SDK's own permission update.
 */
export type ChapterMediaSnapshot = {
  connection: "connected" | "reconnecting" | "disconnected";
  localVideo: LobbyTrack | null;
  remoteVideo: LobbyTrack | null;
  remoteAudio: LobbyTrack | null;
  cameraEnabled: boolean;
  microphoneEnabled: boolean;
  /** SDK-reported publish permission, including explicit camera and microphone sources. */
  canPublish: boolean;
  canSubscribe: boolean;
  /** The chapter room is provisioned for exactly one remote side. More is never authorized. */
  remoteParticipants: number;
};

export function initialChapterMediaSnapshot(): ChapterMediaSnapshot {
  return {
    connection: "disconnected",
    localVideo: null,
    remoteVideo: null,
    remoteAudio: null,
    cameraEnabled: false,
    microphoneEnabled: false,
    canPublish: false,
    canSubscribe: false,
    remoteParticipants: 0,
  };
}

/**
 * The one LiveKit room used before, during and after the recording transition. The same
 * participant connection is preserved so the recording surface does not need a second join, and
 * closing this handle stops capture, subscription and playback immediately.
 */
export type ChapterRoom = {
  readonly participantSid: string;
  getMedia(): ChapterMediaSnapshot;
  subscribe(listener: () => void): () => void;
  /** Publishes camera and microphone and subscribes only to the exact authorized peer. */
  startMedia(): Promise<void>;
  stopMedia(): Promise<void>;
  disconnect(): Promise<void>;
};

export type ConnectChapterRoom = (
  grant: LobbyToken,
  signal: AbortSignal,
  onDisconnected: () => void,
) => Promise<ChapterRoom>;

type ChapterState = {
  access:
    | { kind: "loading" | "empty" | "denied" }
    | { kind: "error"; reason: CallFailure }
    | { kind: "available"; view: ChapterView };
  connection: "idle" | "joining" | "connected" | "disconnected";
  failure: CallFailure | null;
  participantSid: string | null;
  media: ChapterMediaSnapshot;
  /** A connected chapter room was lost; only an explicit fresh rejoin may restore it. */
  signedLoss: boolean;
};

const initialChapterState: ChapterState = {
  access: { kind: "loading" },
  connection: "idle",
  failure: null,
  participantSid: null,
  media: initialChapterMediaSnapshot(),
  signedLoss: false,
};

/**
 * A signed transport loss (or a fresh page that observes RECONNECTING) requires the explicit
 * rejoin path. It never auto-joins and never reuses the old participant SID, room handle or media.
 * The fixed rejoin window is server-owned: this browser does not request a token for a locally
 * observed loss until the call is actually projected as RECONNECTING.
 */
export function requiresChapterRejoin(callStatus: CallStatus) {
  return callStatus === "RECONNECTING";
}

/** A local loss observed before the server has opened its fixed reconnect window. */
export function chapterReconnectPending(callStatus: CallStatus, signedLoss: boolean) {
  return signedLoss && callStatus !== "RECONNECTING";
}

export class ChapterController {
  #state: ChapterState = initialChapterState;
  #listeners = new Set<() => void>();
  #read: Promise<void> | undefined;
  #enabled = false;
  #generation = 0;
  #attempt: { abort: AbortController; view: ChapterView } | undefined;
  #room: ChapterRoom | null = null;
  #roomUnsubscribe: (() => void) | null = null;

  constructor(
    private readonly callId: string,
    private readonly readView: (callId: string) => Promise<ChapterView | null>,
    private readonly requestToken: (
      input: ChapterTokenInput,
      signal: AbortSignal,
    ) => Promise<LobbyToken>,
    private readonly connect: ConnectChapterRoom,
    private readonly now = Date.now,
  ) {}

  readonly getState = () => this.#state;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  /** A stable handle for the recording surface to read, gate and stop the same room media. */
  getRoom() {
    return this.#room;
  }

  #patch(update: Partial<ChapterState>) {
    this.#state = { ...this.#state, ...update };
    for (const listener of this.#listeners) listener();
  }

  #releaseRoom() {
    const unsubscribe = this.#roomUnsubscribe;
    this.#roomUnsubscribe = null;
    unsubscribe?.();
    const room = this.#room;
    this.#room = null;
    if (room) void room.disconnect().catch(() => undefined);
  }

  #watchRoom(room: ChapterRoom) {
    this.#roomUnsubscribe?.();
    this.#roomUnsubscribe = room.subscribe(() => {
      if (this.#room !== room) return;
      const media = room.getMedia();
      this.#patch({ media });
      if (
        (media.connection === "reconnecting" || media.connection === "disconnected") &&
        this.#state.connection === "connected"
      ) {
        // The recording surface is bound to this exact connection. Any transport loss closes the
        // room and its media instead of presenting a stale recording state. Rejoining is explicit
        // and requires a fresh server projection and grant.
        this.#lost();
      }
    });
  }

  /**
   * A signed loss clears the old participant, room handle and media immediately. The surface keeps
   * the last server projection only long enough to re-read it; a fresh join still has to request a
   * new token after that read.
   */
  #lost() {
    if (this.#state.connection !== "connected" && this.#state.connection !== "joining") return;
    this.#stop("disconnected");
    // Keep the last server-authorized projection so an explicit rejoin can start immediately; the
    // join path re-reads it before any token. Media, participant, recording and setup state are
    // already gone with the connection.
    this.#patch({ signedLoss: true, failure: null });
    if (this.#enabled) void this.refresh();
  }

  #setSignedLoss(signedLoss: boolean) {
    if (this.#state.signedLoss !== signedLoss) this.#patch({ signedLoss });
  }

  #stop(connection: ChapterState["connection"], failure: CallFailure | null = null) {
    const attempt = this.#attempt;
    this.#attempt = undefined;
    attempt?.abort.abort();
    this.#releaseRoom();
    this.#patch({
      connection,
      failure,
      participantSid: null,
      media: initialChapterMediaSnapshot(),
    });
  }

  setEnabled(enabled: boolean) {
    if (this.#enabled === enabled) return;
    this.#enabled = enabled;
    if (enabled) {
      void this.refresh();
      return;
    }
    this.#generation += 1;
    this.#read = undefined;
    // A temporary background pause must not erase the evidence that this browser lost its signed
    // connection. Only a fresh connection or an explicit leave clears it.
    const signedLoss = this.#state.signedLoss;
    this.#stop(this.#state.connection === "idle" ? "idle" : "disconnected");
    this.#patch({ access: { kind: "loading" }, signedLoss });
  }

  refresh() {
    if (!this.#enabled) return Promise.resolve();
    const generation = this.#generation;
    return (this.#read ??= Promise.resolve().then(() => this.#refresh(generation)));
  }

  async #refresh(generation: number) {
    if (generation !== this.#generation) return;
    try {
      const view = await this.readView(this.callId);
      if (generation !== this.#generation) return;
      if (view && view.callId !== this.callId) throw new CallServerFailure("unavailable");
      const active = this.#attempt?.view;
      const joiningAttempt = active !== undefined && this.#state.connection === "joining";
      if (
        active &&
        ((joiningAttempt && view === null) ||
          (view !== null &&
            (active.authorityRevision !== view.authorityRevision ||
              active.role !== view.role ||
              (joiningAttempt && active.version !== view.version))))
      ) {
        // A join attempt needs the exact eligible projection. An established room, however, may
        // outlive the chapter entry projection when the call advances to ACTIVE: the recording
        // controller then owns media revocation on that same connection.
        if (view !== null) this.#setSignedLoss(false);
        this.#stop("disconnected", view === null ? "stale" : null);
      }
      const known = this.#state.access.kind;
      this.#patch({
        access: view
          ? { kind: "available", view }
          : { kind: known === "available" || known === "denied" ? "denied" : "empty" },
      });
    } catch (error) {
      if (generation !== this.#generation) return;
      if (this.#attempt) this.#stop("disconnected");
      this.#patch({ access: { kind: "error", reason: failureReason(error) } });
    } finally {
      if (generation === this.#generation) this.#read = undefined;
    }
  }

  /**
   * Explicit recovery after a signed loss. It re-reads the current projection first, then the
   * ordinary join path rechecks it again before requesting a fresh join-only token and SDK
   * connection. No old participant, media, permission or room handle is reused.
   */
  async rejoin() {
    if (!this.#enabled || this.#attempt) return;
    await this.refresh();
    await this.join();
  }

  async join() {
    const { access } = this.#state;
    if (
      !this.#enabled ||
      this.#attempt ||
      access.kind !== "available" ||
      access.view.stage !== "ready"
    )
      return;
    const abort = new AbortController();
    const { signal } = abort;
    const { view } = access;
    this.#attempt = { abort, view };
    this.#patch({ connection: "joining", failure: null });
    try {
      await this.refresh();
      if (signal.aborted) return;
      // Re-read after the refresh round trip: the token may only be requested for the exact
      // version, authority revision and role that are still eligible right now.
      const current = this.#state.access;
      if (
        current.kind !== "available" ||
        current.view.stage !== "ready" ||
        current.view.version !== view.version ||
        current.view.authorityRevision !== view.authorityRevision ||
        current.view.role !== view.role
      ) {
        this.#stop("disconnected", current.kind === "error" ? current.reason : "stale");
        return;
      }
      const grant = await this.requestToken(
        {
          callId: this.callId,
          expectedCallVersion: current.view.version,
          expectedAuthorityRevision: current.view.authorityRevision,
        },
        signal,
      );
      if (signal.aborted) return;
      if (grant.expiresAt <= this.now()) throw new CallServerFailure("stale");
      const room = await this.connect(grant, signal, () => {
        if (!signal.aborted) this.#lost();
      });
      if (signal.aborted) {
        await room.disconnect().catch(() => undefined);
        return;
      }
      const participantSid = room.participantSid;
      if (!chapterParticipantSidSchema.safeParse(participantSid).success || this.#room !== null) {
        await room.disconnect().catch(() => undefined);
        throw new CallServerFailure("unavailable");
      }
      this.#room = room;
      this.#watchRoom(room);
      const media = room.getMedia();
      this.#patch({
        connection: "connected",
        participantSid,
        media,
        failure: null,
        signedLoss: false,
      });
    } catch (error) {
      if (signal.aborted) return;
      const reason = failureReason(error);
      this.#stop("disconnected", reason);
      if (reason === "denied" || reason === "stale" || reason === "session") {
        await this.refresh();
      }
    }
  }

  leave() {
    this.#setSignedLoss(false);
    this.#stop("disconnected");
  }
}
