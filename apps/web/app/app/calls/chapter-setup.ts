import { z } from "zod";
import { chapterParticipantSidSchema } from "./chapter-boundary";
import {
  CallServerFailure,
  expectedVersionSchema,
  failureReason,
  opaqueIdSchema,
  requestIdSchema,
} from "./model";
import type { CallFailure, CallStatus } from "./model";
import type { ChapterRecordingView } from "./recording";

/**
 * Client contract for the five-part story setup (dev/test sandbox).
 *
 * The server owns the approved option catalogue, whose turn it is, the chapter version and the
 * first baton. This module never invents an option, never accepts free text and never derives a
 * turn: it renders the exact projection and forwards only commands the projection permits.
 */

const revision = z.number().int().nonnegative().safe();
/** Approved catalogue IDs are opaque and may contain hyphens; call IDs never do. */
const setupOptionIdSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9_-]+$/);

export const chapterSetupCategories = [
  "character",
  "setting",
  "problem",
  "tone",
  "visualFormat",
] as const;
export const chapterSetupCategorySchema = z.enum(chapterSetupCategories);
export type ChapterSetupCategory = z.infer<typeof chapterSetupCategorySchema>;

export const chapterSetupCategoryLabel: Record<ChapterSetupCategory, string> = {
  character: "Character",
  setting: "Setting",
  problem: "Problem",
  tone: "Tone",
  visualFormat: "Picture style",
};

export const chapterSetupPhases = ["choosing", "confirming", "locked"] as const;
export const chapterSetupPhaseSchema = z.enum(chapterSetupPhases);
export type ChapterSetupPhase = z.infer<typeof chapterSetupPhaseSchema>;

export const chapterSetupRoleSchema = z.enum(["remote", "child"]);
export type ChapterSetupRole = z.infer<typeof chapterSetupRoleSchema>;

export const chapterSetupOptionSchema = z
  .object({
    id: setupOptionIdSchema,
    label: z.string().trim().min(1).max(120),
  })
  .strict();
export type ChapterSetupOption = z.infer<typeof chapterSetupOptionSchema>;

export const chapterSetupChoiceSchema = z
  .object({
    category: chapterSetupCategorySchema,
    optionId: setupOptionIdSchema,
    label: z.string().trim().min(1).max(120),
    role: chapterSetupRoleSchema,
  })
  .strict();
export type ChapterSetupChoice = z.infer<typeof chapterSetupChoiceSchema>;

const fiveCategories = new Set<ChapterSetupCategory>(chapterSetupCategories);

/**
 * The exact server projection. Cross-field rules keep a malformed projection from becoming a
 * renderable turn: options exist only while choosing, exactly five distinct choices exist once
 * choosing is over, and the first baton exists only after lock.
 */
