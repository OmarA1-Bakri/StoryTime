import { z } from "zod";
import { chapterParticipantSidSchema } from "./chapter-boundary";
import { type ChapterMediaSnapshot, type ChapterRoom } from "./chapter";
import {
  CallServerFailure,
  expectedVersionSchema,
  failureReason,
  opaqueIdSchema,
  requestIdSchema,
} from "./model";
import type { CallFailure } from "./model";

/**
 * Client contract for the chapter recording session (dev/test sandbox).
 *
 * The server owns the phase, the publish capability, the recording row and every version. This
 * module never derives recording authority: reads replace the renderable view, commands carry the
 * exact versions the server projected, and local media is gated on a fresh `canPublish`, the
 * still-current chapter connection, and the SDK's own camera+microphone permission update.
 */

const revision = z.number().int().nonnegative().safe();

export const chapterRecordingPhaseSchema = z.enum([
  "off",
  "starting",
  "recording",
  "degraded",
  "recovering",
  "stopping",
  "stopped",
]);
export type ChapterRecordingPhase = z.infer<typeof chapterRecordingPhaseSchema>;

export const chapterRecordingViewSchema = z
  .object({
    callId: opaqueIdSchema,
    version: expectedVersionSchema,
    authorityRevision: expectedVersionSchema,
    boundaryVersion: revision,
    role: z.enum(["remote", "child"]),
    phase: chapterRecordingPhaseSchema,
    canPublish: z.boolean(),
    canStart: z.boolean(),
    canStop: z.boolean(),
    activeStreams: revision,
  })
  .strict();
export type ChapterRecordingView = z.infer<typeof chapterRecordingViewSchema>;

const recordingPhaseLabel: Record<ChapterRecordingPhase, string> = {
  off: "Recording off",
  starting: "Recording starting",
  recording: "Recording on",
  degraded: "Recording interrupted",
  recovering: "Recording recovering",
  stopping: "Recording stopping",
  stopped: "Recording stopped",
};

const recordingPhaseCopy: Record<ChapterRecordingPhase, { adult: string; child: string }> = {
  off: {
    adult: "Recording is off. Nothing in this chapter is being saved.",
    child: "Recording is off. Nothing is being saved.",
  },
  starting: {
    adult:
      "Recording is starting. Keep this page open while StoryTime connects both cameras and microphones.",
    child: "Your grown-up started recording. Keep this page open.",
  },
  recording: {
    adult:
      "Recording is on. StoryTime is saving this chapter for your family to watch again later.",
    child:
      "Recording is on so your family can watch this story again. You can stop it or ask for help any time.",
  },
  degraded: {
    adult:
      "Recording was interrupted. This replay may be incomplete. StoryTime is checking the chapter.",
    child: "Recording got interrupted. Your grown-up can see that it needs help.",
  },
  recovering: {
    adult: "Recording is recovering. Keep this page open.",
    child: "Recording is trying to come back. Keep this page open.",
  },
  stopping: {
    adult: "Recording is stopping.",
    child: "Recording is stopping.",
  },
  stopped: {
    adult: "Recording has stopped. Nothing new is being saved.",
    child: "Recording has stopped.",
  },
};

/** Persistent status copy that never claims a phase the server did not project. */
export function chapterRecordingCopy(phase: ChapterRecordingPhase) {
  return {
    label: recordingPhaseLabel[phase],
    adult: recordingPhaseCopy[phase].adult,
    child: recordingPhaseCopy[phase].child,
  };
}

export const chapterRecordingBindingSchema = z
  .object({
    callId: opaqueIdSchema,
    participantSid: chapterParticipantSidSchema,
  })
  .strict();
export type ChapterRecordingBinding = z.infer<typeof chapterRecordingBindingSchema>;

export const chapterRecordingCommandSchema = chapterRecordingBindingSchema
  .extend({
    expectedCallVersion: expectedVersionSchema,
    expectedAuthorityRevision: expectedVersionSchema,
    expectedBoundaryVersion: revision,
    requestId: requestIdSchema,
    command: z.enum(["start", "stop", "help"]),
  })
  .strict();
export type ChapterRecordingCommand = z.infer<typeof chapterRecordingCommandSchema>;
export type ChapterRecordingCommandKind = ChapterRecordingCommand["command"];

export type ChapterRecordingTransport = {
  read(input: ChapterRecordingBinding): Promise<ChapterRecordingView | null>;
  command(input: ChapterRecordingCommand): Promise<ChapterRecordingView | null>;
};

