import { describe, expect, it, vi } from "vitest";
import { createLobbyHandoffMedia, type LobbyMediaSource } from "./lobbyHandoffMedia";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const publishing = new Set<LobbyMediaSource>();
  const enable = vi.fn(async (source: LobbyMediaSource, mayPublish: () => boolean) => {
    if (mayPublish()) publishing.add(source);
  });
  const stop = vi.fn((source: LobbyMediaSource) => publishing.delete(source));
  const disable = vi.fn(async (source: LobbyMediaSource) => {
    publishing.delete(source);
  });
  const onLateFailure = vi.fn();
  const media = createLobbyHandoffMedia({ enable, stop, disable, onLateFailure });
  return { publishing, enable, stop, disable, onLateFailure, media };
}

describe("mobile lobby media before handoff", () => {
  it("holds send until both sources are silenced", async () => {
    const { media, publishing, disable } = fixture();
    const micOff = deferred();
    const cameraOff = deferred();
    await media.start();
    expect(publishing).toEqual(new Set(["camera", "microphone"]));
    disable.mockImplementation((source) =>
      source === "camera" ? cameraOff.promise : micOff.promise,
    );
    const send = vi.fn();
    const handoff = media.pause().then(send);
    expect(publishing.size).toBe(0);
    expect(send).not.toHaveBeenCalled();
    cameraOff.resolve();
    await cameraOff.promise;
    expect(send).not.toHaveBeenCalled();
    micOff.resolve();
    await handoff;
    expect(send).toHaveBeenCalledOnce();
  });

  it("blocks late startup and reconnect and leaves denied handoff media off until explicit input", async () => {
    const { media, enable, publishing } = fixture();
    await media.pause();
    await media.start();
    await media.setEnabled("microphone", true);
    expect(enable).not.toHaveBeenCalled();
    media.setPending(false);
    await media.start();
    expect(enable).not.toHaveBeenCalled();
    await media.setEnabled("camera", true);
    expect(publishing).toEqual(new Set(["camera"]));
    publishing.add("microphone");
    media.handlePublication("microphone");
    expect(publishing).toEqual(new Set(["camera"]));
  });

  it("prevents permission work already underway from publishing late", async () => {
    const { media, enable, publishing } = fixture();
    const permission = deferred();
    const entered = deferred();
    enable.mockImplementationOnce(async (source, mayPublish) => {
      entered.resolve();
      await permission.promise;
      if (mayPublish()) publishing.add(source);
    });
    const startup = media.start();
    await entered.promise;
    const send = vi.fn();
    const handoff = media.pause().then(send);
    expect(send).not.toHaveBeenCalled();
    permission.resolve();
    await Promise.all([startup, handoff]);
    expect(publishing.size).toBe(0);
    expect(send).toHaveBeenCalledOnce();
  });

  it("cuts off publication already in flight and keeps suppressing unexpected publication after pause", async () => {
    const { media, enable, publishing, stop } = fixture();
    const publish = deferred();
    const entered = deferred();
    enable.mockImplementationOnce(async (source, mayPublish) => {
      expect(mayPublish()).toBe(true);
      entered.resolve();
      await publish.promise;
      publishing.add(source);
      media.handlePublication(source);
      expect(publishing.has(source)).toBe(false);
    });
    const startup = media.start();
    await entered.promise;
    const handoff = media.pause();
    publish.resolve();
    await Promise.all([startup, handoff]);
    publishing.add("microphone");
    media.handlePublication("microphone");
    expect(stop).toHaveBeenCalledWith("microphone");
    expect(publishing.size).toBe(0);
  });

  it("rejects handoff on failure, still tries both sources, and supports an explicit retry", async () => {
    const { media, disable, publishing } = fixture();
    await media.start();
    disable.mockRejectedValueOnce(new Error("synthetic camera failure"));
    const send = vi.fn();
    media.setPending(true);
    const barrier = media.pause();
    await expect(barrier.then(send)).rejects.toThrow();
    expect(media.pause()).toBe(barrier);
    expect(send).not.toHaveBeenCalled();
    expect(disable).toHaveBeenCalledWith("microphone");
    expect(publishing.size).toBe(0);
    media.setPending(false);
    await media.setEnabled("camera", true);
    expect(publishing).toEqual(new Set(["camera"]));
    await expect(media.pause().then(send)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
  });

  it("stops both devices and rejects if a synchronous capture stop fails", async () => {
    const { media, stop, disable } = fixture();
    stop.mockImplementationOnce(() => {
      throw new Error("synthetic native stop failure");
    });
    await expect(media.pause()).rejects.toThrow();
    expect(stop).toHaveBeenCalledWith("microphone");
    expect(disable).toHaveBeenCalledTimes(2);
  });

  it("rejects a pause if the lobby is disposed while handoff is waiting", async () => {
    const { media, disable, enable } = fixture();
    const drained = deferred();
    disable.mockReturnValue(drained.promise);
    const send = vi.fn();
    const handoff = media.pause().then(send);
    media.dispose();
    drained.resolve();
    await expect(handoff).rejects.toThrow();
    await media.start();
    await media.setEnabled("camera", true);
    expect(enable).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
});
