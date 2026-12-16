import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeChapterTurn, loadChapterTurns } from "../app/app/calls/actions";
import { ChapterTurnStage } from "../app/app/calls/chapter-turns-panel";
import {
  ChapterTurnsController,
  chapterTurnActions,
  chapterTurnCommandSchema,
  chapterTurnsViewSchema,
  turnDeadline,
  turnSecondsRemaining,
} from "../app/app/calls/chapter-turns";
import type {
  ChapterTurnCommand,
  ChapterTurnsState,
  ChapterTurnsView,
} from "../app/app/calls/chapter-turns";
import { CallServerFailure } from "../app/app/calls/model";

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  auth.mockReset();
});

const binding = { callId: "call_test", participantSid: "PA_test" };
const baseline = { version: 12, authorityRevision: 8, chapterVersion: 4, batonVersion: 1 };
const requestId = "00000000-0000-4000-8000-000000000001";
const nextRequestId = "00000000-0000-4000-8000-000000000002";
const epoch = 1_800_000_000_000;
const sample = {
  version: 1,
  art: "garden",
  caption: "The lanterns glow along the path.",
  fallback: false,
} as const;

function view(overrides: Partial<ChapterTurnsView> = {}): ChapterTurnsView {
  return {
    callId: binding.callId,
    ...baseline,
    role: "remote",
    holder: "remote",
    phase: "open",
    expiresAt: null,
    serverNow: epoch,
    checkpointAt: epoch + 900_000,
    hardEndAt: epoch + 1_800_000,
    scene: null,
    ...overrides,
  };
}

function payload(
  initial: ChapterTurnsView,
  command: ChapterTurnCommand["command"] = "start",
): ChapterTurnCommand {
  return {
    ...binding,
    expectedCallVersion: initial.version,
    expectedAuthorityRevision: initial.authorityRevision,
    expectedChapterVersion: initial.chapterVersion,
    expectedBatonVersion: initial.batonVersion,
    requestId,
    command,
  };
}

