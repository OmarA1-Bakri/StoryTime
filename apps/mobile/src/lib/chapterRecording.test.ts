import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createChapterRecording,
  parseRecordingView,
  type RecordingRequest,
  type RecordingView,
} from "./chapterRecording";
import type { CallId } from "./foregroundCalls";

const callId = "call_recording" as CallId;
const participantSid = "PA_native_remote";

const off: RecordingView = {
  callId,
  version: 4,
  authorityRevision: 2,
  boundaryVersion: 3,
  role: "remote",
  phase: "off",
  canPublish: false,
  canStart: true,
  canStop: false,
  activeStreams: 0,
};
const starting: RecordingView = {
  ...off,
  version: 5,
  phase: "starting",
  canStart: false,
  canStop: true,
};
const recording: RecordingView = {
  ...starting,
  phase: "recording",
  canPublish: true,
  activeStreams: 4,
};

function setup(role: RecordingView["role"] = "remote") {
  const read = vi.fn(async (): Promise<unknown> => off);
  const command = vi.fn(
    async (_request: RecordingRequest, _signal: AbortSignal): Promise<unknown> => starting,
  );
  const setAuthority = vi.fn((_authority: (() => boolean) | null) => undefined);
  const controller = createChapterRecording({ read, command }, vi.fn(), {
    newId: () => "request-id",
  });
  controller.bind({
    callId,
    participantSid,
    role,
    version: 4,
    authorityRevision: 2,
    media: { setAuthority, retry: vi.fn() },
  });
  return { controller, read, command, setAuthority };
}

describe("native recording authority", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("rejects malformed, contradictory, and broadened recording projections", () => {
    expect(parseRecordingView(off)).toEqual(off);
    expect(parseRecordingView({ ...off, boundaryVersion: 0, canStart: false })).not.toBeNull();
    for (const bad of [
      { ...off, canPublish: true },
      { ...off, role: "child" },
      { ...off, token: "unexpected" },
      { ...recording, activeStreams: 5 },
      { ...recording, phase: "ready" },
    ])
      expect(parseRecordingView(bad)).toBeNull();
  });

  it("starts explicitly with the visible boundary and takes media authority only from a fresh read", async () => {
    const { controller, read, command, setAuthority } = setup();
    await controller.refresh();
    await controller.command("start", 2);
    expect(command).not.toHaveBeenCalled();
    command.mockResolvedValueOnce(recording);
    read.mockResolvedValueOnce(starting).mockResolvedValueOnce(recording);
    await controller.command("start", 3);
    expect(command).toHaveBeenCalledWith(
      {
        callId,
        participantSid,
        expectedCallVersion: 4,
        expectedAuthorityRevision: 2,
        expectedBoundaryVersion: 3,
        requestId: "request-id",
        command: "start",
      },
      expect.any(AbortSignal),
    );
    expect(setAuthority).toHaveBeenLastCalledWith(null);
    await controller.refresh();
    expect(setAuthority.mock.lastCall?.[0]?.()).toBe(true);
  });

  it("expires held authority even while a refresh hangs and allows a later recovery read", async () => {
    const { controller, read, setAuthority } = setup();
    read.mockResolvedValueOnce(recording);
    await controller.refresh();
    const allowed = setAuthority.mock.lastCall?.[0];
    expect(allowed?.()).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    read.mockImplementationOnce(() => new Promise(() => undefined));
    const hungRead = controller.refresh();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(allowed?.()).toBe(false);
    expect(setAuthority).toHaveBeenLastCalledWith(null);
    expect(controller.getState()).toMatchObject({ read: "error", view: null });
    await vi.advanceTimersByTimeAsync(3_000);
    await hungRead;
    read.mockResolvedValueOnce(recording);
    await controller.refresh();
    expect(setAuthority.mock.lastCall?.[0]?.()).toBe(true);
  });

  it("ignores a late read after interruption and rejects stale or changed authority", async () => {
    const { controller, read, setAuthority } = setup();
    let resolve!: (value: RecordingView) => void;
    read.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const pending = controller.refresh();
    controller.interrupt();
    resolve(recording);
    await pending;
    expect(setAuthority).toHaveBeenLastCalledWith(null);
    read.mockResolvedValueOnce(recording);
    await controller.refresh();
    for (const revoked of [off, { ...recording, authorityRevision: 3 }, null]) {
      read.mockResolvedValueOnce(revoked);
      await controller.refresh();
      expect(controller.getState().view).toBeNull();
      expect(setAuthority).toHaveBeenLastCalledWith(null);
    }
  });

  it.each([
    { role: "remote", action: "stop" },
    { role: "child", action: "help" },
  ] as const)(
    "$role suspends media before $action and reuses the idempotency key after a failed command",
    async ({ role, action }) => {
      const { controller, command, read, setAuthority } = setup(role);
      const current = { ...recording, role };
      read.mockResolvedValue(current);
      await controller.refresh();
      const allowed = setAuthority.mock.lastCall?.[0];
      command.mockImplementationOnce(async () => {
        expect(allowed?.()).toBe(false);
        throw new Error("offline");
      });
      await controller.command(action);
      expect(controller.getState().commandFailed).toBe(true);
      expect(setAuthority).toHaveBeenLastCalledWith(null);
      const stopped = {
        ...current,
        authorityRevision: 3,
        version: 6,
        phase: "stopped",
        canPublish: false,
        canStop: false,
      };
      command.mockResolvedValueOnce(stopped);
      read.mockResolvedValueOnce(stopped);
      await controller.command(action);
      expect(command.mock.calls[0]?.[0]).toEqual(command.mock.calls[1]?.[0]);
      expect(controller.getState().view?.phase).toBe("stopped");
      expect(setAuthority).toHaveBeenLastCalledWith(null);
    },
  );

  it("keeps polling terminal status with the original SID after the stop advances authority", async () => {
    const { controller, read, setAuthority } = setup();
    read.mockResolvedValueOnce(recording);
    await controller.refresh();
    const allowed = setAuthority.mock.lastCall?.[0];
    const stopping = {
      ...recording,
      phase: "stopping",
      authorityRevision: 3,
      version: 6,
      canPublish: false,
      canStop: false,
    };
    read.mockResolvedValueOnce(stopping);
    controller.finish();
    expect(allowed?.()).toBe(false);
    await controller.refresh();
    expect(controller.getState().view?.phase).toBe("stopping");
    read.mockResolvedValueOnce({ ...stopping, phase: "stopped", activeStreams: 0 });
    await controller.refresh();
    expect(controller.getState().view?.phase).toBe("stopped");
    read.mockResolvedValueOnce(recording);
    await controller.refresh();
    expect(setAuthority).toHaveBeenLastCalledWith(null);
  });
});