export const chapterSetupViewSchema = z
  .object({
    callId: opaqueIdSchema,
    version: expectedVersionSchema,
    authorityRevision: expectedVersionSchema,
    chapterVersion: revision,
    role: chapterSetupRoleSchema,
    phase: chapterSetupPhaseSchema,
    actor: chapterSetupRoleSchema.nullable(),
    category: chapterSetupCategorySchema.nullable(),
    options: z.array(chapterSetupOptionSchema).max(12),
    choices: z.array(chapterSetupChoiceSchema).max(5),
    batonVersion: revision,
    continuation: z
      .object({
        chapterNumber: z.number().int().min(2).safe(),
        title: z.string().max(64).trim().min(1),
        summary: z.string().max(240).trim().min(1),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((view, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
    const categories = new Set(view.choices.map((choice) => choice.category));
    if (categories.size !== view.choices.length) {
      issue(["choices"], "Each category can be chosen at most once.");
    }
    for (const [index, choice] of view.choices.entries()) {
      if (choice.category !== chapterSetupCategories[index]) {
        issue(["choices", index], "Choices must follow the canonical category order.");
      }
    }
    if (view.phase === "choosing") {
      if (view.actor === null) issue(["actor"], "Choosing requires the current actor.");
      if (view.category === null) issue(["category"], "Choosing requires a category.");
      if (view.category !== null && categories.has(view.category)) {
        issue(["category"], "The projected category was already chosen.");
      }
      if (view.category !== null && view.category !== chapterSetupCategories[view.choices.length]) {
        issue(["category"], "The projected category is not the next canonical category.");
      }
      if (view.options.length === 0) issue(["options"], "Choosing requires approved options.");
      if (new Set(view.options.map((option) => option.id)).size !== view.options.length) {
        issue(["options"], "Approved options must be distinct.");
      }
      if (view.choices.length >= 5) {
        issue(["choices"], "Choosing ends after five choices.");
      }
      if (view.batonVersion !== 0) {
        issue(["batonVersion"], "The first baton cannot exist before the lock.");
      }
      return;
    }
    if (view.category !== null) issue(["category"], "Only choosing names a category.");
    if (view.options.length !== 0) issue(["options"], "Options are only returned while choosing.");
    if (view.phase === "confirming" || view.phase === "locked") {
      if (view.choices.length !== 5 || categories.size !== 5) {
        issue(["choices"], "Confirming and locked setups require all five choices.");
      }
      for (const category of chapterSetupCategories) {
        if (!categories.has(category)) {
          issue(["choices"], "Every setup category must have one choice.");
          break;
        }
      }
      if (view.phase === "confirming" && view.batonVersion !== 0) {
        issue(["batonVersion"], "The baton opens only after the lock.");
      }
      if (view.phase === "locked" && view.batonVersion < 1) {
        issue(["batonVersion"], "A locked setup must hold the first open baton.");
      }
    }
    if (view.phase === "locked" && view.continuation) {
      issue(["continuation"], "A recap is only available before the lock.");
    }
    if (view.phase === "confirming" && view.actor === null) {
      issue(["actor"], "Confirming names the grown-up who confirms the lock.");
    }
    for (const category of categories) {
      if (!fiveCategories.has(category)) issue(["choices"], "Unknown setup category.");
    }
  });

export type ChapterSetupView = z.infer<typeof chapterSetupViewSchema>;

export const chapterSetupBindingSchema = z
  .object({
    callId: opaqueIdSchema,
    participantSid: chapterParticipantSidSchema,
  })
  .strict();
export type ChapterSetupBinding = z.infer<typeof chapterSetupBindingSchema>;

const commandBase = chapterSetupBindingSchema.extend({
  expectedCallVersion: expectedVersionSchema,
  expectedAuthorityRevision: expectedVersionSchema,
  expectedChapterVersion: revision,
  requestId: requestIdSchema,
});

/** A choose command names one server option; a lock command can never carry an option. */
export const chapterSetupCommandSchema = z.discriminatedUnion("command", [
  commandBase
    .extend({
      command: z.literal("choose"),
      optionId: setupOptionIdSchema,
    })
    .strict(),
  commandBase
    .extend({
      command: z.literal("lock"),
    })
    .strict(),
]);
export type ChapterSetupCommand = z.infer<typeof chapterSetupCommandSchema>;
export type ChapterSetupCommandKind = ChapterSetupCommand["command"];

export type ChapterSetupTransport = {
  read(input: ChapterSetupBinding): Promise<ChapterSetupView | null>;
  command(input: ChapterSetupCommand): Promise<ChapterSetupView | null>;
};

/** Story choices are only reachable while recording is on with all four streams confirmed. */
export function chapterSetupStreamsReady(recording: ChapterRecordingView | null): boolean {
  return Boolean(recording && recording.phase === "recording" && recording.activeStreams === 4);
}

/** The setup surface is never shown on a stale call, a stale connection or fewer than four streams. */
export function chapterSetupVisible({
  callStatus,
  connected,
  recording,
  role,
}: {
  callStatus: CallStatus;
  connected: boolean;
  recording: ChapterRecordingView | null;
  role: ChapterSetupRole | null | undefined;
}): boolean {
  if (!connected || callStatus !== "ACTIVE" || !role) return false;
  if (!recording || recording.role !== role) return false;
  return chapterSetupStreamsReady(recording);
}

export function chapterSetupChoice(
  view: ChapterSetupView,
  category: ChapterSetupCategory,
): ChapterSetupChoice | null {
  return view.choices.find((choice) => choice.category === category) ?? null;
}

export function chapterSetupProgress(view: ChapterSetupView) {
  return {
    chosen: view.choices.length,
    total: chapterSetupCategories.length,
    current:
      view.phase === "choosing"
        ? Math.min(view.choices.length + 1, chapterSetupCategories.length)
        : chapterSetupCategories.length,
  };
}

/** The viewer-relative attribution copy; role labels stay stable across both clients. */
export function chapterSetupRoleCopy(role: ChapterSetupRole, viewer: ChapterSetupRole) {
  if (role === viewer) return "You";
  return "The other grown-up";
}

export function chapterSetupTurnCopy(view: ChapterSetupView) {
  if (view.phase === "locked") {
    return {
      title: "Story choices locked",
      detail:
        view.role === "remote"
          ? "You locked the five choices and hold the first story turn."
          : "The other grown-up locked the five choices and holds the first story turn.",
    };
  }
  if (view.phase === "confirming") {
    return view.role === "remote"
      ? {
          title: "Ready to lock",
          detail:
            "All five choices are in. Lock them to begin the story; you will hold the first story turn.",
        }
      : {
          title: "Waiting for the lock",
          detail:
            "All five choices are in. The other grown-up confirms the lock and holds the first story turn.",
        };
  }
  const category = view.category
    ? chapterSetupCategoryLabel[view.category].toLowerCase()
    : "choice";
  if (view.actor === view.role) {
    return {
      title: "Your turn",
      detail: `Choose one ${category} from the approved choices below.`,
    };
  }
  return {
    title: "Waiting for the other grown-up",
    detail: `They are choosing the ${category} for your chapter.`,
  };
}

export function chapterSetupCanChoose(view: ChapterSetupView, optionId: string): boolean {
  return (
    view.phase === "choosing" &&
    view.actor === view.role &&
    view.category !== null &&
    !view.choices.some((choice) => choice.category === view.category) &&
    view.options.some((option) => option.id === optionId)
  );
}

export function chapterSetupCanLock(view: ChapterSetupView): boolean {
  return view.phase === "confirming" && view.role === "remote";
}

export type ChapterSetupState = {
  status: "idle" | "loading" | "ready" | "empty" | "error";
  view: ChapterSetupView | null;
  failure: CallFailure | null;
  pending: ChapterSetupCommandKind | null;
  commandFailure: CallFailure | null;
  lastSuccess: ChapterSetupCommandKind | null;
  foreground: boolean;
  online: boolean;
  accountChanged: boolean;
};

function initialState(online: boolean): ChapterSetupState {
  return {
    status: "idle",
    view: null,
    failure: null,
    pending: null,
    commandFailure: null,
    lastSuccess: null,
    foreground: true,
    online,
    accountChanged: false,
  };
}

const definitiveFailures = new Set<CallFailure>([
  "denied",
  "session",
  "authority",
  "closed",
  "invalid",
  "stale",
  "transition",
  "expired",
]);

/**
 * Foreground-only setup orchestration. Every read and command is bound to the exact current
 * chapter room connection; a stale response can never restore choices after a loss, background or
 * authority change. Commands are idempotent within one projected version by reusing a request ID
 * after an unknown outcome.
 */
export class ChapterSetupController {
  #callId: string;
  #participantSid: string;
  #transport: ChapterSetupTransport;
  #isConnectionCurrent: () => boolean;
  #uuid: () => string;
  #state: ChapterSetupState;
  #listeners = new Set<() => void>();
  #enabled = false;
  #disposed = false;
  #reading = false;
  #read = 0;
  #pending: ChapterSetupCommand | null = null;
  #retry: ChapterSetupCommand | null = null;
  #halted = false;
  #expectedRole: ChapterSetupRole | null;
  #expectedAuthorityRevision: number | null;
  #authorityRevision: number | null = null;
  #role: ChapterSetupRole | null = null;

  constructor({
    callId,
    participantSid,
    transport,
    isConnectionCurrent,
    role,
    authorityRevision,
    uuid = () => crypto.randomUUID(),
    online = true,
  }: {
    callId: string;
    participantSid: string;
    transport: ChapterSetupTransport;
    isConnectionCurrent: () => boolean;
    /** The chapter projection this surface was mounted for; a different server view is stale. */
    role?: ChapterSetupRole;
    authorityRevision?: number;
    uuid?: () => string;
    online?: boolean;
  }) {
    this.#callId = callId;
    this.#participantSid = participantSid;
    this.#transport = transport;
    this.#isConnectionCurrent = isConnectionCurrent;
    this.#expectedRole = role ?? null;
    this.#expectedAuthorityRevision = authorityRevision ?? null;
    this.#role = this.#expectedRole;
    this.#authorityRevision = this.#expectedAuthorityRevision;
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

  #patch(partial: Partial<ChapterSetupState>) {
    if (this.#disposed) return;
    this.#state = { ...this.#state, ...partial };
    for (const listener of this.#listeners) listener();
  }

  #current() {
    return (
      !this.#disposed &&
      this.#enabled &&
      this.#isConnectionCurrent() &&
      this.#state.foreground &&
      this.#state.online &&
      !this.#state.accountChanged &&
      !this.#halted
    );
  }

  #halt(reason: CallFailure) {
    this.#halted = true;
    this.#read += 1;
    this.#pending = null;
    this.#retry = null;
    this.#patch({
      status: "error",
      view: null,
      failure: reason,
      pending: null,
      commandFailure: reason,
    });
  }

  #apply(view: ChapterSetupView | null): "applied" | "ignored" | "halted" {
    if (view && view.callId !== this.#callId) throw new CallServerFailure("unavailable");
    const previous = this.#state.view;
    if (view && previous) {
      const ranks = { choosing: 0, confirming: 1, locked: 2 } as const;
      // Call and chapter versions can stay constant across setup choices; the durable choice count
      // and phase are the monotonic progress evidence. A stale response must never remove a choice.
      if (
        view.version < previous.version ||
        view.chapterVersion < previous.chapterVersion ||
        view.choices.length < previous.choices.length ||
        ranks[view.phase] < ranks[previous.phase]
      ) {
        return "ignored";
      }
    }
    if (view && this.#role !== null && view.role !== this.#role) {
      this.#halt("authority");
      return "halted";
    }
    if (
      view &&
      this.#authorityRevision !== null &&
      view.authorityRevision !== this.#authorityRevision
    ) {
      // A changed authority revision belongs to a fresh room connection, never this setup.
      this.#halt("authority");
      return "halted";
    }
    if (view) {
      if (this.#role === null) this.#role = view.role;
      if (this.#authorityRevision === null) this.#authorityRevision = view.authorityRevision;
    }
    this.#retry = null;
    this.#patch({
      view,
      status: view ? "ready" : "empty",
      failure: null,
    });
    return "applied";
  }

  async setEnabled(enabled: boolean): Promise<void> {
    if (this.#disposed || enabled === this.#enabled) return;
    this.#enabled = enabled;
    if (!enabled) {
      this.#read += 1;
      this.#pending = null;
      this.#retry = null;
      this.#halted = false;
      this.#reading = false;
      this.#authorityRevision = this.#expectedAuthorityRevision;
      this.#role = this.#expectedRole;
      const { foreground, online, accountChanged } = this.#state;
      this.#state = { ...initialState(online), foreground, accountChanged };
      for (const listener of this.#listeners) listener();
      return;
    }
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.#current() || this.#reading || this.#pending) return;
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
      this.#apply(view);
    } catch (error) {
      if (!this.#current() || token !== this.#read) return;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.accountChanged();
        return;
      }
      if (definitiveFailures.has(reason)) {
        this.#halt(reason);
        return;
      }
      this.#patch({
        status: this.#state.view ? this.#state.status : "error",
        failure: reason,
      });
    } finally {
      this.#reading = false;
    }
  }

  #input(command: "choose", optionId: string): ChapterSetupCommand | null;
  #input(command: "lock"): ChapterSetupCommand | null;
  #input(command: ChapterSetupCommandKind, optionId?: string): ChapterSetupCommand | null {
    const view = this.#state.view;
    if (!view) return null;
    if (command === "choose") {
      if (view.phase !== "choosing" || view.actor !== view.role || !optionId) return null;
      if (!chapterSetupCanChoose(view, optionId)) return null;
    } else if (!chapterSetupCanLock(view)) {
      return null;
    }
    const retry = this.#retry;
    const reuse =
      retry !== null &&
      retry.command === command &&
      retry.expectedCallVersion === view.version &&
      retry.expectedAuthorityRevision === view.authorityRevision &&
      retry.expectedChapterVersion === view.chapterVersion &&
      (command === "lock" || (retry.command === "choose" && retry.optionId === optionId));
    const base = {
      callId: this.#callId,
      participantSid: this.#participantSid,
      expectedCallVersion: view.version,
      expectedAuthorityRevision: view.authorityRevision,
      expectedChapterVersion: view.chapterVersion,
      requestId: reuse ? retry.requestId : this.#uuid(),
    };
    const input: ChapterSetupCommand =
      command === "choose"
        ? { ...base, command: "choose", optionId: optionId as string }
        : { ...base, command: "lock" };
    const parsed = chapterSetupCommandSchema.safeParse(input);
    return parsed.success ? parsed.data : null;
  }

  async #send(input: ChapterSetupCommand): Promise<ChapterSetupView | null> {
    if (!this.#current() || this.#state.pending) return null;
    this.#pending = input;
    this.#read += 1;
    this.#patch({ pending: input.command, commandFailure: null, lastSuccess: null });
    try {
      const next = await this.#transport.command(input);
      if (this.#disposed || this.#pending !== input) return null;
      this.#pending = null;
      if (!this.#current()) return null;
      if (!next) {
        this.#retry = null;
        this.#patch({
          pending: null,
          view: null,
          status: "empty",
          commandFailure: "denied",
        });
        return null;
      }
      const outcome = this.#apply(next);
      if (outcome !== "applied") {
        if (outcome === "ignored") {
          this.#patch({ pending: null, commandFailure: "stale" });
        }
        return null;
      }
      this.#patch({ pending: null, commandFailure: null, lastSuccess: input.command });
      return next;
    } catch (error) {
      if (this.#disposed || this.#pending !== input) return null;
      this.#pending = null;
      const reason = failureReason(error);
      if (reason === "account_changed") {
        this.accountChanged();
        return null;
      }
      if (reason === "unavailable") {
        // Keep the exact request ID so a retry after a lost response cannot create a second choice.
        this.#retry = input;
      } else {
        this.#retry = null;
      }
      if (reason === "authority" || reason === "denied" || reason === "session") {
        this.#halt(reason);
        return null;
      }
      if (reason === "closed") {
        this.#halt(reason);
        return null;
      }
      if (definitiveFailures.has(reason)) {
        this.#patch({
          pending: null,
          view: null,
          status: "error",
          failure: reason,
          commandFailure: reason,
        });
        return null;
      }
      this.#patch({ pending: null, commandFailure: reason });
      return null;
    }
  }

  choose(optionId: string): Promise<ChapterSetupView | null> {
    if (!this.#current() || this.#state.pending) return Promise.resolve(null);
    const input = this.#input("choose", optionId);
    if (!input) {
      this.#patch({ commandFailure: "invalid" });
      return Promise.resolve(null);
    }
    return this.#send(input);
  }

  lock(): Promise<ChapterSetupView | null> {
    if (!this.#current() || this.#state.pending) return Promise.resolve(null);
    const input = this.#input("lock");
    if (!input) {
      this.#patch({ commandFailure: "invalid" });
      return Promise.resolve(null);
    }
    return this.#send(input);
  }

  setForeground(visible: boolean): Promise<void> {
    if (this.#disposed || visible === this.#state.foreground) return Promise.resolve();
    if (!visible) {
      this.#read += 1;
      this.#pending = null;
      this.#retry = null;
      this.#patch({ foreground: false, pending: null });
      return Promise.resolve();
    }
    this.#patch({ foreground: true });
    return this.refresh();
  }

  setOnline(online: boolean): Promise<void> {
    if (this.#disposed || online === this.#state.online) return Promise.resolve();
    if (!online) {
      this.#read += 1;
      this.#pending = null;
      this.#retry = null;
      this.#patch({ online: false, pending: null });
      return Promise.resolve();
    }
    this.#patch({ online: true });
    return this.refresh();
  }

  accountChanged(): void {
    if (this.#disposed || this.#state.accountChanged) return;
    this.#read += 1;
    this.#pending = null;
    this.#retry = null;
    this.#halted = true;
    this.#patch({
      accountChanged: true,
      pending: null,
      commandFailure: null,
      view: null,
      status: "error",
      failure: "account_changed",
    });
  }

  clearFeedback(): void {
    this.#patch({ commandFailure: null, lastSuccess: null, failure: null });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#read += 1;
    this.#pending = null;
    this.#listeners.clear();
  }
}
