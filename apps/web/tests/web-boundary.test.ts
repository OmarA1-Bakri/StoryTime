import { afterEach, describe, expect, it, vi } from "vitest";
import { changeChapterBoundary, loadChapterBoundary } from "../app/app/calls/actions";
import {
  BoundaryController,
  boundaryNotice,
  noticeIsPresented,
  speakBoundaryNotice,
  visibleNoticeBox,
} from "../app/app/calls/chapter-boundary";
import type {
  BoundaryCommand,
  BoundaryPresentation,
  BoundaryView,
} from "../app/app/calls/chapter-boundary";
import { CallServerFailure } from "../app/app/calls/model";

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  auth.mockReset();
});

const binding = { callId: "call_fixture", participantSid: "PA_fixture" };
const requestId = "00000000-0000-4000-8000-000000000001";
const available: BoundaryView = {
  callId: binding.callId,
  version: 15,
  authorityRevision: 7,
  role: "remote",
  phase: "available",
  boundaryVersion: 0,
  acknowledgedByMe: false,
  acknowledgedByPeer: false,
  expiresAt: null,
};
const announcing: BoundaryView = {
  ...available,
  phase: "announcing",
  boundaryVersion: 1,
  expiresAt: 2000,
};
const begin: BoundaryCommand = {
  ...binding,
  expectedCallVersion: 15,
  expectedAuthorityRevision: 7,
  expectedBoundaryVersion: 0,
  requestId,
  command: "begin",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(initial = available) {
  let view: BoundaryView | null = initial;
  let foreground = true;
  let presented: BoundaryPresentation = { notice: true, acknowledgement: true };
  let now = 1000;
  const read = vi.fn(async () => view);
  const send = vi.fn(async (_input: BoundaryCommand): Promise<BoundaryView | null> => view);
  const uuid = vi.fn(() => requestId);
  const controller = new BoundaryController(
    binding,
    initial,
    {
      read,
      send,
      isForegroundConnection: () => foreground,
      isPresented: (target) => presented[target],
    },
    () => now,
    uuid,
  );
  await controller.refresh();
  expect(read).not.toHaveBeenCalled();
  controller.setEnabled(true);
  await controller.refresh();
  return {
    controller,
    read,
    send,
    uuid,
    setView: (next: BoundaryView | null) => (view = next),
    background: () => (foreground = false),
    advance: () => (now = 2000),
    present: (next: Partial<BoundaryPresentation>) => {
      presented = { ...presented, ...next };
    },
    observe: (next: BoundaryPresentation) => controller.observePresentation(next),
  };
}

describe("authenticated browser recording notice", () => {
  it("uses exact same-session query and mutation payloads and rejects extra fields", async () => {
    vi.stubEnv("APP_ENV", "development");
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    auth.mockResolvedValue({
      userId: "adult",
      sessionId: "session_fixture",
      getToken: async () => "synthetic",
    });
    const response = (value: unknown) => Response.json({ status: "success", value });
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(response(available))
      .mockResolvedValueOnce(response(announcing))
      .mockResolvedValueOnce(response(null))
      .mockResolvedValueOnce(response({ ...available, recording: true }));
    vi.stubGlobal("fetch", fetcher);
    await expect(loadChapterBoundary("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: available,
    });
    await expect(changeChapterBoundary("session_fixture", begin)).resolves.toEqual({
      ok: true,
      value: announcing,
    });
    await expect(loadChapterBoundary("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: null,
    });
    await expect(loadChapterBoundary("session_fixture", binding)).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    });
    for (const [index, kind, path, args] of [
      [1, "query", "chapterBoundary:read", binding],
      [2, "mutation", "chapterBoundary:command", begin],
    ] as const) {
      expect(fetcher).toHaveBeenNthCalledWith(
        index,
        `https://fixture.convex.cloud/api/${kind}`,
        expect.objectContaining({
          body: JSON.stringify({ path, args: [args], format: "convex_encoded_json" }),
          headers: { Authorization: "Bearer synthetic", "Content-Type": "application/json" },
          cache: "no-store",
        }),
      );
    }
    await expect(loadChapterBoundary("other_session", binding)).resolves.toMatchObject({
      reason: "account_changed",
    });
    await expect(
      changeChapterBoundary("session_fixture", { ...begin, participantSid: "room_fixture" }),
    ).resolves.toMatchObject({
      reason: "invalid",
    });
    expect(fetcher).toHaveBeenCalledTimes(4);
  });

  it.each(["preview", "production"])("does not call Convex in %s", async (environment) => {
    vi.stubEnv("APP_ENV", environment);
    await expect(loadChapterBoundary("session_fixture", binding)).resolves.toEqual({
      ok: true,
      value: null,
    });
    await expect(changeChapterBoundary("session_fixture", begin)).resolves.toEqual({
      ok: true,
      value: null,
    });
    expect(auth).not.toHaveBeenCalled();
  });
});

