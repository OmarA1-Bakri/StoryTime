import { z } from "zod";
import {
  CallServerFailure,
  expectedVersionSchema,
  failureReason,
  opaqueIdSchema,
  requestIdSchema,
} from "./model";
import type { CallFailure } from "./model";

const revisionSchema = z.number().int().nonnegative().safe();
export const chapterParticipantSidSchema = z.string().regex(/^PA_[A-Za-z0-9_-]{1,253}$/);

export const boundaryBindingSchema = z
  .object({ callId: opaqueIdSchema, participantSid: chapterParticipantSidSchema })
  .strict();

export const boundaryCommandSchema = boundaryBindingSchema
  .extend({
    expectedCallVersion: expectedVersionSchema,
    expectedAuthorityRevision: expectedVersionSchema,
    expectedBoundaryVersion: revisionSchema,
    requestId: requestIdSchema,
    command: z.enum(["begin", "acknowledge", "cancel"]),
  })
  .strict();

export const boundaryViewSchema = z
  .object({
    callId: opaqueIdSchema,
    version: expectedVersionSchema,
    authorityRevision: expectedVersionSchema,
    role: z.enum(["remote", "child"]),
    phase: z.enum(["waiting", "available", "announcing", "acknowledged", "recovering"]),
    boundaryVersion: revisionSchema,
    acknowledgedByMe: z.boolean(),
    acknowledgedByPeer: z.boolean(),
    expiresAt: revisionSchema.nullable(),
  })
  .strict();

export type BoundaryBinding = z.infer<typeof boundaryBindingSchema>;
export type BoundaryCommand = z.infer<typeof boundaryCommandSchema>;
export type BoundaryView = z.infer<typeof boundaryViewSchema>;

export const boundaryNotice =
  "Recording is off. When recording starts, StoryTime can save what we say and do in this chapter so our family can watch it again. If you want to stop, tell your grown-up or choose Stop recording notice.";

/** The part of a rendered notice that the browser reports, in CSS viewport pixels. */
export type NoticeBox = { top: number; left: number; width: number; height: number };
export type ViewportBox = { width: number; height: number };
export type BoundaryPresentation = { notice: boolean; acknowledgement: boolean };

/** Clips a notice box to the part a viewer can actually see inside the viewport. */
export function visibleNoticeBox(notice: NoticeBox, viewport: ViewportBox): NoticeBox {
  const top = Math.max(notice.top, 0);
  const left = Math.max(notice.left, 0);
  return {
    top,
    left,
    width: Math.max(0, Math.min(notice.left + notice.width, viewport.width) - left),
    height: Math.max(0, Math.min(notice.top + notice.height, viewport.height) - top),
  };
}

/**
 * Document visibility and a mounted element do not prove presentation: the notice can be scrolled
 * or clipped outside the viewport while the tab stays visible. A notice counts as presented only
 * when at least half of it is on screen, or half a screenful when it is larger than the viewport.
 * Half rather than every pixel keeps 390px and 200% zoom layouts usable while still refusing an
 * input whose notice is entirely off screen.
 */
export function noticeIsPresented(
  notice: NoticeBox,
  viewport: ViewportBox,
  visible: NoticeBox = visibleNoticeBox(notice, viewport),
): boolean {
  if (
    !(notice.width > 0 && notice.height > 0 && viewport.width > 0 && viewport.height > 0) ||
    !(visible.width > 0 && visible.height > 0)
  ) {
    return false;
  }
  return (
    visible.width >= Math.min(notice.width, viewport.width) / 2 &&
    visible.height >= Math.min(notice.height, viewport.height) / 2
  );
}

export function boundaryRoundIsLive(view: BoundaryView, now: number) {
  return view.boundaryVersion > 0 && view.expiresAt !== null && view.expiresAt > now;
}

export function announcementIsOpen(view: BoundaryView, now: number) {
  return view.phase === "announcing" && boundaryRoundIsLive(view, now);
}