export type RecordingMediaState = "off" | "waiting" | "starting" | "on";

export type ChapterRecordingState = {
  status: "idle" | "loading" | "ready" | "empty" | "error";
  view: ChapterRecordingView | null;
  failure: CallFailure | null;
  pending: ChapterRecordingCommandKind | null;
  commandFailure: CallFailure | null;
  lastSuccess: ChapterRecordingCommandKind | null;
  mediaState: RecordingMediaState;
  media: ChapterMediaSnapshot;
  mediaFailure: CallFailure | null;
  foreground: boolean;
  online: boolean;
  accountChanged: boolean;
};

/** Phases in which the server has authorized a live recording and media may run. */
const mediaPhases = new Set<ChapterRecordingPhase>([
  "starting",
  "recording",
  "degraded",
  "recovering",
]);

/** Phases where either side can ask for a grown-up or adult response. */
const helpPhases = new Set<ChapterRecordingPhase>([
  "starting",
  "recording",
  "degraded",
  "recovering",
]);

function initialState(media: ChapterMediaSnapshot, online: boolean): ChapterRecordingState {
  return {
    status: "idle",
    view: null,
    failure: null,
    pending: null,
    commandFailure: null,
    lastSuccess: null,
    mediaState: "off",
    media,
    mediaFailure: null,
    foreground: true,
    online,
    accountChanged: false,
  };
}

/**
 * Foreground chapter-recording orchestration over the already connected chapter room.
 *
 * Reads are sequenced and stale projections are ignored. Media never starts from a local phase:
 * it requires a server view with `canPublish`, the exact same connected participant, the SDK's
 * canPublish+canSubscribe update including camera and microphone sources, and at most one remote
 * participant. Every loss path stops capture, subscription and playback immediately.
 */
export class ChapterRecordingController {
  #state: ChapterRecordingState;
  #listeners = new Set<() => void>();
  #enabled = false;
  #disposed = false;
  #reading = false;
  #read = 0;
  #pending: ChapterRecordingCommand | null = null;
  #retry: ChapterRecordingCommand | null = null;
  #halted = false;
  #needsFresh = false;
  #mediaGeneration = 0;
  #mediaStarting: Promise<void> | undefined;
  /** Bound to the first view this connected participant was authorized under. */
  #authorityRevision: number | null = null;
  #role: ChapterRecordingView["role"] | null = null;
  #roomUnsubscribe: (() => void) | null = null;

  constructor({
    callId,
    participantSid,
    transport,
    room,
    isConnectionCurrent,
    uuid = () => crypto.randomUUID(),
    online = true,
  }: {
    callId: string;
    participantSid: string;
    transport: ChapterRecordingTransport;
    room: ChapterRoom;
    isConnectionCurrent: () => boolean;
    uuid?: () => string;
    online?: boolean;
  }) {
    this.#callId = callId;
    this.#participantSid = participantSid;
    this.#transport = transport;
    this.#room = room;
    this.#isConnectionCurrent = isConnectionCurrent;
    this.#uuid = uuid;
    this.#state = initialState(room.getMedia(), online);
    this.#roomUnsubscribe = room.subscribe(() => this.#onRoomChange());
  }

  #callId: string;
  #participantSid: string;
  #transport: ChapterRecordingTransport;
  #room: ChapterRoom;
  #isConnectionCurrent: () => boolean;
  #uuid: () => string;

  readonly getState = () => this.#state;