describe("browser recording notice lifecycle", () => {
  it.each(["remote", "child"] as const)(
    "requires local delivery and explicit acknowledgment from %s",
    async (role) => {
      const local = { ...announcing, role };
      const { controller, send, setView, read } = await fixture({ ...available, role });
      expect(read).toHaveBeenCalledWith(binding);
      setView(local);
      await controller.command("begin");
      if (role === "remote") expect(send).toHaveBeenCalledWith(begin);
      else expect(send).not.toHaveBeenCalled();
      await controller.refresh();
      await controller.command("acknowledge");
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ command: "acknowledge" }));

      const heard = deferred<boolean>();
      const speaking = controller.deliver(() => heard.promise);
      await controller.command("acknowledge");
      expect(controller.getState().delivery).toBe("speaking");
      expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ command: "acknowledge" }));
      heard.resolve(true);
      await speaking;
      expect(controller.getState().delivery).toBe("delivered");
      setView({ ...local, acknowledgedByMe: true });
      await controller.command("acknowledge");
      expect(send).toHaveBeenLastCalledWith({
        ...begin,
        command: "acknowledge",
        expectedBoundaryVersion: 1,
      });
      expect(controller.getState().view).toMatchObject({
        phase: "announcing",
        acknowledgedByMe: true,
      });

      setView({
        ...local,
        phase: "acknowledged",
        acknowledgedByMe: true,
        acknowledgedByPeer: true,
      });
      await controller.refresh();
      expect(controller.getState().view?.phase).toBe("acknowledged");
      await controller.command("cancel");
      expect(send).toHaveBeenLastCalledWith({
        ...begin,
        command: "cancel",
        expectedBoundaryVersion: 1,
      });
    },
  );

  it("discards a read and acknowledgment completing after leave, then requires fresh delivery on rejoin", async () => {
    const { controller, read, send } = await fixture(announcing);
    await controller.deliver(async () => true);
    const oldRead = deferred<BoundaryView>();
    const oldCommand = deferred<BoundaryView>();
    read.mockReturnValueOnce(oldRead.promise);
    send.mockReturnValueOnce(oldCommand.promise);
    const refreshing = controller.refresh();
    const acknowledging = controller.command("acknowledge");
    controller.setEnabled(false);
    controller.setEnabled(true);
    await controller.refresh();
    oldRead.resolve({ ...announcing, phase: "recovering" });
    oldCommand.resolve({ ...announcing, acknowledgedByMe: true });
    await refreshing;
    await acknowledging;
    expect(controller.getState()).toMatchObject({
      view: announcing,
      pending: null,
      delivery: "needed",
    });
    await controller.command("acknowledge");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("lets either side stop while acknowledgment is pending and ignores its late result", async () => {
    const { controller, send, setView } = await fixture({ ...announcing, role: "child" });
    await controller.deliver(async () => true);
    const old = deferred<BoundaryView>();
    send.mockReturnValueOnce(old.promise);
    const pending = controller.command("acknowledge");
    const stopped = { ...announcing, role: "child", phase: "recovering" } as const;
    setView(stopped);
    await controller.command("cancel");
    old.resolve({ ...announcing, role: "child", acknowledgedByMe: true });
    await pending;
    expect(controller.getState()).toMatchObject({
      view: stopped,
      pending: null,
      delivery: "needed",
    });
  });

  it.each(["hidden", "expired", "stopped", "new round"] as const)(
    "blocks acknowledgment after speech completes when %s",
    async (outcome) => {
      const { controller, advance, background, send, setView } = await fixture(announcing);
      const heard = deferred<boolean>();
      const play = vi.fn((_signal: AbortSignal) => heard.promise);
      const speaking = controller.deliver(play);
      if (outcome === "hidden") background();
      if (outcome === "expired") {
        advance();
        controller.expire();
      }
      if (outcome === "stopped" || outcome === "new round") {
        setView(
          outcome === "stopped"
            ? { ...announcing, phase: "recovering" }
            : { ...announcing, boundaryVersion: 2 },
        );
        await controller.refresh();
      }
      heard.resolve(true);
      await speaking;
      await controller.command("acknowledge");
      expect(send).not.toHaveBeenCalled();
      expect(controller.getState().delivery).not.toBe("delivered");
      if (outcome !== "hidden") expect(play.mock.calls[0]?.[0].aborted).toBe(true);
    },
  );

  it("blocks on an unavailable query, mismatched authority, or stale command and refreshes before retry", async () => {
    const { controller, read, send, setView } = await fixture();
    read.mockRejectedValueOnce(new CallServerFailure("denied"));
    await controller.refresh();
    expect(controller.getState()).toMatchObject({ view: null, failure: "denied" });
    setView({ ...available, authorityRevision: 8 });
    await controller.refresh();
    expect(controller.getState()).toMatchObject({ view: null, failure: "stale" });
    await controller.command("begin");
    expect(send).not.toHaveBeenCalled();
    setView(available);
    await controller.refresh();
    send.mockRejectedValueOnce(new CallServerFailure("stale"));
    await controller.command("begin");
    await controller.command("begin");
    expect(send).toHaveBeenCalledTimes(1);
    await controller.refresh();
    await controller.command("begin");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("requires an explicit read-aloud confirmation when local speech is unavailable", async () => {
    const { controller, send } = await fixture(announcing);
    await controller.deliver(speakBoundaryNotice);
    expect(controller.getState().delivery).toBe("unavailable");
    await controller.command("acknowledge");
    expect(send).not.toHaveBeenCalled();
    await controller.deliver(async () => true);
    await controller.command("acknowledge");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ command: "acknowledge" }));
  });

  it("reuses the same exact request ID after a lost response for the same command", async () => {
    const { controller, send, uuid } = await fixture();
    send.mockRejectedValueOnce(new Error("synthetic transport failure"));
    await controller.command("begin");
    expect(controller.getState()).toMatchObject({ view: null, failure: "unavailable" });
    await controller.refresh();
    await controller.command("begin");
    expect(uuid).toHaveBeenCalledOnce();
    expect(send.mock.calls).toEqual([[begin], [begin]]);
  });
});

