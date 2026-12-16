import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chapterSetupCanChoose,
  chapterSetupCanLock,
  chapterSetupCategoryOrder,
  chapterSetupCategoryPrompts,
  chapterSetupChoice,
  chapterSetupFirstBatonRole,
  chapterSetupLeaseMs,
  chapterSetupPendingChoice,
  chapterSetupTurnRole,
  createChapterSetupCoordinator,
  parseChapterSetupRead,
  parseChapterSetupView,
  type ChapterSetupChoice,
  type ChapterSetupCommandRequest,
  type ChapterSetupOption,
  type ChapterSetupRole,
  type ChapterSetupView,
  type ChapterSetupCategory,
} from "./chapterSetup";
import type { CallId } from "./foregroundCalls";

const callId = "call_setup_1" as CallId;
const participantSid = "PA_native_setup_remote";
const chapterVersion = 7;
const continuation = {
  chapterNumber: 2,
  title: "The Moon Garden",
  summary: "A moon cat searched the garden for the last star.",
};

const optionCatalogue: Record<ChapterSetupCategory, ChapterSetupOption[]> = {
  character: [
    { id: "char-moon-cat", label: "A moon cat" },
    { id: "char-rocket-pilot", label: "A rocket pilot" },
  ],
  setting: [
    { id: "set-moon-garden", label: "A moon garden" },
    { id: "set-cloud-sea", label: "A sea of clouds" },
  ],
  problem: [
    { id: "prob-lost-star", label: "The last star is lost" },
    { id: "prob-sleepy-moon", label: "The moon cannot wake up" },
  ],
  tone: [
    { id: "tone-cozy", label: "Cozy and brave" },
    { id: "tone-silly", label: "Silly and bouncy" },
  ],
  visualFormat: [
    { id: "visual-watercolor", label: "Soft watercolor pictures" },
    { id: "visual-cut-paper", label: "Cut-paper pictures" },
  ],
};

const fullChoices: ChapterSetupChoice[] = [
  {
    category: "character",
    optionId: "char-moon-cat",
    label: "A moon cat",
    role: "child",
  },
  {
    category: "setting",
    optionId: "set-moon-garden",
    label: "A moon garden",
    role: "remote",
  },
  {
    category: "problem",
    optionId: "prob-lost-star",
    label: "The last star is lost",
    role: "child",
  },
  {
    category: "tone",
    optionId: "tone-cozy",
    label: "Cozy and brave",
    role: "remote",
  },
  {
    category: "visualFormat",
    optionId: "visual-watercolor",
    label: "Soft watercolor pictures",
    role: "child",
  },
];

function choosingView(
  role: ChapterSetupRole,
  choices: ChapterSetupChoice[] = [],
): ChapterSetupView {
  const index = choices.length;
  const category = chapterSetupCategoryOrder[index] ?? null;
  return {
    callId,
    version: 9,
    authorityRevision: 3,
    chapterVersion,
    role,
    phase: "choosing",
    actor: chapterSetupTurnRole(index),
    category,
    options: category ? optionCatalogue[category] : [],
    choices,
    batonVersion: 0,
  };
}

function confirmingView(role: ChapterSetupRole = "remote"): ChapterSetupView {
  return {
    callId,
    version: 9,
    authorityRevision: 3,
    chapterVersion,
    role,
    phase: "confirming",
    actor: "remote",
    category: null,
    options: [],
    choices: fullChoices,
    batonVersion: 0,
  };
}

