import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import {
  chapterBoundaryAssistiveText,
  chapterBoundaryBothAcknowledged,
  chapterBoundaryCanAcknowledge,
  chapterBoundaryCanBegin,
  chapterBoundaryCanCancel,
  chapterBoundaryCancelledMessage,
  chapterBoundaryExpired,
  chapterBoundaryNoticeSentences,
  chapterBoundaryUnavailableMessage,
  chapterBoundaryWaitingMessage,
  createChapterBoundaryCoordinator,
  createChapterBoundaryRequestId,
  parseChapterBoundaryRead,
  parseChapterBoundaryView,
  type ChapterBoundaryCommandArgs,
  type ChapterBoundaryPhase,
  type ChapterBoundaryRole,
  type ChapterBoundaryView,
} from "./chapterBoundary";
import type { CallId } from "./foregroundCalls";

const callId = "call_chapter_1" as CallId;
const participantSid = "PA_remote_adult_1";
const expectedVersion = 4;
const expectedAuthorityRevision = 2;
const requestId1 = "00000000-0000-4000-8000-000000000001";
const requestId2 = "00000000-0000-4000-8000-000000000002";
const requestId3 = "00000000-0000-4000-8000-000000000003";
const requestId4 = "00000000-0000-4000-8000-000000000004";

function view(overrides: Partial<ChapterBoundaryView> = {}): ChapterBoundaryView {
  return {
    callId,
    version: expectedVersion,
    authorityRevision: expectedAuthorityRevision,
    role: "remote",
    phase: "available",
    boundaryVersion: 0,
    acknowledgedByMe: false,
    acknowledgedByPeer: false,
    expiresAt: null,
    ...overrides,
  };
}

function announcing(overrides: Partial<ChapterBoundaryView> = {}): ChapterBoundaryView {
  return view({ phase: "announcing", boundaryVersion: 1, ...overrides });
}

function acknowledged(overrides: Partial<ChapterBoundaryView> = {}): ChapterBoundaryView {
  return view({
    phase: "acknowledged",
    boundaryVersion: 1,
    acknowledgedByMe: true,
    acknowledgedByPeer: true,
    ...overrides,
  });
}