function fixture(
  role: ChapterTurnsView["role"] = "remote",
  participantSid = binding.participantSid,
) {
  let now = epoch;
  let connected = true;
  const read = vi.fn<() => Promise<ChapterTurnsView | null>>().mockResolvedValue(view({ role }));
  const command = vi.fn<(input: ChapterTurnCommand) => Promise<ChapterTurnsView | null>>();
  const uuid = vi.fn().mockReturnValueOnce(requestId).mockReturnValue(nextRequestId);
  const controller = new ChapterTurnsController(
    { ...binding, participantSid },
    { ...baseline, role },
    { read, command },
    () => connected,
    () => now,
    uuid,
  );
  return {
    controller,
    read,
    command,
    uuid,
    now: () => now,
    advance: (duration: number) => {
      now += duration;
    },
    disconnect: () => {
      connected = false;
      return controller.setEnabled(false);
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function render(state: Partial<ChapterTurnsState>, now = epoch) {
  vi.stubGlobal("React", { createElement, Fragment });
  return renderToStaticMarkup(
    createElement(ChapterTurnStage, {
      state: {
        status: "ready",
        view: null,
        pending: null,
        retry: null,
        deadline: state.view ? turnDeadline(state.view) : null,
        ...state,
      },
      now,
      act: vi.fn(),
      retry: vi.fn(),
      refresh: vi.fn(),
    }),
  );
}

describe("web chapter turns transport", () => {
  it("uses the exact authenticated turn query and mutation and validates the returned projection", async () => {
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    auth.mockResolvedValue({
      userId: "adult_fixture",
      sessionId: "session_fixture",
      sessionClaims: { aud: "convex" },
      getToken: async () => "synthetic",
    });
    const initial = view();
    const input = payload(initial, "continue");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ status: "success", value: initial }))
      .mockResolvedValueOnce(Response.json({ status: "success", value: null }))
      .mockResolvedValueOnce(
        Response.json({ status: "success", value: { ...initial, originUrl: "extra" } }),
      );
    vi.stubGlobal("fetch", fetcher);

    await expect(loadChapterTurns("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: initial,
    });
    await expect(changeChapterTurn("session_fixture", input)).resolves.toEqual({
      ok: true,
      value: null,
    });
    await expect(loadChapterTurns("session_fixture", binding)).resolves.toEqual({
      ok: false,
      reason: "unavailable",
    });
    const headers = { Authorization: "Bearer synthetic", "Content-Type": "application/json" };
    expect(fetcher).toHaveBeenNthCalledWith(
      1,
      "https://fixture.convex.cloud/api/query",
      expect.objectContaining({
        headers,
        cache: "no-store",
        redirect: "error",
        body: JSON.stringify({
          path: "chapterTurns:read",
          args: [binding],
          format: "convex_encoded_json",
        }),
      }),
    );
    expect(fetcher).toHaveBeenNthCalledWith(
      2,
      "https://fixture.convex.cloud/api/mutation",
      expect.objectContaining({
        headers,
        cache: "no-store",
        redirect: "error",
        body: JSON.stringify({
          path: "chapterTurns:command",
          args: [input],
          format: "convex_encoded_json",
        }),
      }),
    );
    await expect(loadChapterTurns("session_old", binding)).resolves.toEqual({
      ok: false,
      reason: "account_changed",
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it.each(["production", "preview"])(
    "does not contact Convex for turns in %s",
    async (environment) => {
      vi.stubEnv("APP_ENV", environment);
      await expect(loadChapterTurns("session_fixture", binding)).resolves.toEqual({
        ok: true,
        value: null,
      });
      await expect(changeChapterTurn("session_fixture", payload(view()))).resolves.toEqual({
        ok: true,
        value: null,
      });
      expect(auth).not.toHaveBeenCalled();
    },
  );

  it("rejects unbound commands and extra media or content fields", async () => {
    vi.stubEnv("APP_ENV", "development");
    const malformed = { ...payload(view()), participantSid: "TA_wrong", requestId: "incorrect" };
    await expect(changeChapterTurn("session_fixture", malformed)).resolves.toEqual({
      ok: false,
      reason: "invalid",
    });
    expect(auth).not.toHaveBeenCalled();
    expect(
      chapterTurnCommandSchema.safeParse({ ...payload(view()), rawAudio: "extra" }).success,
    ).toBe(false);
    expect(
      chapterTurnsViewSchema.safeParse(view({ scene: { ...sample, caption: " " } })).success,
    ).toBe(false);
    expect(
      chapterTurnsViewSchema.safeParse({ ...view(), scene: { ...sample, transcript: "extra" } })
        .success,
    ).toBe(false);
    for (const missing of ["serverNow", "checkpointAt", "hardEndAt"] as const) {
      expect(chapterTurnsViewSchema.safeParse({ ...view(), [missing]: undefined }).success).toBe(
        false,
      );
    }
    expect(
      chapterTurnsViewSchema.safeParse(view({ phase: "checkpoint", expiresAt: epoch })).success,
    ).toBe(false);
  });
});

describe("foreground web story turns", () => {
  it("opens with the remote adult, then synchronizes capture, submit, scene and handoff for both roles", async () => {
    const adult = fixture();
    const child = fixture("child", "PA_child");
    await Promise.all([adult.controller.setEnabled(true), child.controller.setEnabled(true)]);
    const actions = ({ controller, now }: ReturnType<typeof fixture>) => {
      const { view, deadline } = controller.getState();
      return chapterTurnActions(view!, deadline, now());
    };
    expect(actions(adult)).toEqual(["start", "pass"]);
    expect(actions(child)).toEqual([]);
    await child.controller.act("start");
    await child.controller.act("pass");
    expect(child.command).not.toHaveBeenCalled();

    const capturing = view({ phase: "capturing", batonVersion: 2, expiresAt: epoch + 60_000 });
    adult.command.mockResolvedValueOnce(capturing);
    await adult.controller.act("start");
    expect(adult.command).toHaveBeenNthCalledWith(1, payload(view()));
    child.read.mockResolvedValueOnce({ ...capturing, role: "child" });
    await child.controller.refresh();
    expect(child.controller.getState().view?.phase).toBe("capturing");
    expect(actions(adult)).toEqual(["submit", "cancel"]);
    await child.controller.act("submit");
    expect(child.command).not.toHaveBeenCalled();

    const processing = view({ phase: "processing", batonVersion: 3 });
    adult.command.mockResolvedValueOnce(processing);
    await adult.controller.act("submit");
    expect(adult.command).toHaveBeenNthCalledWith(2, {
      ...payload(capturing, "submit"),
      requestId: nextRequestId,
    });
    child.read.mockResolvedValueOnce({ ...processing, role: "child" });
    await child.controller.refresh();
    expect(actions(child)).toEqual([]);

    const advanced = view({ holder: "child", batonVersion: 4, chapterVersion: 5, scene: sample });
    adult.read.mockResolvedValueOnce(advanced);
    child.read.mockResolvedValueOnce({ ...advanced, role: "child" });
    await Promise.all([adult.controller.refresh(), child.controller.refresh()]);
    expect(adult.controller.getState().view?.scene).toEqual(
      child.controller.getState().view?.scene,
    );
    expect(actions(adult)).toEqual([]);
    expect(actions(child)).toEqual(["start", "pass"]);
    child.command.mockResolvedValueOnce({
      ...advanced,
      holder: "remote",
      role: "child",
      batonVersion: 5,
    });
    await child.controller.act("pass");
    expect(child.command).toHaveBeenCalledWith({
      ...payload(advanced, "pass"),
      participantSid: "PA_child",
    });
  });

  it("accepts the current holder’s cancellation and blocks capture actions at the exact expiry", async () => {
    const { controller, read, command, advance } = fixture("child", "PA_child");
    const capturing = view({
      role: "child",
      holder: "child",
      batonVersion: 5,
      phase: "capturing",
      expiresAt: epoch + 1_500,
      scene: sample,
    });
    read.mockResolvedValueOnce(capturing);
    await controller.setEnabled(true);
    expect(turnSecondsRemaining(controller.getState().deadline, epoch)).toBe(2);
    expect(turnSecondsRemaining(controller.getState().deadline, epoch + 1_499)).toBe(1);
    command.mockResolvedValueOnce({
      ...capturing,
      phase: "open",
      batonVersion: 6,
      expiresAt: null,
    });
    await controller.act("cancel");
    expect(command).toHaveBeenCalledWith({
      ...payload(capturing, "cancel"),
      participantSid: "PA_child",
    });
    read.mockResolvedValueOnce(capturing);
    await controller.refresh();
    expect(controller.getState().view).toMatchObject({
      phase: "open",
      batonVersion: 6,
      scene: sample,
    });

    read.mockResolvedValueOnce({ ...capturing, batonVersion: 7 });
    await controller.refresh();
    expect(controller.getState().view).toMatchObject({ phase: "capturing", scene: sample });
    advance(1_500);
    await controller.act("submit");
    await controller.act("cancel");
    expect(turnSecondsRemaining(controller.getState().deadline, epoch + 1_500)).toBe(0);
    expect(command).toHaveBeenCalledTimes(1);
    read.mockResolvedValueOnce({ ...capturing, phase: "open", batonVersion: 8, expiresAt: null });
    await controller.refresh();
    expect(controller.getState().view?.phase).toBe("open");
  });

  it("shows empty, clears on denial, and recovers from a transient read without replaying a command", async () => {
    const { controller, read, command } = fixture();
    const illustrated = view({ batonVersion: 4, scene: sample });
    read.mockResolvedValueOnce(null).mockResolvedValueOnce(illustrated);
    await controller.setEnabled(true);
    expect(controller.getState()).toMatchObject({ status: "empty", view: null });
    await controller.refresh();
    command.mockResolvedValueOnce(null);
    await controller.act("pass");
    expect(controller.getState()).toMatchObject({ status: "denied", view: null, retry: null });
    read.mockRejectedValueOnce(new Error("network fixture")).mockResolvedValueOnce(illustrated);
    await controller.refresh();
    expect(controller.getState()).toMatchObject({ status: "error", view: null, retry: null });
    await controller.refresh();
    expect(controller.getState().view?.scene).toEqual(sample);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it.each([
    { authorityRevision: 9 },
    { authorityRevision: 9, phase: "locked" as const },
    { role: "child" as const },
    { callId: "different_call" },
  ])(
    "clears a visible scene and closes the binding on mismatched authority %o",
    async (foreign) => {
      const { controller, read, command } = fixture();
      const illustrated = view({ batonVersion: 4, scene: sample });
      read.mockResolvedValueOnce(illustrated).mockResolvedValueOnce({ ...illustrated, ...foreign });
      await controller.setEnabled(true);
      await controller.refresh();
      expect(controller.getState()).toMatchObject({ status: "denied", view: null, retry: null });
      await controller.refresh();
      await controller.act("start");
      expect(read).toHaveBeenCalledTimes(2);
      expect(command).not.toHaveBeenCalled();
    },
  );

  it("retries a lost submission response with the exact original ID and version tuple", async () => {
    const { controller, read, command, uuid } = fixture();
    const capturing = view({ phase: "capturing", batonVersion: 2, expiresAt: epoch + 60_000 });
    const processing = view({ phase: "processing", batonVersion: 3 });
    read.mockResolvedValue(capturing);
    await controller.setEnabled(true);
    command
      .mockRejectedValueOnce(new CallServerFailure("unavailable"))
      .mockResolvedValueOnce(processing);
    await controller.act("submit");
    expect(controller.getState()).toMatchObject({ status: "error", view: null, retry: "submit" });
    await controller.refresh();
    await controller.act("cancel");
    expect(command).toHaveBeenCalledTimes(1);
    await controller.retry();
    expect(command.mock.calls).toEqual([
      [payload(capturing, "submit")],
      [payload(capturing, "submit")],
    ]);
    expect(uuid).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ view: processing, retry: null });
  });

  it("resolves a lost response from the advancing server snapshot and requires a new ID for the next action", async () => {
    const { controller, read, command } = fixture();
    await controller.setEnabled(true);
    command.mockRejectedValueOnce(new Error("response lost"));
    await controller.act("start");
    const capturing = view({ phase: "capturing", batonVersion: 2, expiresAt: epoch + 60_000 });
    read.mockResolvedValueOnce(capturing);
    await controller.refresh();
    await controller.retry();
    expect(command).toHaveBeenCalledTimes(1);
    command.mockResolvedValueOnce(view({ batonVersion: 3 }));
    await controller.act("cancel");
    expect(command).toHaveBeenLastCalledWith({
      ...payload(capturing, "cancel"),
      requestId: nextRequestId,
    });
  });

  it("ignores a read initiated before a command and rejects late baton and scene versions independently", async () => {
    const { controller, read, command } = fixture();
    const older = view({ batonVersion: 4, scene: sample });
    const latest = view({
      batonVersion: 6,
      holder: "child",
      scene: { ...sample, art: "stars", version: 2 },
    });
    const returningRead = deferred<ChapterTurnsView | null>();
    read.mockResolvedValueOnce(older).mockReturnValueOnce(returningRead.promise);
    await controller.setEnabled(true);
    const oldRead = controller.refresh();
    command.mockResolvedValueOnce(latest);
    await controller.act("pass");
    returningRead.resolve(null);
    await oldRead;
    expect(controller.getState().view).toEqual(latest);

    for (const stale of [
      older,
      { ...latest, batonVersion: 7, scene: sample },
      { ...latest, batonVersion: 7, scene: null },
      { ...latest, holder: "remote" as const },
      { ...latest, phase: "processing" as const },
    ]) {
      read.mockResolvedValueOnce(stale);
      await controller.refresh();
      expect(controller.getState().view).toEqual(latest);
    }
  });

  it("drops pending work on disconnect and rebinds commands only to a fresh participant", async () => {
    const original = fixture();
    const returningCommand = deferred<ChapterTurnsView | null>();
    await original.controller.setEnabled(true);
    original.command.mockReturnValueOnce(returningCommand.promise);
    const sending = original.controller.act("start");
    expect(original.controller.getState().pending).toBe("start");
    await original.disconnect();
    returningCommand.resolve(
      view({ batonVersion: 2, phase: "capturing", expiresAt: epoch + 60_000 }),
    );
    await sending;
    expect(original.controller.getState()).toMatchObject({
      view: null,
      pending: null,
      retry: null,
    });

    const rejoined = fixture("remote", "PA_fresh");
    const restored = view({ version: 13, batonVersion: 7, scene: sample });
    rejoined.read.mockResolvedValueOnce(restored);
    await rejoined.controller.setEnabled(true);
    expect(rejoined.read).toHaveBeenCalledWith({ ...binding, participantSid: "PA_fresh" });
    expect(rejoined.controller.getState().view).toEqual(restored);
    rejoined.command.mockResolvedValueOnce(null);
    await rejoined.controller.act("pass");
    expect(rejoined.command).toHaveBeenCalledWith({
      ...payload(restored, "pass"),
      participantSid: "PA_fresh",
    });
  });

  it("clears an in-flight read on background and ignores it after foreground resumes", async () => {
    const { controller, read } = fixture();
    const returningRead = deferred<ChapterTurnsView | null>();
    read.mockReturnValueOnce(returningRead.promise).mockResolvedValueOnce(null);
    const initial = controller.setEnabled(true);
    await controller.setEnabled(false);
    await controller.setEnabled(true);
    returningRead.resolve(view({ scene: sample }));
    await initial;
    expect(controller.getState()).toMatchObject({ status: "empty", view: null });
  });

  it.each([
    ["remote", -60_000],
    ["child", 60_000],
  ] as const)(
    "anchors %s capture through clock skew, wall jumps and delayed polls without adding time",
    async (role, skew) => {
      const wallClock = vi.spyOn(Date, "now").mockReturnValue(epoch + skew);
      const { controller, now, advance, read, command } = fixture(role);
      const capture = view({
        role,
        holder: role,
        phase: "capturing",
        batonVersion: 2,
        expiresAt: epoch + 60_000,
      });
      const snapshot = deferred<ChapterTurnsView>();
      read.mockReturnValueOnce(snapshot.promise);
      const initial = controller.setEnabled(true);
      snapshot.resolve(capture);
      await initial;
      expect(turnSecondsRemaining(controller.getState().deadline, now())).toBe(60);

      advance(8_250);
      wallClock.mockReturnValue(epoch - skew * 3);
      const delayed = deferred<ChapterTurnsView>();
      read.mockReturnValueOnce(delayed.promise);
      const poll = controller.refresh();
      advance(2_000);
      delayed.resolve({ ...capture, serverNow: epoch + 7_000 });
      await poll;
      expect(turnSecondsRemaining(controller.getState().deadline, now())).toBe(50);

      read.mockResolvedValueOnce({ ...capture, serverNow: epoch + 1_000 });
      await controller.refresh();
      expect(controller.getState().view?.serverNow).toBe(epoch + 7_000);
      await controller.setEnabled(false);
      expect(controller.getState().deadline).toBeNull();
      advance(49_750);
      read.mockResolvedValueOnce({ ...capture, serverNow: epoch + 59_000 });
      await controller.setEnabled(true);
      expect(turnSecondsRemaining(controller.getState().deadline, now())).toBe(0);
      await controller.act("submit");
      await controller.act("cancel");
      expect(command).not.toHaveBeenCalled();
      expect(wallClock).not.toHaveBeenCalled();
    },
  );

  it("charges command response latency against the capture budget before its first render", async () => {
    const { controller, command, advance, now } = fixture();
    await controller.setEnabled(true);
    const result = deferred<ChapterTurnsView>();
    command.mockReturnValueOnce(result.promise);
    const started = controller.act("start");
    advance(1_200);
    result.resolve(view({ phase: "capturing", batonVersion: 2, expiresAt: epoch + 60_000 }));
    await started;
    expect(turnSecondsRemaining(controller.getState().deadline, now())).toBe(59);
  });

  it.each(["continue", "pause", "ending", "end"] as const)(
    "uses exact versions and a same-ID retry for %s without exposing the decision on the child side",
    async (action) => {
      const adult = fixture();
      const child = fixture("child", "PA_child");
      const checkpointAt = epoch + 900_000;
      const breakView = view({
        holder: "child",
        phase: "checkpoint",
        batonVersion: 3,
        serverNow: checkpointAt,
        scene: sample,
      });
      const outcome = view({
        phase: action === "continue" ? "open" : "locked",
        version: action === "continue" ? breakView.version : breakView.version + 1,
        authorityRevision:
          action === "continue" ? breakView.authorityRevision : breakView.authorityRevision + 1,
        batonVersion: 4,
        chapterVersion: action === "continue" ? 5 : 6,
        serverNow: checkpointAt + 1_000,
        checkpointAt: action === "continue" ? checkpointAt + 300_000 : null,
        scene: sample,
      });
      adult.read.mockResolvedValueOnce(breakView);
      child.read.mockResolvedValueOnce({ ...breakView, role: "child" });
      await Promise.all([adult.controller.setEnabled(true), child.controller.setEnabled(true)]);
      for (const command of ["continue", "pause", "ending", "end", "start", "submit"] as const) {
        await child.controller.act(command);
      }
      expect(child.command).not.toHaveBeenCalled();

      adult.command
        .mockRejectedValueOnce(new Error("response lost"))
        .mockResolvedValueOnce(outcome);
      await adult.controller.act(action);
      expect(adult.controller.getState()).toMatchObject({ status: "error", retry: action });
      await adult.controller.retry();
      expect(adult.command.mock.calls).toEqual([
        [payload(breakView, action)],
        [payload(breakView, action)],
      ]);
      expect(adult.controller.getState()).toMatchObject({ retry: null, view: outcome });

      for (const role of ["remote", "child"] as const) {
        const participantSid = `PA_fresh_${role}`;
        const rejoined = fixture(role, participantSid);
        rejoined.read.mockResolvedValueOnce({ ...outcome, role });
        await rejoined.controller.setEnabled(true);
        expect(rejoined.read).toHaveBeenCalledWith({ ...binding, participantSid });
        expect(rejoined.controller.getState().view).toMatchObject({
          scene: sample,
          phase: outcome.phase,
        });
        rejoined.read.mockResolvedValueOnce({ ...breakView, role });
        await rejoined.controller.refresh();
        expect(rejoined.controller.getState().view?.phase).toBe(outcome.phase);
      }
    },
  );

  it("blocks adult decisions exactly at the hard limit while checkpoint stays pending", async () => {
    const { controller, read, command, advance } = fixture();
    const checkpoint = view({ phase: "checkpoint", serverNow: epoch + 1_799_999, scene: sample });
    read.mockResolvedValueOnce(checkpoint);
    await controller.setEnabled(true);
    advance(1);
    await controller.act("continue");
    await controller.act("end");
    expect(command).not.toHaveBeenCalled();
    const projectedLock = {
      ...checkpoint,
      phase: "locked" as const,
      checkpointAt: null,
      batonVersion: checkpoint.batonVersion + 1,
      serverNow: checkpoint.hardEndAt,
    };
    read.mockResolvedValueOnce(projectedLock);
    await controller.refresh();
    expect(controller.getState()).toMatchObject({ view: projectedLock, deadline: null });
    const committedLock = {
      ...projectedLock,
      version: checkpoint.version + 1,
      authorityRevision: checkpoint.authorityRevision + 1,
      chapterVersion: checkpoint.chapterVersion + 2,
      serverNow: checkpoint.hardEndAt + 1,
    };
    read.mockResolvedValueOnce(committedLock);
    await controller.refresh();
    expect(controller.getState()).toMatchObject({ view: committedLock, deadline: null });
  });
});

describe("illustrated chapter stage", () => {
  it.each(["garden", "ocean", "stars"] as const)(
    "renders the %s artwork and exact disclosed sample caption",
    (art) => {
      const html = render({ view: view({ scene: { ...sample, art, fallback: true } }) });
      expect(html).toContain(`data-art="${art}"`);
      expect(html).toContain(sample.caption);
      expect(html).toContain("Sandbox");
      expect(html).toContain("prewritten samples");
      expect(html).toContain("backup sample illustration");
      expect(html).toContain("Start speaking");
      expect(html).toContain("Pass turn");
    },
  );

  it("shows peer processing, hides holder controls after expiry, and keeps the countdown quiet", () => {
    const peer = render({ view: view({ phase: "processing", role: "child" }) });
    expect(peer).toContain("Loading sample illustration");
    expect(peer).not.toContain("<button");
    const capturing = view({
      holder: "child",
      role: "child",
      phase: "capturing",
      expiresAt: epoch + 3_000,
    });
    const open = render({ view: capturing });
    expect(open).toContain('role="timer" aria-live="off"');
    expect(open).toContain("3 seconds left");
    expect(open).toContain("Submit turn");
    expect(open).toContain("Cancel turn");
    const expired = render({ view: capturing }, epoch + 3_000);
    expect(expired).toContain("Time is up");
    expect(expired).not.toContain("<button");
    expect(render({ status: "denied" })).not.toContain("<figcaption");
  });

  it("renders private adult checkpoint choices even when the child holds the baton", () => {
    const checkpoint = view({ holder: "child", phase: "checkpoint", scene: sample });
    const adult = render({ view: checkpoint });
    const child = render({ view: { ...checkpoint, role: "child" } });
    for (const label of ["Continue story", "Pause and save", "Create an ending", "End now"]) {
      expect(adult).toContain(label);
      expect(child).not.toContain(label);
    }
    expect(adult).toContain('role="group" aria-label="Private adult story choices"');
    expect(child).toContain("Waiting for your grown-up");
    expect(child).not.toContain("<button");
    expect(child).toContain(sample.caption);
    const locked = render({ view: { ...checkpoint, role: "child", phase: "locked" } });
    expect(locked).toContain("Story turns are closed.");
    expect(locked).not.toMatch(/saved|replay is ready/i);
    expect(locked).toContain(sample.caption);
  });
});