export async function speakBoundaryNotice(signal: AbortSignal): Promise<boolean> {
  if (
    signal.aborted ||
    typeof speechSynthesis === "undefined" ||
    typeof SpeechSynthesisUtterance === "undefined"
  ) {
    return false;
  }
  const voice = speechSynthesis
    .getVoices()
    .find((candidate) => candidate.localService && /^en(?:-|$)/i.test(candidate.lang));
  if (!voice) return false;

  const utterance = new SpeechSynthesisUtterance(boundaryNotice);
  utterance.voice = voice;
  utterance.lang = voice.lang;
  return new Promise((resolve) => {
    const finish = (delivered: boolean) => {
      utterance.onend = null;
      utterance.onerror = null;
      signal.removeEventListener("abort", abort);
      resolve(delivered);
    };
    const abort = () => {
      finish(false);
      speechSynthesis.cancel();
    };
    signal.addEventListener("abort", abort, { once: true });
    utterance.onend = () => finish(!signal.aborted);
    utterance.onerror = () => finish(false);
    try {
      speechSynthesis.speak(utterance);
    } catch {
      finish(false);
    }
  });
}

type BoundaryState = {
  view: BoundaryView | null;
  loading: boolean;
  failure: CallFailure | null;
  pending: BoundaryCommand["command"] | null;
  delivery: "needed" | "speaking" | "unavailable" | "delivered";
  notice: "on-screen" | "off-screen";
  acknowledgementBlocked: boolean;
};

const initialState: BoundaryState = {
  view: null,
  loading: true,
  failure: null,
  pending: null,
  delivery: "needed",
  notice: "on-screen",
  acknowledgementBlocked: false,
};

export type BoundaryApi = {
  read(input: BoundaryBinding): Promise<BoundaryView | null>;
  send(input: BoundaryCommand): Promise<BoundaryView | null>;
  isForegroundConnection(): boolean;
  /** Synchronous viewport geometry, re-measured at the moment an input is dispatched. */
  isPresented(target: "notice" | "acknowledgement"): boolean;
};

export class BoundaryController {
  #state = initialState;
  #listeners = new Set<() => void>();
  #enabled = false;
  #read: AbortController | undefined;
  #pending: BoundaryCommand | undefined;
  #retry: BoundaryCommand | undefined;
  #speech: AbortController | undefined;

  constructor(
    private readonly binding: BoundaryBinding,
    private readonly chapter: Pick<BoundaryView, "version" | "authorityRevision" | "role">,
    private readonly api: BoundaryApi,
    private readonly now = Date.now,
    private readonly uuid = () => crypto.randomUUID(),
  ) {}

  readonly getState = () => this.#state;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #patch(update: Partial<BoundaryState>) {
    this.#state = { ...this.#state, ...update };
    for (const listener of this.#listeners) listener();
  }