  readonly subscribe = (listener: () => void) => {
    if (this.#disposed) return () => undefined;
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #patch(partial: Partial<ChapterRecordingState>) {
    if (this.#disposed) return;
    this.#state = { ...this.#state, ...partial };
    for (const listener of this.#listeners) listener();
  }

  #current() {
    return (
      !this.#disposed &&
      this.#enabled &&
      this.#room.participantSid === this.#participantSid &&
      this.#isConnectionCurrent()
    );
  }

  #mediaAllowed(view: ChapterRecordingView | null) {
    return Boolean(
      view &&
      view.canPublish &&
      mediaPhases.has(view.phase) &&
      this.#current() &&
      this.#state.foreground &&
      this.#state.online &&
      !this.#state.accountChanged &&
      !this.#halted &&
      !this.#needsFresh,
    );
  }

  #onRoomChange() {
    if (this.#disposed) return;
    const media = this.#room.getMedia();
    if (this.#state.media !== media) this.#patch({ media });
    if (media.connection !== "connected") {
      this.#stopMedia();
      return;
    }
    if (media.remoteParticipants > 1) {
      this.#halted = true;
      this.#stopMedia();
      this.#patch({ mediaFailure: "conflict" });
      return;
    }
    if (this.#state.mediaState === "on" && (!media.canPublish || !media.canSubscribe)) {
      this.#halted = true;
      this.#stopMedia();
      this.#patch({ mediaFailure: "denied" });
      return;
    }
    void this.#syncMedia();
  }

  #syncMedia(): Promise<void> | undefined {
    if (this.#disposed) return;
    const media = this.#room.getMedia();
    const allowed = this.#mediaAllowed(this.#state.view);
    if (!allowed) {
      this.#stopMedia();
      return;
    }
    if (media.connection !== "connected" || !this.#current()) {
      this.#stopMedia();
      return;
    }
    if (media.remoteParticipants > 1) {
      this.#halted = true;
      this.#stopMedia();
      this.#patch({ mediaFailure: "conflict" });
      return;
    }
    if (this.#state.mediaState === "on" || this.#state.mediaState === "starting") {
      if (this.#state.mediaState === "on" && (!media.canPublish || !media.canSubscribe)) {
        this.#halted = true;
        this.#stopMedia();
        this.#patch({ mediaFailure: "denied" });
      }
      return;
    }
    if (!media.canPublish || !media.canSubscribe) {
      // Still waiting for the server's participant permission update to reach the SDK. No
      // capture, subscription or playback is allowed until it arrives.
      if (this.#state.mediaState !== "waiting") this.#patch({ mediaState: "waiting" });
      return;
    }
    return this.#startMedia();
  }

  #stopMedia() {
    const wasActive = this.#state.mediaState !== "off" || Boolean(this.#mediaStarting);
    this.#mediaGeneration += 1;
    this.#mediaStarting = undefined;
    if (!wasActive) return;
    // Mark media off before the room emits its teardown events: a synchronous
    // LocalTrackUnpublished/PermissionsChanged callback must not re-enter stopMedia.
    this.#patch({ mediaState: "off" });
    void this.#room.stopMedia().catch(() => undefined);
  }

  #startMedia() {
    if (this.#mediaStarting) return this.#mediaStarting;
    const generation = ++this.#mediaGeneration;
    this.#patch({ mediaState: "starting", mediaFailure: null });
    const attempt = (async () => {
      try {
        await this.#room.startMedia();
        if (
          this.#disposed ||
          generation !== this.#mediaGeneration ||
          !this.#mediaAllowed(this.#state.view)
        ) {
          await this.#room.stopMedia().catch(() => undefined);
          if (generation === this.#mediaGeneration && !this.#disposed) {
            this.#patch({ mediaState: "off", media: this.#room.getMedia() });
          }
          return;
        }
        this.#patch({ mediaState: "on", media: this.#room.getMedia(), mediaFailure: null });
      } catch (error) {
        if (this.#disposed || generation !== this.#mediaGeneration) return;
        const reason = failureReason(error);
        await this.#room.stopMedia().catch(() => undefined);
        this.#halted = reason === "denied" || reason === "conflict" || reason === "stale";
        this.#patch({
          mediaState: "off",
          media: this.#room.getMedia(),
          mediaFailure: reason === "unavailable" ? "media" : reason,
        });
      } finally {
        if (generation === this.#mediaGeneration) this.#mediaStarting = undefined;
      }
    })();
    this.#mediaStarting = attempt;
    return attempt;
  }

  #applyView(view: ChapterRecordingView | null): Promise<void> | undefined {
    if (view && view.callId !== this.#callId) throw new CallServerFailure("unavailable");
    const previous = this.#state.view;
    if (
      view &&
      previous &&
      (view.version < previous.version || view.boundaryVersion < previous.boundaryVersion)
    ) {
      // An out-of-order response must not roll a recording session back.
      return;
    }
    if (!view && previous && (previous.phase === "stopped" || previous.phase === "stopping")) {
      // Recording already reached a settled stop. A closing chapter may stop projecting the row;
      // keep the truthful stopped state visible instead of replacing it with "unavailable".
      this.#stopMedia();
      this.#patch({ view: previous, status: "ready", failure: null, pending: null });
      return;
    }
    if (view && this.#role !== null && view.role !== this.#role) {
      this.#halted = true;
      this.#stopMedia();
      this.#patch({
        view,
        status: "error",
        failure: "authority",
        mediaFailure: "authority",
        pending: null,
      });
      return;
    }
    if (
      view &&
      this.#authorityRevision !== null &&
      view.authorityRevision !== this.#authorityRevision
    ) {
      // The room connection is bound to the authority revision this participant first resolved.
      // ENDING advances the revision; a changed revision requires a fresh join and fresh
      // recording authorization, so stop immediately and never re-enable on the same connection.
      this.#halted = true;
      this.#stopMedia();
      this.#patch({
        view,
        status: "error",
        failure: "authority",
        mediaFailure: "authority",
        pending: null,
      });
      return;
    }
    if (view && this.#authorityRevision === null) this.#authorityRevision = view.authorityRevision;
    if (view) this.#role = view.role;
    this.#patch({
      view,
      status: view ? "ready" : "empty",
      failure: null,
      pending: null,
      ...(view ? {} : { mediaFailure: null }),
    });
    if (!view) {
      this.#stopMedia();
      return;
    }
    return this.#syncMedia();
  }

  async refresh() {
    if (!this.#current() || this.#reading || this.#pending) return;
    if (!this.#state.online || !this.#state.foreground || this.#state.accountChanged) return;
    this.#reading = true;
    const token = ++this.#read;
    if (this.#state.status === "idle" || this.#state.status === "loading") {
      this.#patch({ status: "loading", failure: null });
    }
    try {
      const view = await this.#transport.read({
        callId: this.#callId,
        participantSid: this.#participantSid,
      });
      if (!this.#current() || token !== this.#read) return;
      this.#needsFresh = false;
      await this.#applyView(view);
    } catch (error) {
      if (!this.#current() || token !== this.#read) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.accountChanged();
        return;
      }
      this.#stopMedia();
      if (
        reason === "authority" ||
        reason === "denied" ||
        reason === "session" ||
        reason === "closed"
      ) {
        this.#halted = true;
        this.#patch({ status: "error", view: null, failure: reason, mediaFailure: null });
      } else {
        this.#patch({
          status: this.#state.view ? this.#state.status : "error",
          failure: reason,
        });
      }
    } finally {
      this.#reading = false;
    }
  }

  #input(command: ChapterRecordingCommandKind): ChapterRecordingCommand | null {
    const view = this.#state.view;
    if (!view) return null;
    const retry = this.#retry;
    const reuse =
      retry !== null &&
      retry.command === command &&
      retry.expectedCallVersion === view.version &&
      retry.expectedBoundaryVersion === view.boundaryVersion;
    const input: ChapterRecordingCommand = {
      callId: this.#callId,
      participantSid: this.#participantSid,
      expectedCallVersion: view.version,
      expectedAuthorityRevision: view.authorityRevision,
      expectedBoundaryVersion: view.boundaryVersion,
      requestId: reuse ? retry.requestId : this.#uuid(),
      command,
    };
    const parsed = chapterRecordingCommandSchema.safeParse(input);
    if (!parsed.success) return null;
    return parsed.data;
  }

  async #send(command: ChapterRecordingCommandKind) {
    if (!this.#current() || this.#state.pending || !this.#state.online || !this.#state.foreground) {
      return null;
    }
    if (this.#state.accountChanged) return null;
    const input = this.#input(command);
    if (!input) {
      this.#patch({ commandFailure: "invalid" });
      return null;
    }
    this.#pending = input;
    this.#read += 1;
    this.#patch({ pending: command, commandFailure: null, lastSuccess: null });
    try {
      const next = await this.#transport.command(input);
      if (this.#disposed || this.#pending !== input) return null;
      this.#pending = null;
      this.#retry = null;
      if (command === "stop") this.#halted = true;
      if (command === "start") this.#halted = false;
      if (next) {
        await this.#applyView(next);
        if (next.phase === "stopped" || next.phase === "off") this.#stopMedia();
      } else {
        this.#stopMedia();
        this.#patch({ pending: null, commandFailure: "denied" });
        return null;
      }
      this.#patch({ pending: null, commandFailure: null, lastSuccess: command });
      return next;
    } catch (error) {
      if (this.#disposed || this.#pending !== input) return null;
      this.#pending = null;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.accountChanged();
        return null;
      }
      if (reason === "unavailable") this.#retry = input;
      if (reason === "authority" || reason === "denied" || reason === "session") {
        this.#halted = true;
        this.#stopMedia();
      }
      if (command === "stop") this.#stopMedia();
      this.#patch({ pending: null, commandFailure: reason });
      return null;
    }
  }

  start() {
    const view = this.#state.view;
    if (
      !view ||
      view.role !== "remote" ||
      !view.canStart ||
      !this.#current() ||
      !this.#state.online ||
      !this.#state.foreground ||
      this.#state.accountChanged ||
      this.#state.pending
    ) {
      return Promise.resolve(null);
    }
    return this.#send("start");
  }

  stop() {
    const view = this.#state.view;
    if (!view || !view.canStop || this.#state.pending || this.#state.accountChanged) {
      return Promise.resolve(null);
    }
    // Local capture stops before the server command settles; the recording never continues while
    // the stop command is being confirmed.
    this.#halted = true;
    this.#stopMedia();
    return this.#send("stop");
  }

  help() {
    const view = this.#state.view;
    if (
      !view ||
      !helpPhases.has(view.phase) ||
      this.#state.pending ||
      !this.#current() ||
      !this.#state.online ||
      !this.#state.foreground ||
      this.#state.accountChanged
    ) {
      return Promise.resolve(null);
    }
    return this.#send("help");
  }

  /**
   * Local stop when the call itself advances to ENDING (which also advances call authority). Media
   * stops before any further read and this connection is never re-enabled for recording.
   */
  halt() {
    if (this.#disposed) return;
    this.#halted = true;
    this.#read += 1;
    this.#pending = null;
    this.#retry = null;
    this.#stopMedia();
    this.#patch({ pending: null });
  }

  #stopForLoss() {
    this.#needsFresh = true;
    this.#read += 1;
    // Any command already in flight belongs to the pre-loss generation and must not be applied.
    this.#pending = null;
    this.#stopMedia();
    const view = this.#state.view;
    if (!view || !view.canStop || !mediaPhases.has(view.phase) || !this.#state.online) {
      return;
    }
    // Best-effort server stop so a tab that loses visibility does not leave a recording running
    // without a truthfully visible status. Its result is deliberately ignored.
    const input = this.#input("stop");
    if (!input) return;
    void this.#transport.command(input).catch(() => undefined);
  }

  setForeground(visible: boolean) {
    if (this.#disposed || visible === this.#state.foreground) return;
    if (!visible) {
      this.#patch({ foreground: false });
      this.#stopForLoss();
      return;
    }
    this.#patch({ foreground: true });
    void this.refresh();
  }

  setOnline(online: boolean) {
    if (this.#disposed || online === this.#state.online) return;
    if (!online) {
      this.#patch({ online: false });
      this.#stopForLoss();
      return;
    }
    this.#patch({ online: true });
    void this.refresh();
  }

  setEnabled(enabled: boolean): Promise<void> {
    if (this.#disposed || enabled === this.#enabled) return Promise.resolve();
    this.#enabled = enabled;
    if (!enabled) {
      this.#read += 1;
      this.#pending = null;
      this.#retry = null;
      this.#needsFresh = true;
      this.#halted = false;
      this.#authorityRevision = null;
      this.#role = null;
      this.#stopMedia();
      const { foreground, online } = this.#state;
      this.#patch(initialState(this.#room.getMedia(), online));
      this.#patch({ foreground, online });
      return Promise.resolve();
    }
    return this.refresh();
  }

  retryMedia() {
    const view = this.#state.view;
    if (!view || !view.canPublish || !mediaPhases.has(view.phase) || !this.#current()) return;
    this.#halted = false;
    this.#needsFresh = false;
    this.#patch({ mediaFailure: null });
    void this.#syncMedia();
  }

  accountChanged() {
    if (this.#disposed || this.#state.accountChanged) return;
    this.#read += 1;
    this.#pending = null;
    this.#retry = null;
    this.#halted = true;
    this.#authorityRevision = null;
    this.#role = null;
    this.#stopMedia();
    this.#patch({ accountChanged: true, pending: null, commandFailure: null });
  }

  clearFeedback() {
    this.#patch({ commandFailure: null, lastSuccess: null, mediaFailure: null, failure: null });
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#read += 1;
    this.#roomUnsubscribe?.();
    this.#roomUnsubscribe = null;
    this.#stopMedia();
    this.#listeners.clear();
  }
}