function lockedView(role: ChapterSetupRole = "remote"): ChapterSetupView {
  return {
    ...confirmingView(role),
    phase: "locked",
    batonVersion: 1,
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let requestSequence = 0;
function requestId() {
  requestSequence += 1;
  return `11111111-1111-4111-8111-${requestSequence.toString(16).padStart(12, "0")}`;
}

const coordinators: ReturnType<typeof createChapterSetupCoordinator>[] = [];

function setup(
  options: {
    read?: () => Promise<unknown>;
    command?: (request: ChapterSetupCommandRequest) => Promise<unknown>;
    now?: () => number;
    leaseMs?: number;
  } = {},
) {
  requestSequence = 0;
  const transport = {
    read: vi.fn(options.read ?? (async () => choosingView("child"))),
    command: vi.fn(options.command ?? (async () => choosingView("child"))),
  };
  const coordinator = createChapterSetupCoordinator({
    transport,
    newId: requestId,
    now: options.now,
    leaseMs: options.leaseMs,
  });
  coordinators.push(coordinator);
  return { coordinator, transport };
}

async function opened(
  role: ChapterSetupRole,
  options: {
    read?: () => Promise<unknown>;
    command?: (request: ChapterSetupCommandRequest) => Promise<unknown>;
    expectedAuthorityRevision?: number;
    now?: () => number;
    leaseMs?: number;
  } = {},
) {
  const context = setup(options);
  context.coordinator.setEnabled(true);
  await context.coordinator.open({
    callId,
    participantSid,
    role,
    expectedAuthorityRevision: options.expectedAuthorityRevision ?? 3,
  });
  return context;
}

afterEach(() => {
  for (const coordinator of coordinators.splice(0)) coordinator.dispose();
  vi.useRealTimers();
});

describe("chapter setup payload boundary", () => {
  it("accepts the exact server projection in every phase", () => {
    expect(parseChapterSetupView(choosingView("child"))).toEqual(choosingView("child"));
    expect(parseChapterSetupView(choosingView("remote", fullChoices.slice(0, 3)))).toEqual(
      choosingView("remote", fullChoices.slice(0, 3)),
    );
    expect(parseChapterSetupView(confirmingView())).toEqual(confirmingView());
    expect(parseChapterSetupView(lockedView())).toEqual(lockedView());
    expect(parseChapterSetupRead(null)).toEqual({ kind: "unavailable" });
    expect(parseChapterSetupRead(lockedView())).toEqual({
      kind: "available",
      view: lockedView(),
    });
  });

  it("accepts bounded recaps in choosing and confirming without adding a choice", () => {
    const firstChoice = { ...choosingView("child"), continuation };
    expect(parseChapterSetupRead(firstChoice)).toEqual({ kind: "available", view: firstChoice });
    expect(parseChapterSetupView(firstChoice)?.choices).toEqual([]);

    const confirming = {
      ...confirmingView("remote"),
      continuation: {
        chapterNumber: Number.MAX_SAFE_INTEGER,
        title: "T".repeat(64),
        summary: "S".repeat(240),
      },
    };
    expect(parseChapterSetupView(confirming)).toEqual(confirming);
    expect(parseChapterSetupView(choosingView("child"))).not.toHaveProperty("continuation");
    expect(parseChapterSetupView(lockedView())).not.toHaveProperty("continuation");
  });

  it("rejects malformed recaps and any recap in a locked projection", () => {
    const invalid = [
      null,
      undefined,
      [],
      { chapterNumber: 2, title: continuation.title },
      { ...continuation, transcript: "Extra field" },
      { ...continuation, chapterNumber: 1 },
      { ...continuation, chapterNumber: 2.5 },
      { ...continuation, chapterNumber: "2" },
      { ...continuation, chapterNumber: Number.MAX_SAFE_INTEGER + 1 },
      { ...continuation, title: 2 },
      { ...continuation, title: "" },
      { ...continuation, title: "T".repeat(65) },
      { ...continuation, title: "T\u202eitle" },
      { ...continuation, summary: " \t " },
      { ...continuation, summary: "S".repeat(241) },
    ];
    for (const recap of invalid) {
      expect(parseChapterSetupRead({ ...choosingView("child"), continuation: recap })).toEqual({
        kind: "invalid",
      });
    }
    expect(
      parseChapterSetupView({ ...choosingView("child"), continuation, extra: true }),
    ).toBeNull();
    expect(parseChapterSetupView({ ...lockedView(), continuation })).toBeNull();
  });

  it("rejects malformed, contradictory and turn-breaking projections", () => {
    const valid = choosingView("child");
    const corrupt = [
      null,
      [],
      { ...valid, extra: true },
      { ...valid, callId: "" },
      { ...valid, version: 0 },
      { ...valid, authorityRevision: 1.5 },
      { ...valid, chapterVersion: 0 },
      { ...valid, role: "adult" },
      { ...valid, phase: "ready" },
      { ...valid, actor: "remote" },
      { ...valid, category: "setting" },
      { ...valid, batonVersion: 1 },
      { ...valid, options: [{ ...optionCatalogue.character[0], id: "bad id" }] },
      { ...valid, options: [{ ...optionCatalogue.character[0], label: " " }] },
      {
        ...valid,
        options: [{ ...optionCatalogue.character[0], label: "A\u202ecat" }],
      },
      {
        ...valid,
        options: [optionCatalogue.character[0], optionCatalogue.character[0]],
      },
      {
        ...valid,
        options: [{ ...optionCatalogue.character[0], extra: true }],
      },
      {
        ...valid,
        choices: [{ ...fullChoices[0], role: "remote" }],
      },
      {
        ...valid,
        choices: [{ ...fullChoices[0], category: "setting" }],
      },
      {
        ...valid,
        choices: [{ ...fullChoices[0], optionId: "bad option" }],
      },
      {
        ...valid,
        choices: [{ ...fullChoices[0], label: "A\u2028cat" }],
      },
      { ...valid, choices: fullChoices },
      { ...confirmingView(), choices: fullChoices.slice(0, 4) },
      { ...confirmingView(), options: optionCatalogue.tone },
      { ...confirmingView(), category: "tone" },
      { ...confirmingView(), batonVersion: 1 },
      { ...lockedView(), batonVersion: 0 },
      { ...lockedView(), options: optionCatalogue.tone },
      { ...lockedView(), choices: fullChoices.slice(0, 4) },
      { ...valid, authorityRevision: undefined },
      { ...valid, choices: [{ ...fullChoices[0], label: "x".repeat(81) }] },
      { ...valid, options: Array.from({ length: 13 }, () => optionCatalogue.character[0]) },
    ];
    for (const value of corrupt) {
      expect(parseChapterSetupView(value)).toBeNull();
    }
    expect(parseChapterSetupRead(undefined)).toEqual({ kind: "invalid" });
  });

  it("exposes the fixed child-first turn order and helpers", () => {
    expect([0, 1, 2, 3, 4, 5].map(chapterSetupTurnRole)).toEqual([
      "child",
      "remote",
      "child",
      "remote",
      "child",
      "remote",
    ]);
    const confirmed = confirmingView("child");
    expect(chapterSetupChoice(confirmed, "tone")).toEqual(fullChoices[3]);
    expect(chapterSetupChoice(confirmed, "character")?.label).toBe("A moon cat");
    expect(chapterSetupFirstBatonRole(confirmed)).toBeNull();
    expect(chapterSetupFirstBatonRole(lockedView("child"))).toBe("remote");
    expect(chapterSetupPendingChoice(choosingView("child"), "child")).toBe("character");
    expect(
      chapterSetupPendingChoice(choosingView("remote", fullChoices.slice(0, 1)), "child"),
    ).toBe(null);
    expect(chapterSetupCategoryPrompts.visualFormat).toContain("pictures");
  });
});

describe("chapter setup coordinator", () => {
  it("applies the recap in an authorized choice response and drops it on lock", async () => {
    const fourChoices = {
      ...choosingView("child", fullChoices.slice(0, 4)),
      continuation,
    };
    const confirmedChild = { ...confirmingView("child"), continuation };
    const child = await opened("child", { read: async () => fourChoices });
    child.transport.command.mockResolvedValueOnce(confirmedChild);
    expect(await child.coordinator.choose("visual-watercolor")).toEqual({
      kind: "applied",
      view: confirmedChild,
    });
    expect(child.coordinator.getState().access).toEqual({
      kind: "available",
      view: confirmedChild,
    });

    const remote = await opened("remote", {
      read: async () => ({ ...confirmingView(), continuation }),
    });
    remote.transport.command.mockResolvedValueOnce(lockedView());
    expect(await remote.coordinator.lock()).toEqual({ kind: "applied", view: lockedView() });
    expect(remote.coordinator.getState().access).toEqual({ kind: "available", view: lockedView() });
  });

  it("sends the child's first choice with the exact call, chapter and request envelope", async () => {
    const advanced = choosingView("child", [fullChoices[0]]);
    const context = await opened("child", {
      command: async () => advanced,
    });
    expect(context.coordinator.getState().access).toEqual({
      kind: "available",
      view: choosingView("child"),
    });
    const state = context.coordinator.getState();
    expect(chapterSetupCanChoose(state, "char-moon-cat", 1_000)).toBe(true);
    expect(chapterSetupCanChoose(state, "char-rocket-pilot", 1_000)).toBe(true);
    expect(chapterSetupCanChoose(state, "not-in-catalogue", 1_000)).toBe(false);
    expect(chapterSetupCanChoose(state, "char-moon-cat", Date.now() + 60_000)).toBe(false);

    const outcome = await context.coordinator.choose("char-moon-cat");

    expect(outcome).toEqual({ kind: "applied", view: advanced });
    expect(context.transport.command).toHaveBeenCalledWith({
      callId,
      participantSid,
      expectedCallVersion: 9,
      expectedAuthorityRevision: 3,
      expectedChapterVersion: chapterVersion,
      requestId: "11111111-1111-4111-8111-000000000001",
      command: "choose",
      optionId: "char-moon-cat",
    });
    expect(context.coordinator.getState()).toMatchObject({
      pending: null,
      failure: null,
      fresh: true,
      access: { kind: "available", view: advanced },
      notice: { kind: "info" },
    });
    expect(context.coordinator.getState().notice?.message).toContain(
      "Waiting for the other grown-up",
    );
  });

  it("only permits the actor to choose and only the remote adult to lock", async () => {
    const childWaiting = choosingView("child", fullChoices.slice(0, 1)); // remote's turn
    const childContext = await opened("child", {
      read: async () => childWaiting,
    });
    expect(chapterSetupCanChoose(childContext.coordinator.getState(), "set-moon-garden")).toBe(
      false,
    );
    expect(await childContext.coordinator.choose("set-moon-garden")).toEqual({
      kind: "blocked",
      reason: "not_permitted",
    });
    expect(childContext.transport.command).not.toHaveBeenCalled();

    const remoteConfirming = await opened("remote", {
      read: async () => confirmingView("remote"),
    });
    expect(chapterSetupCanLock(remoteConfirming.coordinator.getState(), 1_000)).toBe(true);
    remoteConfirming.transport.command.mockResolvedValueOnce(lockedView("remote"));
    const locked = await remoteConfirming.coordinator.lock();
    expect(locked).toEqual({ kind: "applied", view: lockedView("remote") });
    expect(remoteConfirming.transport.command).toHaveBeenCalledWith({
      callId,
      participantSid,
      expectedCallVersion: 9,
      expectedAuthorityRevision: 3,
      expectedChapterVersion: chapterVersion,
      requestId: "11111111-1111-4111-8111-000000000001",
      command: "lock",
    });
    expect(remoteConfirming.coordinator.getState().notice?.message).toContain(
      "first storytelling turn",
    );

    const childConfirming = await opened("child", {
      read: async () => confirmingView("child"),
    });
    expect(chapterSetupCanLock(childConfirming.coordinator.getState(), 1_000)).toBe(false);
    expect(await childConfirming.coordinator.lock()).toEqual({
      kind: "blocked",
      reason: "not_permitted",
    });
    expect(childConfirming.transport.command).not.toHaveBeenCalled();
  });

  it("reuses one idempotency key after a lost response and starts a new one for a new option", async () => {
    const command = vi
      .fn<(request: ChapterSetupCommandRequest) => Promise<unknown>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(choosingView("child", [fullChoices[0]]));
    const context = await opened("child", { command });

    expect(await context.coordinator.choose("char-moon-cat")).toMatchObject({
      kind: "failed",
      code: null,
    });
    expect(context.coordinator.getState().notice?.kind).toBe("error");
    expect(await context.coordinator.choose("char-rocket-pilot")).toMatchObject({
      kind: "failed",
      code: null,
    });
    expect(command.mock.calls[0][0].requestId).not.toBe(command.mock.calls[1][0].requestId);
    const retried = await context.coordinator.choose("char-rocket-pilot");
    expect(retried).toMatchObject({ kind: "applied" });
    expect(command.mock.calls[1][0].requestId).toBe(command.mock.calls[2][0].requestId);
  });

  it("blocks duplicate taps while a command is in flight", async () => {
    const pendingCommand = deferred<unknown>();
    const context = await opened("child", {
      command: () => pendingCommand.promise,
    });
    const first = context.coordinator.choose("char-moon-cat");
    expect(await context.coordinator.choose("char-rocket-pilot")).toEqual({
      kind: "blocked",
      reason: "busy",
    });
    expect(context.coordinator.getState().pending).toBe("choose");
    pendingCommand.resolve(choosingView("child", [fullChoices[0]]));
    expect(await first).toMatchObject({ kind: "applied" });
    expect(context.transport.command).toHaveBeenCalledTimes(1);
  });

  it("does not commit a choice returned after this phone is disabled", async () => {
    const pendingCommand = deferred<unknown>();
    const context = await opened("child", {
      command: () => pendingCommand.promise,
    });
    const choosing = context.coordinator.choose("char-moon-cat");
    await Promise.resolve();
    context.coordinator.setEnabled(false);
    pendingCommand.resolve({ ...choosingView("child", [fullChoices[0]]), continuation });
    expect(await choosing).toEqual({ kind: "stale" });
    const state = context.coordinator.getState();
    expect(state.access).toEqual({ kind: "idle" });
    expect(state.pending).toBeNull();
    expect(state.notice?.kind).toBe("info");
  });

  it("ignores a read that resolves after a participant replacement", async () => {
    const context = await opened("child");
    const staleRead = deferred<unknown>();
    context.transport.read.mockImplementationOnce(() => staleRead.promise);
    const refreshing = context.coordinator.refresh();
    const replaced = context.coordinator.open({
      callId,
      participantSid: "PA_native_setup_child_replacement",
      role: "child",
      expectedAuthorityRevision: 3,
    });
    staleRead.resolve({ ...choosingView("child"), continuation });
    expect(await refreshing).toEqual({ kind: "stale" });
    expect(await replaced).toMatchObject({ kind: "applied" });
    expect(context.coordinator.getState().participantSid).toBe("PA_native_setup_child_replacement");
    expect(context.coordinator.getState().access).toEqual({
      kind: "available",
      view: choosingView("child"),
    });
  });

  it("treats null as unavailable and never leaves a stale choice on screen", async () => {
    const context = await opened("child", {
      read: async () => null,
    });
    const state = context.coordinator.getState();
    expect(state.access).toEqual({ kind: "unavailable" });
    expect(state.fresh).toBe(false);
    expect(await context.coordinator.choose("char-moon-cat")).toEqual({
      kind: "blocked",
      reason: "not_ready",
    });
    expect(context.transport.command).not.toHaveBeenCalled();
  });

  it("clears choices on a denied read and recovers only through a fresh read", async () => {
    const context = await opened("child", {
      read: async () => {
        throw new ConvexError({ code: "chapter_setup_denied" });
      },
    });
    expect(context.coordinator.getState().access.kind).toBe("denied");
    context.transport.read.mockResolvedValueOnce(choosingView("child"));
    expect(await context.coordinator.refresh()).toMatchObject({ kind: "applied" });
    expect(context.coordinator.getState().access.kind).toBe("available");
    expect(chapterSetupCanChoose(context.coordinator.getState(), "char-moon-cat", 1_000)).toBe(
      true,
    );
  });

  it("fails closed on an unverifiable projection and recovers after a correct read", async () => {
    const continuedView = { ...choosingView("child"), continuation };
    const context = await opened("child", { read: async () => continuedView });
    context.transport.read.mockResolvedValueOnce({
      ...continuedView,
      continuation: { ...continuation, summary: " " },
    });
    expect(await context.coordinator.refresh()).toMatchObject({ kind: "failed" });
    expect(context.coordinator.getState().access.kind).toBe("error");
    expect(context.coordinator.getState().notice?.kind).toBe("error");
    context.transport.read.mockResolvedValueOnce(choosingView("child"));
    expect(await context.coordinator.refresh()).toMatchObject({ kind: "applied" });
    expect(context.coordinator.getState().access.kind).toBe("available");
  });

  it("rejects a projection from another authority or role and keeps the old view cleared", async () => {
    const context = await opened("child");
    context.transport.read.mockResolvedValueOnce({
      ...choosingView("child"),
      authorityRevision: 4,
    });
    const changed = await context.coordinator.refresh();
    expect(changed).toMatchObject({ kind: "failed" });
    expect(context.coordinator.getState().access.kind).toBe("error");
    expect(context.coordinator.getState().notice?.message).toContain("changed");

    const replacement = await opened("remote", {
      read: async () => choosingView("remote"),
    });
    replacement.transport.read.mockResolvedValueOnce(choosingView("child"));
    expect(await replacement.coordinator.refresh()).toMatchObject({ kind: "failed" });
    expect(replacement.coordinator.getState().access.kind).toBe("error");
  });

  it("rejects a stale read that removes or rewrites an earlier choice", async () => {
    const context = await opened("child", {
      read: async () => choosingView("remote", fullChoices.slice(0, 3)),
    });
    for (const corrupt of [
      choosingView("remote", fullChoices.slice(0, 2)),
      choosingView("remote", [
        { ...fullChoices[0], optionId: "char-rocket-pilot", label: "A rocket pilot" },
        ...fullChoices.slice(1, 3),
      ]),
      {
        ...choosingView("remote", fullChoices.slice(0, 3)),
        chapterVersion: chapterVersion - 1,
      },
      {
        ...confirmingView("remote"),
        phase: "choosing" as const,
        category: null,
      },
      {
        ...lockedView("remote"),
        phase: "confirming" as const,
        batonVersion: 0,
      },
    ]) {
      context.transport.read.mockResolvedValueOnce(corrupt);
      expect(await context.coordinator.refresh()).toMatchObject({ kind: "failed" });
      expect(context.coordinator.getState().access.kind).toBe("error");
      // Recover to the canonical projection for the next corruption case.
      context.transport.read.mockResolvedValueOnce(choosingView("remote", fullChoices.slice(0, 3)));
      await context.coordinator.refresh();
    }
  });

  it("clears the five choices when authority is revoked during a command", async () => {
    const context = await opened("child");
    context.transport.command.mockRejectedValueOnce(
      new ConvexError({ code: "chapter_setup_denied" }),
    );

    expect(await context.coordinator.choose("char-moon-cat")).toMatchObject({
      kind: "failed",
      code: "chapter_setup_denied",
    });
    expect(context.coordinator.getState().access).toMatchObject({ kind: "denied" });
    expect(context.coordinator.getState().fresh).toBe(false);
    expect(await context.coordinator.choose("char-moon-cat")).toEqual({
      kind: "blocked",
      reason: "not_ready",
    });
    expect(context.transport.command).toHaveBeenCalledTimes(1);
  });

  it("refreshes after a server refusal instead of keeping an optimistic choice", async () => {
    const refused = await opened("child", {
      command: async () => null,
    });
    refused.transport.read.mockResolvedValueOnce(choosingView("child"));
    expect(await refused.coordinator.choose("char-moon-cat")).toEqual({
      kind: "blocked",
      reason: "not_permitted",
    });
    expect(refused.coordinator.getState().access).toEqual({
      kind: "available",
      view: choosingView("child"),
    });
    expect(refused.coordinator.getState().notice?.message).toContain("not accepted");
    expect(refused.transport.read).toHaveBeenCalledTimes(2);
  });

  it("requires a fresh read before a command and refuses after the lease lapses", async () => {
    vi.useFakeTimers();
    let clock = 1_000;
    const context = await opened("child", {
      now: () => clock,
      leaseMs: chapterSetupLeaseMs,
    });
    expect(chapterSetupCanChoose(context.coordinator.getState(), "char-moon-cat", clock)).toBe(
      true,
    );

    clock += chapterSetupLeaseMs;
    await vi.advanceTimersByTimeAsync(chapterSetupLeaseMs);
    expect(context.coordinator.getState().fresh).toBe(false);
    expect(chapterSetupCanChoose(context.coordinator.getState(), "char-moon-cat", clock)).toBe(
      false,
    );
    expect(await context.coordinator.choose("char-moon-cat")).toEqual({
      kind: "blocked",
      reason: "expired",
    });
    expect(context.transport.command).not.toHaveBeenCalled();

    context.transport.read.mockResolvedValueOnce(choosingView("child"));
    await context.coordinator.refresh();
    expect(chapterSetupCanChoose(context.coordinator.getState(), "char-moon-cat", clock)).toBe(
      true,
    );
  });

  it("clears focused choices when the app backgrounds and requires a new read", async () => {
    const context = await opened("child");
    context.coordinator.setForeground(false);
    expect(context.coordinator.getState()).toMatchObject({
      foreground: false,
      access: { kind: "idle" },
      fresh: false,
    });
    expect(await context.coordinator.choose("char-moon-cat")).toEqual({
      kind: "blocked",
      reason: "not_foreground",
    });
    context.transport.read.mockResolvedValueOnce(choosingView("child"));
    await context.coordinator.setForeground(true);
    expect(context.coordinator.getState().access.kind).toBe("available");
  });

  it("reopens on a fresh authority revision and clears the previous five choices", async () => {
    const context = await opened("child", {
      read: async () => lockedView("child"),
    });
    expect(context.coordinator.getState().access).toMatchObject({ kind: "available" });
    const authorityRead = deferred<unknown>();
    context.transport.read.mockImplementationOnce(() => authorityRead.promise);
    const resumed = context.coordinator.setAuthorityRevision(4);
    expect(["idle", "loading"]).toContain(context.coordinator.getState().access.kind);
    authorityRead.resolve({ ...lockedView("child"), authorityRevision: 4 });
    expect(await resumed).toMatchObject({ kind: "applied" });
    expect(context.coordinator.getState().expectedAuthorityRevision).toBe(4);
    expect(context.coordinator.getState().access).toMatchObject({
      kind: "available",
      view: { authorityRevision: 4 },
    });
  });

  it("never exposes a command or token after dispose", async () => {
    const context = await opened("child");
    context.coordinator.dispose();
    expect(await context.coordinator.choose("char-moon-cat")).toEqual({ kind: "stale" });
    expect(await context.coordinator.refresh()).toEqual({ kind: "stale" });
    expect(context.transport.command).not.toHaveBeenCalled();
  });
});
