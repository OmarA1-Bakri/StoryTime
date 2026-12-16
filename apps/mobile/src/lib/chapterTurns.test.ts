import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chapterTurnActions,
  chapterTurnSecondsLeft,
  createChapterTurnsCoordinator,
  type ChapterTurnRequest,
  type ChapterTurnView,
} from "./chapterTurns";
import type { CallId } from "./foregroundCalls";

const callId = "syntheticCall" as CallId;
const time = 1_797_204_204_261;
const requestId = "12345678-1234-4234-9234-123456789abc";
const scene = {
  version: 1,
  art: "ocean",
  caption: "The paper boat follows the moon.",
  fallback: false,
} as const;

function snapshot(overrides: Partial<ChapterTurnView> = {}): ChapterTurnView {
  return {
    callId,
    version: 4,
    authorityRevision: 2,
    chapterVersion: 9,
    role: "remote",
    holder: "remote",
    batonVersion: 1,
    phase: "open",
    serverNow: time,
    expiresAt: time + 60_000,
    checkpointAt: time + 15 * 60_000,
    hardEndAt: time + 30 * 60_000,
    scene: null,
    ...overrides,
  };
}

function harness(role: ChapterTurnView["role"] = "remote", participantSid = `PA_${role}`) {
  const address = { callId, participantSid };
  const clock = { now: 2_000 };
  const read = vi.fn(async (_args, _signal: AbortSignal): Promise<unknown> => snapshot({ role }));
  const command = vi.fn(
    async (_request: ChapterTurnRequest, _signal: AbortSignal): Promise<unknown> => null,
  );
  let counter = 0;
  const newId = vi.fn(() => `${requestId.slice(0, -2)}${(188 + counter++).toString(16)}`);
  const turns = createChapterTurnsCoordinator({
    address,
    role,
    authorityRevision: 2,
    lockedChapterVersion: 9,
    read,
    command,
    now: () => clock.now,
    newId,
  });
  return { address, clock, read, command, newId, turns };
}

function ready(turns: ReturnType<typeof createChapterTurnsCoordinator>) {
  const access = turns.getState().access;
  if (access.kind !== "ready") throw new Error(`Expected a ready view, got ${access.kind}`);
  return access;
}

