import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readVault } from "../app/app/library/actions";
import { watchPlayback, watchVault, type Snapshot } from "../app/app/library/model";
const auth = vi.hoisted(() => vi.fn());
vi.mock("@clerk/nextjs/server", () => ({ auth }));
const request = vi.fn<typeof fetch>();
const owner = { familyId: "family" };
const guardian = { ...owner, profileId: "profile" };
const entry = {
  chapterId: "chapter",
  profileId: "profile",
  createdAt: 10,
  updatedAt: 11,
  status: "PROCESSING",
  replay: null,
};
const page = { page: [entry], isDone: true, continueCursor: "" };
const storage = { usedBytes: 42, limitBytes: null, calculatedAt: 1 };
const selection = { chapterId: "chapter" };
const read = () => readVault("session", selection);
function reply(value: unknown) {
  request.mockResolvedValueOnce(Response.json({ status: "success", value }));
}
beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://synthetic.invalid");
  vi.stubGlobal("fetch", request);
  auth.mockResolvedValue({
    sessionId: "session",
    userId: "adult",
    getToken: async () => "synthetic",
  });
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("private Library", () => {
  it("requires the same adult session before reading", async () => {
    expect(await readVault("other", selection)).toEqual({ kind: "denied" });
    auth.mockResolvedValueOnce({ sessionId: "session", userId: null });
    expect(await read()).toEqual({ kind: "denied" });
    expect(await readVault("session", { chapterId: "../video" })).toEqual({ kind: "denied" });
    expect(request).not.toHaveBeenCalled();
  });
  it("keeps empty scopes distinct from failed reads", async () => {
    reply([]);
    expect(await readVault("session", {})).toEqual({ kind: "list", scopes: [] });
    request.mockRejectedValueOnce(new Error("private provider failure"));
    expect(await readVault("session", {})).toEqual({ kind: "unavailable" });
  });
  it("loads an owner page and storage without caching or redirecting", async () => {
    reply([owner]);
    reply(page);
    reply(storage);
    expect(await readVault("session", { cursor: "next" })).toMatchObject({
      kind: "list",
      storage,
      page,
    });
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toMatchObject({
      path: "chapterVault:list",
      args: [{ familyId: "family", paginationOpts: { numItems: 12, cursor: "next" } }],
    });
    for (const [url, options] of request.mock.calls) {
      expect(url).toBe("https://synthetic.invalid/api/query");
      expect(options).toMatchObject({ cache: "no-store", redirect: "error", method: "POST" });
    }
  });
  it("never loads owner storage for a guardian or widens their scope", async () => {
    reply([guardian]);
    reply(page);
    expect(await readVault("session", {})).toMatchObject({ kind: "list", page });
    expect(request).toHaveBeenCalledTimes(2);
    reply([guardian]);
    expect(await readVault("session", { scope: owner })).toEqual({ kind: "denied" });
    reply([guardian]);
    reply({ ...page, page: [{ ...entry, profileId: "other" }] });
    expect(await readVault("session", {})).toEqual({ kind: "denied" });
  });
  it.each(["PROCESSING", "RECOVERABLE_FAILURE", "DELETING"])(
    "keeps %s non-playable",
    async (status) => {
      reply({ ...entry, status });
      expect(await read()).toEqual({ kind: "detail", entry: { ...entry, status } });
    },
  );
  it("rejects unexpected origins and mismatched chapters before rendering", async () => {
    const ready = {
      ...entry,
      status: "READY",
      replay: { durationMs: 9000, sizeBytes: 900, captionCueCount: 1, canPlay: true },
    };
    reply(ready);
    reply({ ...ready, origin: "private" });
    reply({ ...ready, chapterId: "other" });
    reply(null);
    expect(await read()).toEqual({ kind: "detail", entry: ready });
    expect(await read()).toEqual({ kind: "unavailable" });
    expect(await read()).toEqual({ kind: "denied" });
    expect(await read()).toEqual({ kind: "denied" });
  });
  it("clears on a child handoff or revoked authorization", async () => {
    reply(entry);
    request.mockResolvedValueOnce(
      Response.json(
        { status: "error", errorData: { code: "vault_access_denied" } },
        { status: 560 },
      ),
    );
    vi.useFakeTimers();
    const publish = vi.fn();
    const stop = watchVault(read, publish);
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenLastCalledWith({ kind: "detail", entry });
    await vi.advanceTimersByTimeAsync(5000);
    expect(publish).toHaveBeenLastCalledWith({ kind: "denied" });
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
  it("ignores late results after a retry or media denial", async () => {
    let resolve!: (snapshot: Snapshot) => void;
    const pending = new Promise<Snapshot>((done) => {
      resolve = done;
    });
    const publish = vi.fn();
    const stop = watchVault(() => pending, publish);
    stop();
    resolve({ kind: "list", scopes: [owner] });
    await pending;
    await Promise.resolve();
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("browser playback grant", () => {
  const base = "/api/replay/chapter";
  const serverTime = Date.UTC(2026, 11, 14);
  const date = new Date(serverTime).toUTCString();
  const success = (offset = 60_000) =>
    Response.json({ expiresAt: serverTime + offset }, { headers: { Date: date } });
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  });
  it("discards the initial grant if replaced while its body is being read", async () => {
    let finish!: (value: { expiresAt: number }) => void;
    const body = new Promise<{ expiresAt: number }>((resolve) => {
      finish = resolve;
    });
    const oldGrant = success();
    const readBody = vi.spyOn(oldGrant, "json").mockReturnValue(body);
    request.mockResolvedValueOnce(oldGrant).mockResolvedValueOnce(success());
    const ready = vi.fn();
    const nextReady = vi.fn();
    const fail = vi.fn();
    const stop = watchPlayback(base, ready, fail);
    await vi.advanceTimersByTimeAsync(0);
    expect(readBody).toHaveBeenCalledTimes(1);
    expect(ready).not.toHaveBeenCalled();
    stop();
    expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    const stopNext = watchPlayback("/api/replay/replacement", nextReady, fail);
    await vi.advanceTimersByTimeAsync(0);
    finish({ expiresAt: serverTime + 60_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(nextReady).toHaveBeenCalledTimes(1);
    expect(ready).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(1);
    stopNext();
  });
  it.each([-1, 12000, 18999, 301001])(
    "does not mount for an invalid expiry offset %i",
    async (offset) => {
      request.mockResolvedValueOnce(success(offset));
      const ready = vi.fn(),
        fail = vi.fn();
      const stop = watchPlayback(base, ready, fail);
      await vi.advanceTimersByTimeAsync(0);
      expect(ready).not.toHaveBeenCalled();
      expect(fail).toHaveBeenCalledWith(false);
      expect(vi.getTimerCount()).toBe(0);
      stop();
    },
  );
  it.each([null, "invalid", "0", "2026-12-14", "Invalid Date"])(
    "fails closed for HTTP Date %s",
    async (header) => {
      request.mockResolvedValueOnce(
        Response.json(
          { expiresAt: serverTime + 60000 },
          { headers: header ? { Date: header } : {} },
        ),
      );
      const ready = vi.fn(),
        fail = vi.fn();
      const stop = watchPlayback(base, ready, fail);
      await vi.advanceTimersByTimeAsync(0);
      expect(ready).not.toHaveBeenCalled();
      expect(fail).toHaveBeenCalledWith(false);
      expect(vi.getTimerCount()).toBe(0);
      stop();
    },
  );
  it.each([-60000, 60000])(
    "uses server time despite %i ms skew and a wall clock jump during the request",
    async (skew) => {
      vi.setSystemTime(serverTime + skew);
      let finish!: (value: Response) => void;
      request
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        )
        .mockResolvedValueOnce(success());
      const ready = vi.fn(),
        fail = vi.fn();
      const stop = watchPlayback(base, ready, fail);
      await vi.advanceTimersByTimeAsync(4500);
      vi.setSystemTime(serverTime - skew);
      finish(success(300_999));
      await vi.advanceTimersByTimeAsync(0);
      expect(ready).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(300_999 - 1000 - 4500 - 15000 - 1);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      expect(fail).not.toHaveBeenCalled();
      stop();
    },
  );
  it.each([30001, 30000])(
    "renews within the rotation window for %i ms remaining",
    async (offset) => {
      request.mockResolvedValueOnce(success(offset)).mockResolvedValueOnce(success(300000));
      const ready = vi.fn(),
        fail = vi.fn();
      const stop = watchPlayback(base, ready, fail);
      await vi.advanceTimersByTimeAsync(offset - 16001);
      expect(request).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(request).toHaveBeenCalledTimes(2);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(fail).not.toHaveBeenCalled();
      stop();
    },
  );
  it("stops after a delayed renewal with insufficient lifetime", async () => {
    let finish!: (value: Response) => void;
    request.mockResolvedValueOnce(success()).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const ready = vi.fn(),
      fail = vi.fn();
    const stop = watchPlayback(base, ready, fail);
    await vi.advanceTimersByTimeAsync(44000 + 7000);
    finish(success(25000));
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(fail).toHaveBeenCalledWith(false);
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });
  it("renews in place then clears on a denied renewal", async () => {
    request
      .mockImplementationOnce(async () => success())
      .mockImplementationOnce(async () => success())
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    const ready = vi.fn(),
      fail = vi.fn(),
      grant = vi.fn();
    const stop = watchPlayback(base, ready, fail, grant);
    await vi.advanceTimersByTimeAsync(44000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledWith(
      base + "/session",
      expect.objectContaining({
        method: "POST",
        cache: "no-store",
        redirect: "error",
        credentials: "same-origin",
      }),
    );
    expect(ready).toHaveBeenCalledTimes(1);
    expect(grant.mock.calls).toEqual([
      [null],
      [{ deadline: 59000 }],
      [null],
      [{ deadline: 103000 }],
    ]);
    expect(fail).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(44000);
    expect(grant).toHaveBeenLastCalledWith(null);
    expect(fail).toHaveBeenCalledWith(true);
    stop();
  });
  it("discards a late renewal when access is lost", async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    request.mockResolvedValueOnce(success()).mockReturnValueOnce(pending);
    const ready = vi.fn(),
      fail = vi.fn();
    const stop = watchPlayback(base, ready, fail);
    await vi.advanceTimersByTimeAsync(44000);
    expect(request).toHaveBeenCalledTimes(2);
    stop();
    expect(request.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    const nextReady = vi.fn(),
      nextFail = vi.fn();
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    const stopNext = watchPlayback("/api/replay/other", nextReady, nextFail);
    await vi.advanceTimersByTimeAsync(0);
    expect(nextFail).toHaveBeenCalledWith(true);
    finish(success());
    await vi.advanceTimersByTimeAsync(60000);
    expect(request).toHaveBeenCalledTimes(3);
    expect(nextReady).not.toHaveBeenCalled();
    stopNext();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });
});