function waiting(overrides: Partial<ChapterBoundaryView> = {}): ChapterBoundaryView {
  return view({ phase: "waiting", boundaryVersion: 1, ...overrides });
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

type SetupOptions = {
  read?: unknown | (() => Promise<unknown>);
  command?: unknown | (() => Promise<unknown>);
  role?: ChapterBoundaryRole;
  announce?: (text: string) => void | Promise<void>;
  requestIds?: string[];
  now?: number;
};

function setup(options: SetupOptions = {}) {
  const read = vi.fn(async (_args: { callId: CallId; participantSid: string }): Promise<unknown> =>
    typeof options.read === "function"
      ? options.read()
      : options.read !== undefined
        ? options.read
        : view(),
  );
  const command = vi.fn(async (_args: ChapterBoundaryCommandArgs): Promise<unknown> =>
    typeof options.command === "function"
      ? options.command()
      : options.command !== undefined
        ? options.command
        : view(),
  );
  const requestIds = [...(options.requestIds ?? [requestId1, requestId2, requestId3, requestId4])];
  let requestIndex = 0;
  const newId = vi.fn(() => requestIds[requestIndex++] ?? requestId4);
  const announce = vi.fn(options.announce ?? (() => undefined));
  const clock = { now: options.now ?? 10_000 };
  const coordinator = createChapterBoundaryCoordinator({
    transport: { read, command },
    announce,
    newId,
    now: () => clock.now,
  });
  return { coordinator, read, command, announce, newId, clock };
}

async function opened(options: SetupOptions = {}) {
  const role = options.role ?? "remote";
  const context = setup({ ...options, role });
  await context.coordinator.open({
    callId,
    participantSid,
    role,
    expectedVersion,
    expectedAuthorityRevision,
  });
  await context.coordinator.setEnabled(true);
  return context;
}

function currentView(context: ReturnType<typeof setup>): ChapterBoundaryView | null {
  const { access } = context.coordinator.getState();
  return access.kind === "available" ? access.view : null;
}

describe("chapter boundary payload boundary", () => {
  it("accepts only the exact nine-field boundary view", () => {
    const phases: ChapterBoundaryPhase[] = [
      "waiting",
      "available",
      "announcing",
      "acknowledged",
      "recovering",
    ];
    for (const phase of phases) {
      const value = view({
        phase,
        boundaryVersion: phase === "waiting" || phase === "available" ? 0 : 1,
        acknowledgedByMe: phase === "acknowledged",
        acknowledgedByPeer: phase === "acknowledged",
        expiresAt: phase === "announcing" ? 60_000 : null,
      });
      expect(parseChapterBoundaryView(value)).toEqual(value);
    }
    for (const corrupt of [
      null,
      [],
      "notice",
      { ...view(), extra: true },
      { ...view(), callId: "" },
      { ...view(), callId: "call 1" },
      { ...view(), version: 0 },
      { ...view(), version: 1.5 },
      { ...view(), authorityRevision: -1 },
      { ...view(), role: "adult" },
      { ...view(), phase: "recording" },
      { ...view(), boundaryVersion: -1 },
      { ...view(), boundaryVersion: 1.5 },
      { ...view(), acknowledgedByMe: "yes" },
      { ...view(), acknowledgedByPeer: undefined },
      { ...view(), expiresAt: 0 },
      { ...view(), expiresAt: 1.5 },
      { ...view(), expiresAt: "soon" },
      { ...view(), phase: "acknowledged", acknowledgedByMe: false },
      { ...view(), phase: "acknowledged", acknowledgedByPeer: false },
    ]) {
      expect(parseChapterBoundaryView(corrupt)).toBeNull();
    }
    expect(parseChapterBoundaryRead(null)).toEqual({ kind: "unavailable" });
    expect(parseChapterBoundaryRead({ broken: true })).toEqual({ kind: "invalid" });
    expect(parseChapterBoundaryRead(view())).toEqual({ kind: "available", view: view() });
  });

  it("does not treat a malformed view as unavailable", () => {
    expect(parseChapterBoundaryRead({ ...view(), boundaryVersion: -1 })).toEqual({
      kind: "invalid",
    });
  });

  it("derives acknowledgment only from the two truthful flags or the acknowledged phase", () => {
    expect(chapterBoundaryBothAcknowledged(view({ boundaryVersion: 1 }))).toBe(false);
    expect(
      chapterBoundaryBothAcknowledged(
        view({ phase: "announcing", boundaryVersion: 1, acknowledgedByMe: true }),
      ),
    ).toBe(false);
    expect(
      chapterBoundaryBothAcknowledged(
        view({
          phase: "announcing",
          boundaryVersion: 1,
          acknowledgedByMe: true,
          acknowledgedByPeer: true,
        }),
      ),
    ).toBe(true);
    expect(chapterBoundaryBothAcknowledged(acknowledged())).toBe(true);
  });

  it("expires only at or after the server-provided time", () => {
    const expiring = view({ phase: "announcing", boundaryVersion: 1, expiresAt: 20_000 });
    expect(chapterBoundaryExpired(expiring, 19_999)).toBe(false);
    expect(chapterBoundaryExpired(expiring, 20_000)).toBe(true);
    expect(chapterBoundaryExpired(expiring, 20_001)).toBe(true);
    expect(chapterBoundaryExpired(view({ expiresAt: null }), 99_999)).toBe(false);
  });

  it("builds one honest assistive string for both roles", () => {
    for (const role of ["remote", "child"] as const) {
      const text = chapterBoundaryAssistiveText(role);
      expect(text).toContain("Recording notice.");
      for (const sentence of chapterBoundaryNoticeSentences) expect(text).toContain(sentence);
      expect(text.toLowerCase()).not.toContain("spoken");
      expect(text.toLowerCase()).not.toContain("read aloud");
      expect(text.toLowerCase()).not.toContain("recording started");
    }
  });

  it("generates the exact lower-case UUIDv4 request id the server accepts", () => {
    const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(createChapterBoundaryRequestId()).toMatch(pattern);
    vi.stubGlobal("crypto", {});
    try {
      expect(createChapterBoundaryRequestId()).toMatch(pattern);
      expect(createChapterBoundaryRequestId()).toMatch(pattern);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("chapter recording notice coordinator reads", () => {
  it("reads the exact authenticated call and local participant SID", async () => {
    const context = await opened();
    expect(context.read).toHaveBeenCalledWith({ callId, participantSid });
    expect(context.coordinator.getState().access).toEqual({
      kind: "available",
      view: view(),
    });
    expect(context.coordinator.getState().participantSid).toBe(participantSid);
    expect(context.command).not.toHaveBeenCalled();
    expect(context.announce).not.toHaveBeenCalled();
  });

  it("fails closed on an invalid participant SID without calling the server", async () => {
    for (const sid of ["participant sid!", "AB_not_a_livekit_sid", "", "PA_"]) {
      const context = setup();
      const outcome = await context.coordinator.open({
        callId,
        participantSid: sid,
        role: "remote",
        expectedVersion,
        expectedAuthorityRevision,
      });
      expect(outcome.kind).toBe("failed");
      expect(context.read).not.toHaveBeenCalled();
      expect(context.coordinator.getState().access).toEqual({
        kind: "error",
        message: "StoryTime received a recording notice it could not verify. Check again.",
        code: null,
      });
    }
  });

  it.each([
    ["role", view({ role: "child" })],
    ["call", view({ callId: "call_chapter_2" as CallId })],
    ["call version", view({ version: 5 })],
    ["authority revision", view({ authorityRevision: 3 })],
  ])("rejects a view with a mismatched %s before enabling a command", async (_label, payload) => {
    const context = await opened({ read: payload });
    expect(context.coordinator.getState().access.kind).toBe("error");
    expect(chapterBoundaryCanBegin(context.coordinator.getState())).toBe(false);
    const outcome = await context.coordinator.begin();
    expect(outcome.kind).toBe("blocked");
    expect(context.command).not.toHaveBeenCalled();
  });

  it("treats a server null as an unavailable notice, not an empty acknowledgment", async () => {
    const context = await opened({ read: null });
    expect(context.coordinator.getState().access).toEqual({ kind: "unavailable" });
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);
  });

  it("keeps a transient read error from erasing the acknowledged round and recovers", async () => {
    const context = await opened({ read: announcing() });
    context.coordinator.markNoticeVisible(1);
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(true);

    context.read.mockRejectedValueOnce(new Error("offline"));
    const outcome = await context.coordinator.refresh();
    expect(outcome.kind).toBe("failed");
    expect(context.coordinator.getState().failure?.code).toBeNull();
    expect(currentView(context)).toEqual(announcing());
    expect(context.coordinator.getState().notice?.kind).toBe("error");

    context.command.mockResolvedValueOnce(announcing({ acknowledgedByMe: true }));
    expect((await context.coordinator.acknowledge()).kind).toBe("applied");
    expect(currentView(context)?.acknowledgedByMe).toBe(true);

    const recovered = await opened({ read: announcing() });
    recovered.coordinator.markNoticeVisible(1);
    recovered.read.mockRejectedValueOnce(new Error("offline"));
    await recovered.coordinator.refresh();
    recovered.read.mockResolvedValueOnce(announcing());
    await recovered.coordinator.refresh();
    expect(recovered.coordinator.getState().failure).toBeNull();
    expect(recovered.coordinator.getState().notice).toBeNull();
    expect(chapterBoundaryCanAcknowledge(recovered.coordinator.getState())).toBe(true);
  });

  it("surfaces an explicit denial without leaving a stale notice available", async () => {
    const context = await opened({ read: announcing() });
    context.read.mockRejectedValueOnce(new ConvexError({ code: "chapter_boundary_denied" }));
    const outcome = await context.coordinator.refresh();
    expect(outcome.kind).toBe("failed");
    expect(context.coordinator.getState().access.kind).toBe("denied");
    expect(context.coordinator.getState().visibleVersion).toBeNull();
    expect(context.coordinator.getState().announcement).toBe("idle");
  });

  it("ignores a stale read after a participant replacement", async () => {
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    const context = setup({ read: first.promise });
    await context.coordinator.open({
      callId,
      participantSid,
      role: "remote",
      expectedVersion,
      expectedAuthorityRevision,
    });
    const initial = context.coordinator.setEnabled(true) as Promise<unknown>;
    await Promise.resolve();
    expect(context.read).toHaveBeenCalledTimes(1);

    context.read.mockReturnValueOnce(second.promise);
    const replaced = context.coordinator.open({
      callId,
      participantSid: "PA_replacement_adult",
      role: "remote",
      expectedVersion,
      expectedAuthorityRevision,
    });
    first.resolve(view({ boundaryVersion: 9 }));
    await initial;
    expect(context.coordinator.getState().access.kind).toBe("loading");
    second.resolve(view({ boundaryVersion: 2 }));
    await replaced;
    expect(currentView(context)).toEqual(view({ boundaryVersion: 2 }));
    expect(context.read).toHaveBeenLastCalledWith({
      callId,
      participantSid: "PA_replacement_adult",
    });
  });
});

describe("chapter recording notice announcement and acknowledgment", () => {
  it("lets the remote role begin from available and announces only the visible round", async () => {
    const context = await opened();
    expect(chapterBoundaryCanBegin(context.coordinator.getState())).toBe(true);
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);

    context.command.mockResolvedValueOnce(announcing());
    const outcome = await context.coordinator.begin();
    expect(outcome).toEqual({ kind: "applied", view: announcing() });
    expect(context.command).toHaveBeenCalledWith({
      callId,
      participantSid,
      expectedCallVersion: expectedVersion,
      expectedAuthorityRevision,
      expectedBoundaryVersion: 0,
      requestId: requestId1,
      command: "begin",
    });

    expect(context.announce).not.toHaveBeenCalled();
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);
    expect(context.coordinator.getState().visibleVersion).toBeNull();

    context.coordinator.markNoticeVisible(1);
    expect(context.announce).toHaveBeenCalledTimes(1);
    const text = context.announce.mock.calls[0][0] as string;
    expect(text).toContain("Recording notice.");
    expect(text).toContain("both grown-ups");
    expect(context.coordinator.getState().announcement).toBe("requested");
    expect(context.coordinator.getState().announcedVersion).toBe(1);
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(true);
  });

  it("restarts a new round from recovering with the current boundary version", async () => {
    const context = await opened({
      read: view({ phase: "recovering", boundaryVersion: 3 }),
    });
    expect(chapterBoundaryCanBegin(context.coordinator.getState())).toBe(true);
    context.command.mockResolvedValueOnce(announcing({ boundaryVersion: 4 }));
    expect((await context.coordinator.begin()).kind).toBe("applied");
    expect(context.command).toHaveBeenCalledWith({
      callId,
      participantSid,
      expectedCallVersion: expectedVersion,
      expectedAuthorityRevision,
      expectedBoundaryVersion: 3,
      requestId: requestId1,
      command: "begin",
    });
    expect(currentView(context)?.boundaryVersion).toBe(4);
    expect(chapterBoundaryCanBegin(context.coordinator.getState())).toBe(false);
  });

  it("stores only an explicit acknowledgment after the visible foreground round", async () => {
    const context = await opened({ read: announcing() });
    expect(await context.coordinator.acknowledge()).toEqual({
      kind: "blocked",
      reason: "not_ready",
    });
    expect(context.command).not.toHaveBeenCalled();

    context.coordinator.markNoticeVisible(1);
    context.command.mockResolvedValueOnce(announcing({ acknowledgedByMe: true }));
    const outcome = await context.coordinator.acknowledge();
    expect(outcome).toEqual({
      kind: "applied",
      view: announcing({ acknowledgedByMe: true }),
    });
    expect(context.command).toHaveBeenCalledWith({
      callId,
      participantSid,
      expectedCallVersion: expectedVersion,
      expectedAuthorityRevision,
      expectedBoundaryVersion: 1,
      requestId: requestId1,
      command: "acknowledge",
    });
    expect(context.coordinator.getState().pending).toBeNull();
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);
    expect(currentView(context)?.acknowledgedByMe).toBe(true);
  });

  it("never fakes an assistive request and keeps acknowledgment locked until a real request", async () => {
    const announce = vi
      .fn<(text: string) => void>()
      .mockImplementationOnce(() => {
        throw new Error("platform unavailable");
      })
      .mockImplementation(() => undefined);
    const context = await opened({ read: announcing(), announce });
    context.coordinator.requestAnnouncement();
    expect(announce).not.toHaveBeenCalled();
    context.coordinator.markNoticeVisible(1);
    expect(context.coordinator.getState().announcement).toBe("failed");
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);

    context.coordinator.requestAnnouncement();
    expect(announce).toHaveBeenCalledTimes(2);
    expect(context.coordinator.getState().announcement).toBe("requested");
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(true);
  });

  it("discards a late announcement result after presentation is cleared and requires visible recovery", async () => {
    const lateAnnouncement = deferred<void>();
    const announce = vi
      .fn<() => void | Promise<void>>()
      .mockReturnValueOnce(lateAnnouncement.promise)
      .mockReturnValue(undefined);
    const context = await opened({ read: announcing(), announce });
    context.coordinator.markNoticeVisible(1);
    expect(context.coordinator.getState().announcement).toBe("requesting");

    context.coordinator.clearNoticeVisibility(1);
    lateAnnouncement.resolve();
    await lateAnnouncement.promise;
    expect(context.coordinator.getState()).toMatchObject({
      visibleVersion: null,
      announcedVersion: null,
      announcement: "idle",
    });
    expect(await context.coordinator.acknowledge()).toEqual({
      kind: "blocked",
      reason: "not_ready",
    });
    expect(context.command).not.toHaveBeenCalled();
    expect(currentView(context)?.acknowledgedByMe).toBe(false);

    context.coordinator.markNoticeVisible(1);
    context.command.mockResolvedValueOnce(announcing({ acknowledgedByMe: true }));
    expect((await context.coordinator.acknowledge()).kind).toBe("applied");
    expect(context.command).toHaveBeenCalledTimes(1);
    expect(currentView(context)?.acknowledgedByMe).toBe(true);
  });

  it("keeps acknowledgment locked when the platform announcement promise rejects", async () => {
    const announce = vi
      .fn<(text: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("voiceover unavailable"))
      .mockResolvedValue(undefined);
    const context = await opened({ read: announcing(), announce });
    context.coordinator.markNoticeVisible(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(context.coordinator.getState().announcement).toBe("failed");
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);
    context.coordinator.requestAnnouncement();
    await Promise.resolve();
    await Promise.resolve();
    expect(context.coordinator.getState().announcement).toBe("requested");
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(true);
  });

  it("never lets a child begin, but lets the child acknowledge and cancel", async () => {
    const context = await opened({
      role: "child",
      read: view({ role: "child", boundaryVersion: 0 }),
    });
    expect(chapterBoundaryCanBegin(context.coordinator.getState())).toBe(false);
    expect(await context.coordinator.begin()).toEqual({
      kind: "blocked",
      reason: "not_permitted",
    });
    expect(context.command).not.toHaveBeenCalled();

    context.read.mockResolvedValue(announcing({ role: "child" }));
    await context.coordinator.refresh();
    context.coordinator.markNoticeVisible(1);
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(true);

    context.command.mockResolvedValueOnce(announcing({ role: "child", acknowledgedByMe: true }));
    expect((await context.coordinator.acknowledge()).kind).toBe("applied");
    expect(context.coordinator.getState().pending).toBeNull();
    expect(chapterBoundaryCanCancel(context.coordinator.getState())).toBe(true);

    context.command.mockResolvedValueOnce(
      view({ role: "child", phase: "recovering", boundaryVersion: 1 }),
    );
    expect((await context.coordinator.cancel()).kind).toBe("applied");
    expect(context.coordinator.getState().notice?.message).toBe(chapterBoundaryCancelledMessage);
  });

  it("lets either role cancel an acknowledged notice but not an inactive one", async () => {
    const context = await opened({ read: acknowledged() });
    expect(chapterBoundaryCanCancel(context.coordinator.getState())).toBe(true);
    context.command.mockResolvedValueOnce(view({ phase: "recovering", boundaryVersion: 1 }));
    expect((await context.coordinator.cancel()).kind).toBe("applied");
    expect(currentView(context)?.phase).toBe("recovering");
    expect(chapterBoundaryCanCancel(context.coordinator.getState())).toBe(false);

    context.command.mockResolvedValueOnce(announcing({ boundaryVersion: 2 }));
    expect((await context.coordinator.begin()).kind).toBe("applied");
    expect(currentView(context)?.phase).toBe("announcing");
    expect(context.coordinator.getState().notice).toBeNull();

    const inactive = await opened({ read: waiting() });
    expect(chapterBoundaryCanCancel(inactive.coordinator.getState())).toBe(false);
    expect(await inactive.coordinator.cancel()).toEqual({ kind: "blocked", reason: "not_ready" });
    expect(inactive.command).not.toHaveBeenCalled();
  });

  it("blocks an expired round without erasing the option to cancel", async () => {
    const context = await opened({
      read: announcing({ expiresAt: 10_000 }),
      now: 10_000,
    });
    context.coordinator.markNoticeVisible(1);
    expect(context.announce).not.toHaveBeenCalled();
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);
    expect(await context.coordinator.acknowledge()).toEqual({
      kind: "blocked",
      reason: "expired",
    });
    expect(context.command).not.toHaveBeenCalled();
    expect(context.coordinator.getState().notice?.kind).toBe("warning");
    expect(chapterBoundaryCanCancel(context.coordinator.getState())).toBe(true);

    const expiringBegin = await opened({
      read: view({ expiresAt: 10_000 }),
      now: 10_000,
    });
    expect(chapterBoundaryCanBegin(expiringBegin.coordinator.getState())).toBe(false);
    expect(await expiringBegin.coordinator.begin()).toEqual({
      kind: "blocked",
      reason: "expired",
    });
    expect(expiringBegin.command).not.toHaveBeenCalled();
  });
});