  #active() {
    return this.#enabled && this.api.isForegroundConnection();
  }

  #resetDelivery() {
    this.#speech?.abort();
    this.#speech = undefined;
    this.#patch({ delivery: "needed" });
  }

  /**
   * Stops an in-flight delivery that can no longer be proven. A delivery already completed while
   * the notice was on screen stays earned; only the visible acknowledgement control is required
   * afterwards, so scrolling to the buttons does not force a second reading.
   */
  #abortDelivery() {
    const speech = this.#speech;
    if (!speech) return;
    this.#speech = undefined;
    speech.abort();
    if (this.#state.delivery !== "needed") this.#patch({ delivery: "needed" });
  }

  /**
   * The surface reports the geometry it just measured. An IntersectionObserver callback and a
   * scroll handler both run after the input that scrolled the notice away, so this observation is
   * used for guidance and for abandoning a stale spoken delivery only; dispatch always re-measures
   * synchronously through `isPresented`.
   */
  observePresentation({ notice, acknowledgement }: BoundaryPresentation) {
    if (!this.#enabled) return;
    if (!notice) this.#abortDelivery();
    const next = notice ? "on-screen" : "off-screen";
    if (this.#state.notice === next && (!acknowledgement || !this.#state.acknowledgementBlocked)) {
      return;
    }
    this.#patch({
      notice: next,
      ...(acknowledgement ? { acknowledgementBlocked: false } : {}),
    });
  }

  setEnabled(enabled: boolean) {
    if (enabled === this.#enabled) return;
    this.#enabled = enabled;
    if (enabled) {
      void this.refresh();
    } else {
      this.#read?.abort();
      this.#read = undefined;
      this.#pending = undefined;
      this.#retry = undefined;
      this.#resetDelivery();
      this.#patch(initialState);
    }
  }

  #apply(view: BoundaryView | null) {
    if (
      view &&
      (view.callId !== this.binding.callId ||
        view.version !== this.chapter.version ||
        view.authorityRevision !== this.chapter.authorityRevision ||
        view.role !== this.chapter.role ||
        view.boundaryVersion < (this.#state.view?.boundaryVersion ?? 0))
    ) {
      throw new CallServerFailure("stale");
    }
    const open = view !== null && announcementIsOpen(view, this.now());
    if (
      !view ||
      view.boundaryVersion !== this.#state.view?.boundaryVersion ||
      !open ||
      view.acknowledgedByMe
    ) {
      this.#resetDelivery();
    }
    this.#patch({
      view,
      loading: false,
      failure: null,
      ...(open && !view?.acknowledgedByMe
        ? {}
        : { notice: "on-screen" as const, acknowledgementBlocked: false }),
    });
  }

  async refresh() {
    if (!this.#active() || this.#read || this.#pending) return;
    const read = new AbortController();
    this.#read = read;
    try {
      const view = await this.api.read(this.binding);
      if (this.#active() && !read.signal.aborted) this.#apply(view);
    } catch (error) {
      if (this.#active() && !read.signal.aborted) {
        this.#resetDelivery();
        this.#patch({ view: null, loading: false, failure: failureReason(error) });
      }
    } finally {
      if (this.#read === read) this.#read = undefined;
    }
  }

  async deliver(play: (signal: AbortSignal) => Promise<boolean>) {
    const { view, pending } = this.#state;
    if (
      !this.#active() ||
      !view ||
      view.acknowledgedByMe ||
      !announcementIsOpen(view, this.now()) ||
      pending ||
      this.#speech
    ) {
      return;
    }
    if (!this.api.isPresented("notice")) {
      this.#patch({ notice: "off-screen" });
      return;
    }
    const speech = new AbortController();
    this.#speech = speech;
    this.#patch({ delivery: "speaking", notice: "on-screen" });
    try {
      const delivered = await play(speech.signal).catch(() => false);
      if (!this.#active() || !announcementIsOpen(view, this.now())) {
        this.#resetDelivery();
        return;
      }
      if (speech.signal.aborted) return;
      if (!this.api.isPresented("notice")) {
        this.#patch({ notice: "off-screen", delivery: "needed" });
        return;
      }
      this.#patch({ delivery: delivered ? "delivered" : "unavailable" });
    } finally {
      if (this.#speech === speech) this.#speech = undefined;
    }
  }

  expire() {
    const { view } = this.#state;
    if (view?.expiresAt != null && !boundaryRoundIsLive(view, this.now())) {
      this.#resetDelivery();
      void this.refresh();
    }
  }

  async command(command: BoundaryCommand["command"]) {
    const { view, pending, delivery } = this.#state;
    if (
      !this.#active() ||
      !view ||
      (pending && !(command === "cancel" && pending === "acknowledge"))
    ) {
      return;
    }
    switch (command) {
      case "begin":
        if (view.role !== "remote" || (view.phase !== "available" && view.phase !== "recovering")) {
          return;
        }
        break;
      case "acknowledge":
        if (
          delivery !== "delivered" ||
          view.acknowledgedByMe ||
          !announcementIsOpen(view, this.now())
        ) {
          return;
        }
        if (!this.api.isPresented("acknowledgement")) {
          this.#patch({ acknowledgementBlocked: true });
          return;
        }
        break;
      case "cancel":
        if (view.phase !== "announcing" && view.phase !== "acknowledged") return;
        this.#resetDelivery();
        break;
    }

    const retry = this.#retry;
    const input: BoundaryCommand = {
      ...this.binding,
      expectedCallVersion: view.version,
      expectedAuthorityRevision: view.authorityRevision,
      expectedBoundaryVersion: view.boundaryVersion,
      requestId:
        retry?.command === command && retry.expectedBoundaryVersion === view.boundaryVersion
          ? retry.requestId
          : this.uuid(),
      command,
    };
    this.#read?.abort();
    this.#read = undefined;
    this.#pending = input;
    this.#retry = undefined;
    this.#patch({ pending: command, failure: null, acknowledgementBlocked: false });
    try {
      const next = await this.api.send(input);
      if (this.#active() && this.#pending === input) this.#apply(next);
    } catch (error) {
      if (this.#active() && this.#pending === input) {
        const reason = failureReason(error);
        this.#retry = reason === "unavailable" ? input : undefined;
        this.#resetDelivery();
        this.#patch({ view: null, failure: reason, loading: false });
      }
    } finally {
      if (this.#pending === input) {
        this.#pending = undefined;
        if (this.#active()) this.#patch({ pending: null });
      }
    }
  }
}