describe("recording notice presentation", () => {
  it.each(["remote", "child"] as const)(
    "refuses an off-screen %s acknowledgement before the observer reports the scroll, then recovers once visible",
    async (role) => {
      const { controller, send, present, observe } = await fixture({ ...announcing, role });
      await controller.deliver(async () => true);
      expect(controller.getState()).toMatchObject({ delivery: "delivered", notice: "on-screen" });

      // The reported repro: focus the acknowledgement control, scroll notice and control out of
      // the viewport, then press Enter. The IntersectionObserver callback has not run yet, so the
      // dispatch guard has to re-measure synchronously.
      present({ notice: false, acknowledgement: false });
      await controller.command("acknowledge");
      expect(send).not.toHaveBeenCalled();
      expect(controller.getState()).toMatchObject({
        acknowledgementBlocked: true,
        pending: null,
        delivery: "delivered",
        view: { phase: "announcing", acknowledgedByMe: false },
      });

      // Visible recovery: the same keyboard activation now dispatches exactly one acknowledgement.
      present({ notice: true, acknowledgement: true });
      observe({ notice: true, acknowledgement: true });
      expect(controller.getState()).toMatchObject({
        acknowledgementBlocked: false,
        notice: "on-screen",
      });
      await controller.command("acknowledge");
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith({
        ...begin,
        command: "acknowledge",
        expectedBoundaryVersion: 1,
      });
      expect(controller.getState()).toMatchObject({ pending: null, acknowledgementBlocked: false });
    },
  );

  it("keeps a delivery earned on screen while the notice is scrolled away, then acknowledges from the on-screen control", async () => {
    const { controller, send, present, observe } = await fixture(announcing);
    await controller.deliver(async () => true);
    present({ acknowledgement: true, notice: false });
    observe({ notice: false, acknowledgement: true });
    expect(controller.getState()).toMatchObject({ notice: "off-screen", delivery: "delivered" });
    await controller.command("acknowledge");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("refuses to read a notice that is off screen and keeps stop available", async () => {
    const { controller, send, present } = await fixture(announcing);
    present({ notice: false });
    const play = vi.fn(async () => true);
    await controller.deliver(play);
    expect(play).not.toHaveBeenCalled();
    expect(controller.getState()).toMatchObject({ delivery: "needed", notice: "off-screen" });
    await controller.command("acknowledge");
    expect(send).not.toHaveBeenCalled();
    await controller.command("cancel");
    expect(send).toHaveBeenCalledWith({ ...begin, command: "cancel", expectedBoundaryVersion: 1 });
  });

  it("discards a delivery whose notice leaves the screen while it is still being read", async () => {
    const { controller, send, present, observe } = await fixture(announcing);
    const heard = deferred<boolean>();
    const play = vi.fn((_signal: AbortSignal) => heard.promise);
    const speaking = controller.deliver(play);
    expect(controller.getState().delivery).toBe("speaking");

    observe({ notice: false, acknowledgement: true });
    expect(play.mock.calls[0]?.[0].aborted).toBe(true);
    expect(controller.getState()).toMatchObject({ delivery: "needed", notice: "off-screen" });
    heard.resolve(true);
    await speaking;
    expect(controller.getState().delivery).toBe("needed");
    await controller.command("acknowledge");
    expect(send).not.toHaveBeenCalled();

    present({ notice: true, acknowledgement: true });
    observe({ notice: true, acknowledgement: true });
    const replayed = vi.fn(async (_signal: AbortSignal) => true);
    await controller.deliver(replayed);
    expect(controller.getState()).toMatchObject({ delivery: "delivered", notice: "on-screen" });
    await controller.command("acknowledge");
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("notice viewport geometry", () => {
  const viewport = { width: 390, height: 844 };

  it("rejects a notice that is fully scrolled away, collapsed, or off screen", () => {
    expect(noticeIsPresented({ top: -400, left: 0, width: 300, height: 200 }, viewport)).toBe(
      false,
    );
    expect(noticeIsPresented({ top: 900, left: 0, width: 300, height: 200 }, viewport)).toBe(false);
    expect(noticeIsPresented({ top: 0, left: 400, width: 300, height: 200 }, viewport)).toBe(false);
    expect(noticeIsPresented({ top: 0, left: 0, width: 0, height: 0 }, viewport)).toBe(false);
    expect(
      noticeIsPresented({ top: 0, left: 0, width: 300, height: 200 }, { width: 0, height: 0 }),
    ).toBe(false);
  });

  it("requires half the notice, or half a screenful for a notice taller than the viewport", () => {
    expect(noticeIsPresented({ top: 100, left: 0, width: 300, height: 200 }, viewport)).toBe(true);
    // A 24px sliver at the bottom edge is not presentation.
    expect(noticeIsPresented({ top: 820, left: 0, width: 300, height: 200 }, viewport)).toBe(false);
    // Exactly half of the notice meets the floor.
    expect(noticeIsPresented({ top: 744, left: 0, width: 300, height: 200 }, viewport)).toBe(true);
    // At 200% zoom the notice can be taller than the viewport; half a screenful is enough.
    const tall = { top: -200, left: 0, width: 300, height: 1200 };
    expect(visibleNoticeBox(tall, viewport)).toEqual({
      top: 0,
      left: 0,
      width: 300,
      height: 844,
    });
    expect(noticeIsPresented(tall, viewport)).toBe(true);
    expect(noticeIsPresented({ top: -820, left: 0, width: 300, height: 1200 }, viewport)).toBe(
      false,
    );
  });

  it("uses the clipped visible box when an ancestor clips the notice", () => {
    const notice = { top: 40, left: 0, width: 300, height: 200 };
    expect(noticeIsPresented(notice, viewport)).toBe(true);
    expect(noticeIsPresented(notice, viewport, { top: 40, left: 0, width: 300, height: 40 })).toBe(
      false,
    );
  });
});

describe("local speech", () => {
  it("selects only a local English voice, requires speech to finish, and cancels on abort", async () => {
    class Utterance {
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
      voice: unknown;
      lang = "";
      constructor(readonly text: string) {}
    }
    const remote = { localService: false, lang: "en-US" };
    const local = { localService: true, lang: "en-GB" };
    const speak = vi.fn<(utterance: Utterance) => void>();
    const cancel = vi.fn();
    const getVoices = vi.fn(() => [remote]);
    vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
    vi.stubGlobal("speechSynthesis", { getVoices, speak, cancel });
    const abort = new AbortController();
    await expect(speakBoundaryNotice(abort.signal)).resolves.toBe(false);
    expect(speak).not.toHaveBeenCalled();
    getVoices.mockReturnValue([remote, local]);
    const first = speakBoundaryNotice(abort.signal);
    const utterance = speak.mock.calls[0]?.[0];
    expect(utterance).toMatchObject({ text: boundaryNotice, voice: local, lang: "en-GB" });
    utterance?.onend?.();
    await expect(first).resolves.toBe(true);
    const second = speakBoundaryNotice(abort.signal);
    abort.abort();
    expect(cancel).toHaveBeenCalledOnce();
    expect(speak.mock.calls[1]?.[0].onend).toBeNull();
    await expect(second).resolves.toBe(false);
  });
});
