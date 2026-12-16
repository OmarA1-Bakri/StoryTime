import { z } from "zod";
import { createCallRequestId, type CallId } from "./foregroundCalls";

const version = z.number().int().positive().safe();
const role = z.enum(["remote", "child"]);
const sceneSchema = z
  .object({
    version,
    art: z.enum(["garden", "ocean", "stars"]),
    caption: z
      .string()
      .trim()
      .min(1)
      .max(600)
      .refine((text) => !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)),
    fallback: z.boolean(),
  })
  .strict();

const viewSchema = z
  .object({
    callId: z.custom<CallId>((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,256}$/.test(id)),
    version,
    authorityRevision: version,
    chapterVersion: version,
    role,
    holder: role,
    batonVersion: version,
    phase: z.enum(["open", "capturing", "processing", "checkpoint", "locked"]),
    serverNow: version,
    expiresAt: version.nullable(),
    checkpointAt: version.nullable(),
    hardEndAt: version,
    scene: sceneSchema.nullable(),
  })
  .strict()
  .refine(
    ({ phase, expiresAt, checkpointAt, hardEndAt }) =>
      (phase === "capturing" ? expiresAt !== null : phase !== "checkpoint" || expiresAt === null) &&
      (checkpointAt === null || checkpointAt <= hardEndAt),
  );

export type ChapterTurnView = z.infer<typeof viewSchema>;
export type ChapterTurnArt = z.infer<typeof sceneSchema>["art"];
export type ChapterTurnCommand =
  "start" | "cancel" | "submit" | "pass" | "continue" | "pause" | "ending" | "end";
export type ChapterTurnAddress = { callId: CallId; participantSid: string };
export type ChapterTurnRequest = ChapterTurnAddress & {
  expectedCallVersion: number;
  expectedAuthorityRevision: number;
  expectedChapterVersion: number;
  expectedBatonVersion: number;
  requestId: string;
  command: ChapterTurnCommand;
};

type TurnTiming = {
  expiresAt: number | null;
  checkpointAt: number | null;
  hardEndAt: number;
};

type TurnAccess =
  | { kind: "loading" | "denied" | "error" }
  | { kind: "ready"; view: ChapterTurnView; timing: TurnTiming };

export type ChapterTurnsState = {
  access: TurnAccess;
  pending: ChapterTurnCommand | null;
  retry: ChapterTurnCommand | null;
};

