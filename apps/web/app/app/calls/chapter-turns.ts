import { z } from "zod";
import { chapterSetupBindingSchema, chapterSetupRoleSchema } from "./chapter-setup";
import { expectedVersionSchema, failureReason, opaqueIdSchema, requestIdSchema } from "./model";
import type { CallFailure } from "./model";

export const chapterTurnsBindingSchema = chapterSetupBindingSchema;
export type ChapterTurnsBinding = z.infer<typeof chapterTurnsBindingSchema>;

export const chapterTurnCommandSchema = chapterTurnsBindingSchema
  .extend({
    expectedCallVersion: expectedVersionSchema,
    expectedAuthorityRevision: expectedVersionSchema,
    expectedChapterVersion: expectedVersionSchema,
    expectedBatonVersion: expectedVersionSchema,
    requestId: requestIdSchema,
    command: z.enum(["start", "cancel", "submit", "pass", "continue", "pause", "ending", "end"]),
  })
  .strict();

const timestamp = z.number().int().safe().nonnegative();

export const chapterTurnsViewSchema = z
  .object({
    callId: opaqueIdSchema,
    version: expectedVersionSchema,
    authorityRevision: expectedVersionSchema,
    chapterVersion: expectedVersionSchema,
    role: chapterSetupRoleSchema,
    holder: chapterSetupRoleSchema,
    batonVersion: expectedVersionSchema,
    phase: z.enum(["open", "capturing", "processing", "checkpoint", "locked"]),
    serverNow: timestamp,
    expiresAt: timestamp.nullable(),
    checkpointAt: timestamp.nullable(),
    hardEndAt: timestamp,
    scene: z
      .object({
        version: expectedVersionSchema,
        art: z.enum(["garden", "ocean", "stars"]),
        caption: z
          .string()
          .min(1)
          .max(600)
          .refine((caption) => caption.trim().length > 0),
        fallback: z.boolean(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine((view) => view.phase !== "checkpoint" || view.expiresAt === null);

export type ChapterTurnCommand = z.infer<typeof chapterTurnCommandSchema>;
export type ChapterTurnAction = ChapterTurnCommand["command"];
export type ChapterTurnsView = z.infer<typeof chapterTurnsViewSchema>;
type TurnVersions = Pick<ChapterTurnsView, "version" | "chapterVersion" | "batonVersion">;
type TurnBaseline = TurnVersions & Pick<ChapterTurnsView, "authorityRevision" | "role">;

type ChapterTurnsTransport = {
  read(input: ChapterTurnsBinding): Promise<ChapterTurnsView | null>;
  command(input: ChapterTurnCommand): Promise<ChapterTurnsView | null>;
};

export type ChapterTurnsState = {
  status: "loading" | "ready" | "empty" | "denied" | "error";
  view: ChapterTurnsView | null;
  deadline: number | null;
  pending: ChapterTurnAction | null;
  retry: ChapterTurnAction | null;
};

const initialState: ChapterTurnsState = {
  status: "loading",
  view: null,
  deadline: null,
  pending: null,
  retry: null,
};

const authorityFailures = new Set<CallFailure>([
  "account_changed",
  "authority",
  "closed",
  "denied",
  "device",
  "session",
]);

export function turnDeadline(view: ChapterTurnsView) {
  switch (view.phase) {
    case "open":
    case "capturing":
      return Math.min(
        view.expiresAt ?? view.hardEndAt,
        view.checkpointAt ?? view.hardEndAt,
        view.hardEndAt,
      );
    case "checkpoint":
      return view.hardEndAt;
    case "processing":
    case "locked":
      return null;
  }
}

export function turnSecondsRemaining(deadline: number | null, now: number) {
  return deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1_000));
}

export function chapterTurnActions(
  view: ChapterTurnsView,
  deadline: number | null,
  now: number,
): ChapterTurnAction[] {
  if (deadline === null || now >= deadline) return [];
  if (view.phase === "checkpoint") {
    return view.role === "remote" ? ["continue", "pause", "ending", "end"] : [];
  }
  if (view.role !== view.holder) return [];
  switch (view.phase) {
    case "open":
      return ["start", "pass"];
    case "capturing":
      return ["submit", "cancel"];
    case "processing":
    case "locked":
      return [];
  }
}

function isOlder(next: TurnVersions, baseline: TurnVersions) {
  return (
    next.version < baseline.version ||
    next.chapterVersion < baseline.chapterVersion ||
    next.batonVersion < baseline.batonVersion
  );
}

/** Owns one foreground connection's server projections and exact-command retries. */
export class ChapterTurnsController {
  #state = initialState;
  #listeners = new Set<() => void>();
  #enabled = false;
  #authorityLost = false;
  #reading: object | null = null;
  #pending: ChapterTurnCommand | null = null;
  #retry: ChapterTurnCommand | null = null;
  #latest:
    | (TurnVersions &
        Pick<ChapterTurnsView, "holder" | "phase" | "serverNow"> & {
          sceneVersion: number;
        })
    | null = null;
  #deadlines = new Map<number, number>();

  constructor(
    private readonly binding: ChapterTurnsBinding,
    private readonly baseline: TurnBaseline,
    private readonly transport: ChapterTurnsTransport,
    private readonly isConnectionCurrent: () => boolean,
    private readonly now = () => performance.now(),
    private readonly uuid = () => crypto.randomUUID(),
  ) {}

  readonly getState = () => this.#state;
  readonly subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  #patch(update: Partial<ChapterTurnsState>) {
    this.#state = { ...this.#state, ...update };
    for (const listener of this.#listeners) listener();
  }

  #current() {
    return this.#enabled && !this.#authorityLost && this.isConnectionCurrent();
  }

  #clear(status: "empty" | "denied" | "error", retry: ChapterTurnCommand | null = null) {
    this.#retry = retry;
    this.#patch({
      status,
      view: null,
      deadline: null,
      pending: null,
      retry: retry?.command ?? null,
    });
  }

  #loseAuthority() {
    this.#authorityLost = true;
    this.#clear("denied");
  }

  #apply(view: ChapterTurnsView | null, startedAt: number) {
    if (view === null) {
      this.#clear(this.#latest || this.#state.status === "denied" ? "denied" : "empty");
      return;
    }
    const baseline = this.baseline;
    // Closing the chapter revokes live authority and returns the committed lock in one response.
    const terminalSuccessor =
      view.phase === "locked" &&
      view.authorityRevision === baseline.authorityRevision + 1 &&
      view.version > baseline.version &&
      view.chapterVersion > baseline.chapterVersion &&
      view.batonVersion > baseline.batonVersion;
    if (
      view.callId !== this.binding.callId ||
      (view.authorityRevision !== baseline.authorityRevision && !terminalSuccessor) ||
      view.role !== baseline.role
    ) {
      this.#loseAuthority();
      return;
    }
    const sceneVersion = view.scene?.version ?? 0;
    const latest = this.#latest;
    if (
      isOlder(view, baseline) ||
      (latest &&
        (isOlder(view, latest) ||
          view.serverNow < latest.serverNow ||
          sceneVersion < latest.sceneVersion ||
          (view.batonVersion === latest.batonVersion &&
            (view.holder !== latest.holder || view.phase !== latest.phase))))
    ) {
      this.#patch({ pending: null, retry: this.#retry?.command ?? null });
      return;
    }
    this.#latest = {
      version: view.version,
      chapterVersion: view.chapterVersion,
      batonVersion: view.batonVersion,
      holder: view.holder,
      phase: view.phase,
      serverNow: view.serverNow,
      sceneVersion,
    };
    const retry = this.#retry;
    if (
      retry &&
      (view.version !== retry.expectedCallVersion ||
        view.chapterVersion !== retry.expectedChapterVersion ||
        view.batonVersion !== retry.expectedBatonVersion)
    ) {
      // A newer server projection resolves the old version. A future action needs a new ID.
      this.#retry = null;
    }
    const serverDeadline = turnDeadline(view);
    let deadline = null;
    if (serverDeadline !== null) {
      // Charge request latency against the budget and keep the earliest anchor for this deadline.
      const estimated = startedAt + (serverDeadline - view.serverNow);
      deadline = Math.min(this.#deadlines.get(serverDeadline) ?? estimated, estimated);
      this.#deadlines.set(serverDeadline, deadline);
    }
    this.#patch({
      status: "ready",
      view,
      deadline,
      pending: null,
      retry: this.#retry?.command ?? null,
    });
  }

  setEnabled(enabled: boolean) {
    if (this.#enabled === enabled) return Promise.resolve();
    this.#enabled = enabled;
    if (enabled) return this.refresh();
    this.#reading = null;
    this.#pending = null;
    this.#retry = null;
    this.#patch(initialState);
    return Promise.resolve();
  }

  async refresh() {
    if (!this.#current() || this.#reading || this.#pending) return;
    const read = {};
    this.#reading = read;
    const startedAt = this.now();
    try {
      const view = await this.transport.read(this.binding);
      if (this.#reading === read && this.#current()) this.#apply(view, startedAt);
    } catch (error) {
      if (this.#reading === read && this.#current()) {
        if (authorityFailures.has(failureReason(error))) this.#loseAuthority();
        else this.#clear("error", this.#retry);
      }
    } finally {
      if (this.#reading === read) this.#reading = null;
    }
  }

  act(command: ChapterTurnAction) {
    const { view, deadline } = this.#state;
    if (!this.#current() || this.#pending || this.#retry || !view) return;
    if (!chapterTurnActions(view, deadline, this.now()).includes(command)) return;
    return this.#send({
      ...this.binding,
      expectedCallVersion: view.version,
      expectedAuthorityRevision: view.authorityRevision,
      expectedChapterVersion: view.chapterVersion,
      expectedBatonVersion: view.batonVersion,
      requestId: this.uuid(),
      command,
    });
  }

  retry() {
    if (this.#current() && !this.#pending && this.#retry) return this.#send(this.#retry);
  }

  async #send(input: ChapterTurnCommand) {
    this.#reading = null;
    this.#pending = input;
    this.#patch({ pending: input.command });
    const startedAt = this.now();
    try {
      const view = await this.transport.command(input);
      if (this.#pending !== input || !this.#current()) return;
      this.#retry = null;
      this.#apply(view, startedAt);
    } catch (error) {
      if (this.#pending !== input || !this.#current()) return;
      const reason = failureReason(error);
      if (authorityFailures.has(reason)) this.#loseAuthority();
      else this.#clear("error", reason === "unavailable" || reason === "offline" ? input : null);
    } finally {
      if (this.#pending === input) this.#pending = null;
    }
  }
}