describe("chapter recording notice commands", () => {
  it("treats a null command result as unavailable and never as an acknowledgment", async () => {
    const context = await opened({ read: announcing() });
    context.coordinator.markNoticeVisible(1);
    context.command.mockResolvedValueOnce(null);
    const outcome = await context.coordinator.acknowledge();
    expect(outcome).toEqual({ kind: "applied", view: null });
    expect(context.coordinator.getState().access).toEqual({ kind: "unavailable" });
    expect(context.coordinator.getState().pending).toBeNull();
    expect(context.coordinator.getState().notice?.message).toBe(chapterBoundaryUnavailableMessage);
    expect(context.coordinator.getState().announcement).toBe("idle");
  });

  it("rejects a malformed command response without applying a fake acknowledgment", async () => {
    const context = await opened({ read: announcing() });
    context.coordinator.markNoticeVisible(1);
    context.command.mockResolvedValueOnce({ ...announcing({ acknowledgedByMe: true }), extra: 1 });
    const outcome = await context.coordinator.acknowledge();
    expect(outcome.kind).toBe("failed");
    expect(context.coordinator.getState().pending).toBeNull();
    expect(context.coordinator.getState().failure?.code).toBeNull();
    expect(currentView(context)?.acknowledgedByMe).toBe(false);
  });

  it("reuses one idempotency key for a retry after a network failure", async () => {
    const context = await opened({ read: announcing() });
    context.coordinator.markNoticeVisible(1);
    context.command.mockRejectedValueOnce(new Error("offline"));
    expect((await context.coordinator.acknowledge()).kind).toBe("failed");
    const firstArgs = context.command.mock.calls[0][0];
    expect(firstArgs.requestId).toBe(requestId1);

    context.command.mockResolvedValueOnce(announcing({ acknowledgedByMe: true }));
    expect((await context.coordinator.acknowledge()).kind).toBe("applied");
    const secondArgs = context.command.mock.calls[1][0];
    expect(secondArgs.requestId).toBe(requestId1);

    context.command.mockResolvedValueOnce(view({ phase: "recovering", boundaryVersion: 1 }));
    expect((await context.coordinator.cancel()).kind).toBe("applied");
    expect(context.command.mock.calls[2][0].requestId).toBe(requestId2);
  });

  it("does not reuse a request key after a definitive server conflict", async () => {
    const context = await opened({ read: announcing() });
    context.coordinator.markNoticeVisible(1);
    context.command.mockRejectedValueOnce(new ConvexError({ code: "chapter_boundary_conflict" }));
    expect((await context.coordinator.cancel()).kind).toBe("failed");
    expect(context.command.mock.calls[0][0].requestId).toBe(requestId1);
    context.command.mockResolvedValueOnce(view({ phase: "recovering", boundaryVersion: 1 }));
    expect((await context.coordinator.cancel()).kind).toBe("applied");
    expect(context.command.mock.calls[1][0].requestId).toBe(requestId2);
  });

  it("fails closed on an invalid generated request id", async () => {
    const context = await opened({ requestIds: ["bad request id"] });
    const outcome = await context.coordinator.begin();
    expect(outcome.kind).toBe("failed");
    expect(context.command).not.toHaveBeenCalled();
    expect(context.coordinator.getState().failure).not.toBeNull();
    expect(context.coordinator.getState().pending).toBeNull();
  });

  it("does not poll or run a second command while one is in flight", async () => {
    const command = deferred<unknown>();
    const context = await opened({ command: command.promise });
    const pending = context.coordinator.begin();
    await Promise.resolve();
    expect(context.command).toHaveBeenCalledTimes(1);
    expect(context.coordinator.getState().pending).toBe("begin");
    const readsBefore = context.read.mock.calls.length;
    expect(await context.coordinator.refresh()).toEqual({ kind: "stale" });
    expect(context.read).toHaveBeenCalledTimes(readsBefore);
    expect(await context.coordinator.begin()).toEqual({ kind: "blocked", reason: "busy" });
    expect(context.command).toHaveBeenCalledTimes(1);
    command.resolve(announcing());
    expect((await pending).kind).toBe("applied");
    expect(context.coordinator.getState().pending).toBeNull();
  });

  it("ignores a command result that resolves after a participant replacement", async () => {
    const command = deferred<unknown>();
    const context = await opened({ command: command.promise });
    const pending = context.coordinator.begin();
    await Promise.resolve();
    await context.coordinator.open({
      callId,
      participantSid: "PA_replacement_adult",
      role: "remote",
      expectedVersion,
      expectedAuthorityRevision,
    });
    command.resolve(announcing());
    expect(await pending).toEqual({ kind: "stale" });
    expect(currentView(context)?.phase).toBe("available");
    expect(currentView(context)?.acknowledgedByMe).toBe(false);
  });
});