function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe("mobile chapter turns", () => {
  it("sends only holder commands and converges both roles on the same published scene", async () => {
    const remote = harness("remote");
    const child = harness("child");
    await Promise.all([remote.turns.open(), child.turns.open()]);
    expect(remote.read).toHaveBeenCalledWith(remote.address, expect.any(AbortSignal));
    expect(child.read).toHaveBeenCalledWith(child.address, expect.any(AbortSignal));
    await child.turns.send("start");
    await remote.turns.send("submit");
    expect(child.command).not.toHaveBeenCalled();
    expect(remote.command).not.toHaveBeenCalled();

    const capturing = snapshot({ phase: "capturing", batonVersion: 2 });
    remote.command.mockResolvedValueOnce(capturing);
    await remote.turns.send("start");
    expect(remote.command).toHaveBeenCalledTimes(1);
    expect(remote.command).toHaveBeenCalledWith(
      {
        ...remote.address,
        expectedCallVersion: 4,
        expectedAuthorityRevision: 2,
        expectedChapterVersion: 9,
        expectedBatonVersion: 1,
        requestId,
        command: "start",
      },
      expect.any(AbortSignal),
    );
    child.read.mockResolvedValueOnce({ ...capturing, role: "child" });
    await child.turns.refresh();
    expect(child.turns.getState().access).toMatchObject({
      kind: "ready",
      view: { ...capturing, role: "child" },
    });
    const processing = snapshot({ phase: "processing", batonVersion: 3, expiresAt: null });
    remote.command.mockResolvedValueOnce(processing);
    await remote.turns.send("submit");
    expect(remote.command.mock.calls[1]?.[0]).toMatchObject({
      command: "submit",
      expectedBatonVersion: 2,
    });
    await remote.turns.send("pass");
    expect(remote.command).toHaveBeenCalledTimes(2);

    const next = snapshot({ chapterVersion: 10, batonVersion: 4, holder: "child", scene });
    remote.read.mockResolvedValueOnce(next);
    child.read.mockResolvedValueOnce({ ...next, role: "child" });
    await Promise.all([remote.turns.refresh(), child.turns.refresh()]);
    expect(remote.turns.getState().access).toMatchObject({ kind: "ready", view: next });
    expect(child.turns.getState().access).toMatchObject({
      kind: "ready",
      view: { ...next, role: "child" },
    });
    await remote.turns.send("pass");
    expect(remote.command).toHaveBeenCalledTimes(2);
    const peerCapturing = { ...next, role: "child", phase: "capturing", batonVersion: 5 };
    child.command.mockResolvedValueOnce(peerCapturing);
    await child.turns.send("start");
    expect(child.command.mock.calls[0]?.[0]).toMatchObject({
      command: "start",
      participantSid: "PA_child",
      expectedBatonVersion: 4,
      expectedChapterVersion: 10,
    });
    expect(child.turns.getState().access).toMatchObject({ kind: "ready", view: peerCapturing });
  });

  it("passes and cancels only in their respective phases, with no submit at the exact deadline", async () => {
    const { clock, command, read, turns } = harness();
    await turns.open();
    await turns.send("cancel");
    expect(command).not.toHaveBeenCalled();
    const capturing = snapshot({ phase: "capturing", batonVersion: 2 });
    read.mockResolvedValueOnce(capturing);
    await turns.refresh();
    await turns.send("pass");
    expect(command).not.toHaveBeenCalled();
    const { timing } = ready(turns);
    clock.now += 59_999;
    expect(chapterTurnActions(capturing, timing, clock.now)).toEqual(["submit", "cancel"]);
    clock.now += 1;
    expect(chapterTurnActions(capturing, timing, clock.now)).toEqual([]);
    await turns.send("submit");
    expect(command).not.toHaveBeenCalled();

    const reopened = snapshot({ batonVersion: 3, expiresAt: time + 120_000 });
    read.mockResolvedValueOnce({ ...capturing, batonVersion: 3, expiresAt: time + 120_000 });
    await turns.refresh();
    command.mockResolvedValueOnce({ ...reopened, batonVersion: 4 });
    await turns.send("cancel");
    expect(command.mock.calls[0]?.[0]).toMatchObject({
      command: "cancel",
      expectedBatonVersion: 3,
    });
    command.mockResolvedValueOnce({ ...reopened, holder: "child", batonVersion: 5 });
    await turns.send("pass");
    expect(command.mock.calls[1]?.[0]).toMatchObject({ command: "pass", expectedBatonVersion: 4 });
    expect(
      chapterTurnActions(snapshot({ phase: "locked", expiresAt: null }), timing, clock.now),
    ).toEqual([]);
  });

  it("keeps one request ID after a lost response and ignores overlapping presses", async () => {
    vi.useFakeTimers();
    const { turns, command, newId } = harness();
    await turns.open();
    const lost = deferred();
    command.mockReturnValueOnce(lost.promise);
    const first = turns.send("start");
    await turns.send("start");
    expect(turns.getState().pending).toBe("start");
    expect(command).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(6_000);
    await first;
    expect(command.mock.calls[0]?.[1].aborted).toBe(true);
    expect(turns.getState()).toMatchObject({ pending: null, retry: "start" });
    await turns.send("pass");
    expect(command).toHaveBeenCalledTimes(1);

    const committed = snapshot({ batonVersion: 2, phase: "capturing" });
    command.mockResolvedValueOnce(committed);
    await turns.send("start");
    expect(command.mock.calls[1]?.[0]).toEqual(command.mock.calls[0]?.[0]);
    expect(newId).toHaveBeenCalledTimes(1);
    lost.resolve(snapshot({ holder: "child", batonVersion: 3 }));
    expect(turns.getState()).toMatchObject({
      access: { kind: "ready", view: committed },
      pending: null,
      retry: null,
    });
  });

  it("rejects late reads after a cancel and a restart, plus late scenes on a newer snapshot", async () => {
    const { turns, read, command } = harness();
    const latestScene = {
      version: 2,
      art: "stars",
      caption: "A bright planet lights the way.",
      fallback: true,
    } as const;
    const capturing = snapshot({ batonVersion: 6, phase: "capturing", scene: latestScene });
    read.mockResolvedValueOnce(capturing);
    await turns.open();
    const lateRead = deferred();
    read.mockReturnValueOnce(lateRead.promise);
    const reading = turns.refresh();
    command.mockResolvedValueOnce({ ...capturing, batonVersion: 7, phase: "open" });
    await turns.send("cancel");
    const restarted = { ...capturing, batonVersion: 8 };
    command.mockResolvedValueOnce(restarted);
    await turns.send("start");
    lateRead.resolve(capturing);
    await reading;
    read.mockResolvedValueOnce({ ...restarted, batonVersion: 9, scene });
    await turns.refresh();
    expect(turns.getState().access).toMatchObject({ kind: "ready", view: restarted });
  });

  it.each([
    ["denied", null],
    ["denied", snapshot({ authorityRevision: 3 })],
    ["denied", snapshot({ role: "child" })],
    ["denied", snapshot({ callId: "anotherCall" as CallId })],
    ["error", { ...snapshot(), transcript: "Never display this" }],
    ["error", snapshot({ scene: { ...scene, caption: "\u202eunsafe control" } })],
  ] as const)("clears private data on %s for unverified results %#", async (kind, raw) => {
    const { turns, read, command } = harness();
    read.mockResolvedValueOnce(snapshot({ scene }));
    await turns.open();
    read.mockResolvedValueOnce(raw);
    await turns.refresh();
    await turns.send("pass");
    expect(turns.getState()).toEqual({ access: { kind }, pending: null, retry: null });
    expect(command).not.toHaveBeenCalled();
  });

  it("does not restore a private scene from a read that started before command denial", async () => {
    const { turns, read } = harness();
    await turns.open();
    const lateRead = deferred();
    read.mockReturnValueOnce(lateRead.promise);
    const reading = turns.refresh();
    await turns.send("start");
    lateRead.resolve(snapshot({ scene }));
    await reading;
    expect(turns.getState().access).toEqual({ kind: "denied" });
  });

  it("recovers after a transient read failure and clears all pending state across rejoin", async () => {
    const old = harness();
    old.read.mockRejectedValueOnce(new Error("offline"));
    await old.turns.open();
    expect(old.turns.getState().access).toEqual({ kind: "error" });
    old.read.mockResolvedValueOnce(snapshot({ scene }));
    await old.turns.refresh();
    const late = deferred();
    old.command.mockReturnValueOnce(late.promise);
    const pending = old.turns.send("start");
    old.turns.close();
    expect(old.command.mock.calls[0]?.[1].aborted).toBe(true);
    await pending;
    late.resolve(snapshot({ batonVersion: 2, phase: "capturing", scene }));
    expect(old.turns.getState()).toEqual({
      access: { kind: "loading" },
      pending: null,
      retry: null,
    });

    const replacement = harness("remote", "PA_rejoined");
    replacement.read.mockResolvedValueOnce(
      snapshot({ batonVersion: 2, phase: "capturing", scene }),
    );
    expect(replacement.turns.getState().access).toEqual({ kind: "loading" });
    await replacement.turns.open();
    expect(replacement.read).toHaveBeenCalledWith(
      { callId, participantSid: "PA_rejoined" },
      expect.any(AbortSignal),
    );
    expect(replacement.turns.getState().access).toMatchObject({
      kind: "ready",
      view: { batonVersion: 2, scene },
    });
  });

  it.each([
    ["remote", -1_000],
    ["remote", 1_000],
    ["child", -1_000],
    ["child", 1_000],
  ] as const)(
    "bounds a rejoined %s capture despite wall-clock skew %i and jumps",
    async (role, skew) => {
      const wall = vi.spyOn(Date, "now").mockReturnValue(time + skew);
      try {
        const { turns, read, command, clock } = harness(role, `PA_rejoined_${role}`);
        const capture = snapshot({ role, holder: role, phase: "capturing", batonVersion: 2 });
        read.mockResolvedValueOnce(capture);
        await turns.open();
        const remaining = () => chapterTurnSecondsLeft(ready(turns).timing, clock.now);
        expect(remaining()).toBe(60);

        clock.now += 1_000;
        wall.mockReturnValue(time - 86_400_000);
        const late = deferred();
        read.mockReturnValueOnce(late.promise);
        const refreshing = turns.refresh();
        await Promise.resolve();
        clock.now += 3_000;
        expect(remaining()).toBe(56);
        // Server advances by less than the elapsed device clock, which could extend a naive anchor.
        late.resolve({ ...capture, serverNow: time + 500 });
        await refreshing;
        expect(remaining()).toBe(56);

        wall.mockReturnValue(time + 86_400_000);
        read.mockResolvedValueOnce({ ...capture, serverNow: time + 4_000 });
        await turns.refresh();
        expect(remaining()).toBe(56);
        read.mockResolvedValueOnce(capture);
        await turns.refresh();
        expect(ready(turns).view.serverNow).toBe(time + 4_000);

        clock.now += 55_999;
        expect(remaining()).toBe(1);
        clock.now += 1;
        expect(remaining()).toBe(0);
        await turns.send("submit");
        expect(command).not.toHaveBeenCalled();
      } finally {
        wall.mockRestore();
      }
    },
  );

  const checkpoint = snapshot({
    holder: "child",
    batonVersion: 8,
    phase: "checkpoint",
    expiresAt: null,
    serverNow: time + 15 * 60_000,
    scene,
  });
  const decisions = ["continue", "pause", "ending", "end"] as const;

  it.each(decisions)(
    "sends %s only from the remote checkpoint, regardless of holder",
    async (action) => {
      const adult = harness("remote");
      const child = harness("child");
      const childCheckpoint = { ...checkpoint, role: "child" };
      adult.read.mockResolvedValue(checkpoint);
      child.read.mockResolvedValueOnce(childCheckpoint);
      await Promise.all([adult.turns.open(), child.turns.open()]);
      await Promise.all(decisions.map((decision) => child.turns.send(decision)));
      await child.turns.send("start");
      expect(child.command).not.toHaveBeenCalled();
      expect(ready(child.turns).view).toEqual(childCheckpoint);

      const result = {
        ...checkpoint,
        phase: action === "continue" ? "open" : "locked",
        batonVersion: 9,
        chapterVersion: 10,
        checkpointAt: action === "continue" ? time + 20 * 60_000 : null,
        expiresAt: action === "continue" ? time + 20 * 60_000 : null,
      } as const;
      adult.command.mockResolvedValueOnce(result);
      await adult.turns.send(action);
      expect(adult.command).toHaveBeenCalledTimes(1);
      expect(adult.command).toHaveBeenCalledWith(
        {
          ...adult.address,
          command: action,
          expectedCallVersion: checkpoint.version,
          expectedAuthorityRevision: checkpoint.authorityRevision,
          expectedChapterVersion: checkpoint.chapterVersion,
          expectedBatonVersion: checkpoint.batonVersion,
          requestId,
        },
        expect.any(AbortSignal),
      );
      expect(ready(adult.turns).view).toEqual(result);
      const childResult = { ...result, role: "child" };
      child.read.mockResolvedValueOnce(childResult);
      await child.turns.refresh();
      expect(ready(child.turns).view).toEqual(childResult);
    },
  );

  it("retries a lost checkpoint decision with the same envelope and accepts the lock ahead of teardown", async () => {
    const { turns, read, command, newId } = harness();
    read.mockResolvedValue(checkpoint);
    await turns.open();
    command.mockRejectedValueOnce(new Error("connection lost"));
    await turns.send("end");
    expect(turns.getState().retry).toBe("end");
    await turns.send("continue");
    expect(command).toHaveBeenCalledTimes(1);

    const decision = deferred();
    command.mockReturnValueOnce(decision.promise);
    const retrying = turns.send("end");
    await turns.refresh();
    const locked = { ...checkpoint, phase: "locked", batonVersion: 9, checkpointAt: null };
    decision.resolve(locked);
    await retrying;
    expect(command.mock.calls[1]?.[0]).toEqual(command.mock.calls[0]?.[0]);
    expect(newId).toHaveBeenCalledTimes(1);
    expect(ready(turns).view).toEqual(locked);
    await turns.refresh();
    expect(ready(turns).view).toEqual(locked);
    await turns.send("end");
    expect(command).toHaveBeenCalledTimes(2);
  });

  it("clears the prior scene and retry when a lost decision is followed by teardown denial", async () => {
    const { turns, read, command } = harness();
    read.mockResolvedValueOnce(checkpoint);
    await turns.open();
    command.mockRejectedValueOnce(new Error("connection lost"));
    await turns.send("pause");
    expect(turns.getState().retry).toBe("pause");
    read.mockResolvedValueOnce(null);
    await turns.refresh();
    expect(turns.getState()).toEqual({
      access: { kind: "denied" },
      pending: null,
      retry: null,
    });
    await turns.send("pause");
    expect(command).toHaveBeenCalledTimes(1);
  });

  it("clears a pending decision on denial even when a newer poll started and read before teardown", async () => {
    const { turns, read, command } = harness();
    read.mockResolvedValue(checkpoint);
    await turns.open();
    const response = deferred();
    command.mockReturnValueOnce(response.promise);
    const sending = turns.send("end");
    await turns.refresh();
    expect(ready(turns).view.scene).toEqual(scene);
    response.resolve(null);
    await sending;
    expect(turns.getState()).toEqual({
      access: { kind: "denied" },
      pending: null,
      retry: null,
    });
  });

  it("disables regular turns at the checkpoint and adult decisions at the hard end", async () => {
    const { turns, read, command, clock } = harness();
    const before = snapshot({
      serverNow: checkpoint.serverNow - 1_000,
      expiresAt: checkpoint.hardEndAt,
      checkpointAt: checkpoint.serverNow,
    });
    read.mockResolvedValueOnce(before);
    await turns.open();
    clock.now += 1_000;
    await turns.send("start");
    expect(command).not.toHaveBeenCalled();
    read.mockResolvedValueOnce({ ...checkpoint, serverNow: checkpoint.hardEndAt - 1_000 });
    await turns.refresh();
    expect(chapterTurnActions(checkpoint, ready(turns).timing, clock.now)).toEqual(decisions);
    clock.now += 1_000;
    await turns.send("end");
    expect(command).not.toHaveBeenCalled();
  });

  it.each(["remote", "child"] as const)(
    "requires a fresh %s view after background and rejoin into a lock",
    async (role) => {
      const { turns, read, command, clock } = harness(role);
      read.mockResolvedValueOnce({ ...checkpoint, role });
      await turns.open();
      const late = deferred();
      read.mockReturnValueOnce(late.promise);
      const old = turns.refresh();
      await Promise.resolve();
      turns.close();
      expect(turns.getState().access).toEqual({ kind: "loading" });
      clock.now += 2_000;
      const locked = { ...checkpoint, role, phase: "locked", batonVersion: 9, checkpointAt: null };
      read.mockResolvedValueOnce(locked);
      const reopened = turns.open();
      await turns.send("end");
      await reopened;
      late.resolve({ ...checkpoint, role });
      await old;
      expect(ready(turns).view).toEqual(locked);
      await turns.send("end");
      expect(command).not.toHaveBeenCalled();
    },
  );
});