export function chapterTurnActions(
  view: ChapterTurnView,
  timing: TurnTiming,
  now: number,
): ChapterTurnCommand[] {
  if (now >= timing.hardEndAt) return [];
  if (view.phase === "checkpoint") {
    return view.role === "remote" ? ["continue", "pause", "ending", "end"] : [];
  }
  if (
    view.role !== view.holder ||
    now >= Math.min(timing.expiresAt ?? Infinity, timing.checkpointAt ?? Infinity)
  ) {
    return [];
  }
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

export function chapterTurnSecondsLeft(timing: TurnTiming, now: number) {
  if (timing.expiresAt === null) return null;
  const end = Math.min(timing.expiresAt, timing.checkpointAt ?? Infinity, timing.hardEndAt);
  return Math.max(0, Math.ceil((end - now) / 1_000));
}

export function chapterTurnNow() {
  return performance.now();
}

const turnRequestTimeoutMs = 6_000;

async function requestWhileActive<T>(
  session: AbortSignal,
  perform: (signal: AbortSignal) => Promise<T>,
) {
  if (session.aborted) throw new Error("Chapter request interrupted");
  const request = new AbortController();
  const stop = () => request.abort();
  session.addEventListener("abort", stop);
  const timeout = setTimeout(stop, turnRequestTimeoutMs);
  const interrupted = new Promise<never>((_, reject) => {
    request.signal.addEventListener("abort", () =>
      reject(new Error("Chapter request interrupted")),
    );
  });
  try {
    return await Promise.race([interrupted, perform(request.signal)]);
  } finally {
    clearTimeout(timeout);
    session.removeEventListener("abort", stop);
  }
}

export function createChapterTurnsCoordinator({
  address,
  role: expectedRole,
  authorityRevision,
  lockedChapterVersion,
  read,
  command,
  now = chapterTurnNow,
  newId = createCallRequestId,
}: {
  address: ChapterTurnAddress;
  role: ChapterTurnView["role"];
  authorityRevision: number;
  lockedChapterVersion: number;
  read: (address: ChapterTurnAddress, signal: AbortSignal) => Promise<unknown>;
  command: (request: ChapterTurnRequest, signal: AbortSignal) => Promise<unknown>;
  now?: () => number;
  newId?: () => string;
}) {
  const initial: ChapterTurnsState = { access: { kind: "loading" }, pending: null, retry: null };
  const listeners = new Set<() => void>();
  let state = initial;
  let session: AbortController | null = null;
  let reading: Promise<void> | null = null;
  let inFlight: ChapterTurnRequest | null = null;
  let retry: ChapterTurnRequest | null = null;
  let accessGeneration = 0;
  let sequence = 0;
  let observedRequest = 0;
  // Timing and ordering survive transient failures, without retaining story content.
  let seen = { version: 0, chapter: lockedChapterVersion, baton: 0, scene: 0, serverNow: 0 };
  let deadlines: TurnTiming | null = null;
  let timing: TurnTiming | null = null;

  function update(patch: Partial<ChapterTurnsState>) {
    state = { ...state, ...patch };
    for (const notify of listeners) notify();
  }

  function clear(kind: "denied" | "error") {
    accessGeneration += 1;
    inFlight = null;
    retry = null;
    update({ access: { kind }, pending: null, retry: null });
  }

  function observe(raw: unknown, startedAt: number, order: number) {
    if (raw === null) return clear("denied");
    const parsed = viewSchema.safeParse(raw);
    if (!parsed.success) {
      if (order >= observedRequest) clear("error");
      return;
    }
    const view = parsed.data;
    if (
      view.callId !== address.callId ||
      view.role !== expectedRole ||
      view.authorityRevision !== authorityRevision
    ) {
      return clear("denied");
    }
    const sceneVersion = view.scene?.version ?? 0;
    if (
      view.version < seen.version ||
      view.chapterVersion < seen.chapter ||
      view.batonVersion < seen.baton ||
      sceneVersion < seen.scene
    ) {
      return;
    }
    const sameVersion =
      view.version === seen.version &&
      view.chapterVersion === seen.chapter &&
      view.batonVersion === seen.baton &&
      sceneVersion === seen.scene;
    if (sameVersion && (order < observedRequest || view.serverNow < seen.serverNow)) return;

    const previous = state.access.kind === "ready" ? state.access.view : null;
    if (
      previous?.batonVersion === view.batonVersion &&
      (previous.holder !== view.holder || previous.phase !== view.phase)
    ) {
      return clear("error");
    }
    const scene =
      previous?.scene?.version === view.scene?.version ? (previous?.scene ?? null) : view.scene;
    // Using request start also accounts conservatively for transport delay.
    function anchor(key: keyof TurnTiming, deadline: number) {
      const estimate = startedAt + (deadline - view.serverNow);
      const prior = timing?.[key];
      return deadlines?.[key] === deadline && prior != null ? Math.min(prior, estimate) : estimate;
    }

    timing = {
      expiresAt: view.expiresAt === null ? null : anchor("expiresAt", view.expiresAt),
      checkpointAt: view.checkpointAt === null ? null : anchor("checkpointAt", view.checkpointAt),
      hardEndAt: anchor("hardEndAt", view.hardEndAt),
    };
    deadlines = {
      expiresAt: view.expiresAt,
      checkpointAt: view.checkpointAt,
      hardEndAt: view.hardEndAt,
    };
    observedRequest = Math.max(observedRequest, order);
    seen = {
      version: view.version,
      chapter: view.chapterVersion,
      baton: view.batonVersion,
      scene: scene?.version ?? seen.scene,
      serverNow: view.serverNow,
    };
    if (retry && !sameVersions(retry, view)) retry = null;
    update({
      access: { kind: "ready", view: { ...view, scene }, timing },
      retry: retry?.command ?? null,
    });
  }

  function refresh() {
    if (!session) return;
    if (reading) return reading;
    const current = session;
    const generation = accessGeneration;
    const startedAt = now();
    const order = ++sequence;
    reading = Promise.resolve().then(async () => {
      try {
        if (session !== current) return;
        const raw = await requestWhileActive(current.signal, (signal) => read(address, signal));
        if (session === current && accessGeneration === generation) observe(raw, startedAt, order);
      } catch {
        if (session === current && accessGeneration === generation && order >= observedRequest)
          update({ access: { kind: "error" } });
      } finally {
        if (session === current) reading = null;
      }
    });
    return reading;
  }

  async function send(action: ChapterTurnCommand) {
    const current = session;
    const access = state.access;
    if (
      !current ||
      access.kind !== "ready" ||
      inFlight ||
      (retry && retry.command !== action) ||
      !chapterTurnActions(access.view, access.timing, now()).includes(action)
    ) {
      return;
    }

    const { view } = access;
    const request = retry ?? {
      ...address,
      expectedCallVersion: view.version,
      expectedAuthorityRevision: view.authorityRevision,
      expectedChapterVersion: view.chapterVersion,
      expectedBatonVersion: view.batonVersion,
      requestId: newId(),
      command: action,
    };
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        request.requestId,
      )
    ) {
      update({ access: { kind: "error" } });
      return;
    }
    inFlight = request;
    retry = null;
    update({ pending: action, retry: null });
    try {
      const startedAt = now();
      const order = ++sequence;
      const raw = await requestWhileActive(current.signal, (signal) => command(request, signal));
      if (session === current && inFlight === request) observe(raw, startedAt, order);
    } catch {
      if (session !== current || inFlight !== request) return;
      const latest = state.access.kind === "ready" ? state.access.view : null;
      if (!latest || sameVersions(request, latest)) retry = request;
    } finally {
      if (session === current && inFlight === request) {
        inFlight = null;
        update({ pending: null, retry: retry?.command ?? null });
      }
    }
  }

  return {
    getState: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    open() {
      if (session) return refresh();
      session = new AbortController();
      return refresh();
    },
    close() {
      session?.abort();
      session = null;
      reading = null;
      retry = null;
      inFlight = null;
      update(initial);
    },
    refresh,
    send,
  };
}

function sameVersions(request: ChapterTurnRequest, view: ChapterTurnView) {
  return (
    request.expectedCallVersion === view.version &&
    request.expectedAuthorityRevision === view.authorityRevision &&
    request.expectedChapterVersion === view.chapterVersion &&
    request.expectedBatonVersion === view.batonVersion
  );
}