describe("chapter recording notice lifecycle", () => {
  it("pauses on background, ignores the stale read and re-reads on resume", async () => {
    const first = deferred<unknown>();
    const context = setup({ read: first.promise });
    await context.coordinator.open({
      callId,
      participantSid,
      role: "remote",
      expectedVersion,
      expectedAuthorityRevision,
    });
    const initial = context.coordinator.setEnabled(true) as Promise<unknown>;
    await Promise.resolve();
    context.coordinator.setForeground(false);
    expect(context.coordinator.getState().foreground).toBe(false);
    expect(context.coordinator.getState().access).toEqual({ kind: "idle" });
    first.resolve(announcing());
    expect(await initial).toEqual({ kind: "stale" });
    expect(context.coordinator.getState().access).toEqual({ kind: "idle" });
    expect(await context.coordinator.acknowledge()).toEqual({
      kind: "blocked",
      reason: "not_foreground",
    });

    context.read.mockResolvedValueOnce(announcing());
    await context.coordinator.setForeground(true);
    expect(currentView(context)).toEqual(announcing());
    context.coordinator.markNoticeVisible(1);
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(true);
  });

  it("closes the notice when the surface is disabled", async () => {
    const context = await opened({ read: announcing() });
    context.coordinator.markNoticeVisible(1);
    await context.coordinator.setEnabled(false);
    expect(context.coordinator.getState().enabled).toBe(false);
    expect(context.coordinator.getState().access).toEqual({ kind: "idle" });
    expect(context.coordinator.getState().visibleVersion).toBeNull();
    expect(context.coordinator.getState().announcement).toBe("idle");
    expect(chapterBoundaryCanAcknowledge(context.coordinator.getState())).toBe(false);
    expect(await context.coordinator.refresh()).toEqual({ kind: "stale" });
  });

  it("ignores every late result and listener after unmount", async () => {
    const first = deferred<unknown>();
    const context = setup({ read: first.promise });
    await context.coordinator.open({
      callId,
      participantSid,
      role: "remote",
      expectedVersion,
      expectedAuthorityRevision,
    });
    const listener = vi.fn();
    context.coordinator.subscribe(listener);
    const initial = context.coordinator.setEnabled(true) as Promise<unknown>;
    await Promise.resolve();
    const listenerCalls = listener.mock.calls.length;
    context.coordinator.dispose();
    first.resolve(announcing());
    expect(await initial).toEqual({ kind: "stale" });
    expect(listener).toHaveBeenCalledTimes(listenerCalls);
    expect(await context.coordinator.refresh()).toEqual({ kind: "stale" });
    expect(await context.coordinator.begin()).toEqual({ kind: "stale" });
    expect(context.command).not.toHaveBeenCalled();
    expect(context.coordinator.getState().access.kind).toBe("loading");
  });

  it("keeps truthfully waiting notice copy for both role paths", () => {
    expect(chapterBoundaryWaitingMessage).toContain("Recording has not started.");
    for (const sentence of chapterBoundaryNoticeSentences) {
      expect(sentence.toLowerCase()).not.toContain("recording started");
    }
  });
});
