import {
  chapterVaultPageSchema,
  chapterVaultStorageSchema,
} from "@storytime/validators/src/chapterVault";
import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  captionAt,
  chapterStatus,
  openPrivateReplay,
  playbackRenewalDelay,
  readChapterAddress,
  readChapterDetail,
  readReplayCaptions,
  readVaultQuery,
  replayThumbnailUrl,
  replayThumbnailUri,
  reportReplayPlayback,
  type PlaybackReportTransport,
  vaultRouteAccess,
} from "./chapterVault";

const now = 1_800_000_000_000;
const monotonicStart = 500;
const origin = "https://storytime.test";
const route = `${origin}/api/replay/chapter_01`;
it("only derives exact HTTPS thumbnail siblings with valid grant headers", () => {
  const source = {
    uri: route + "/video",
    headers: { Authorization: "Bearer synthetic", "x-storytime-playback-id": "grant_1" },
    useCaching: false,
  } as const;
  expect(replayThumbnailUrl(source)).toBe(route + "/thumbnail");
  for (const uri of [
    route + "/video?x",
    route + "/video#x",
    route + "/video/other",
    route + "/thumbnail",
    source.uri.replace("https", "http"),
    source.uri.replace("chapter_01", ".."),
  ]) {
    expect(replayThumbnailUrl({ ...source, uri })).toBeNull();
  }
  expect(replayThumbnailUrl({ ...source, headers: {} })).toBeNull();
});
it("bounds the decoded preview including the final padded group", () => {
  const prefix = "/9j/" + "A".repeat(349520);
  expect(replayThumbnailUri(prefix + "AA==")).toBeTruthy();
  for (const value of [
    null,
    "",
    prefix + "AAA=",
    prefix + "AAAA",
    "/9j/!!!!",
    "https://storytime.test",
  ]) {
    expect(replayThumbnailUri(value)).toBeNull();
  }
});
const replay = { canPlay: true, durationMs: 12_000, captionCueCount: 2, sizeBytes: 99_000 };
const record = {
  chapterId: "chapter_01",
  profileId: "profile_01",
  createdAt: now - 55_000,
  updatedAt: now,
};
const captions = [
  "WEBVTT",
  "",
  "00:00:01.000 --> 00:00:04.000",
  "Remote adult: The moon is awake.",
  "",
  "00:00:04.000 --> 00:00:08.000",
  "Story (AI-assisted): The story continues.",
  "",
  "",
].join("\n");

describe("native replay playback reports", () => {
  const source = {
    uri: `${route}/video`,
    headers: { Authorization: "Bearer synthetic", "x-storytime-playback-id": "grant_1" },
    useCaching: false,
  } as const;

  function reportFixture(deadline = 5_000) {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    const playback = { source, deadline, captions: [] };
    const transport = {
      reportPlayed: vi
        .fn<NonNullable<PlaybackReportTransport["reportPlayed"]>>()
        .mockResolvedValue(true),
      cancel: vi.fn(),
    };
    const controller = new AbortController();
    return { playback, transport, controller };
  }

  it("passes only the authorized HTTPS sibling and the existing grant headers to the bridge", async () => {
    const { playback, transport, controller } = reportFixture();
    await expect(reportReplayPlayback(playback, transport, controller.signal)).resolves.toBe(true);
    expect(transport.reportPlayed).toHaveBeenCalledOnce();
    expect(transport.reportPlayed).toHaveBeenCalledWith(
      expect.stringMatching(/^played_\d+$/),
      `${route}/played`,
      "Bearer synthetic",
      "grant_1",
    );
    controller.abort();
    expect(transport.cancel).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { ...source, uri: `${route}/video?redirect=test` },
    { ...source, uri: `${route}/video#fragment` },
    { ...source, uri: source.uri.replace("https://", "http://") },
    { ...source, uri: source.uri.replace("chapter_01", "%2e%2e") },
    { ...source, uri: `${route}/played` },
    {
      ...source,
      headers: { ...source.headers, Authorization: "Bearer injected\r\nHeader: value" },
    },
    { ...source, headers: { ...source.headers, "x-storytime-playback-id": "invalid id" } },
  ])("rejects an invalid source before reaching the bridge (%#)", async (invalid) => {
    const { playback, transport, controller } = reportFixture();
    await expect(
      reportReplayPlayback({ ...playback, source: invalid }, transport, controller.signal),
    ).resolves.toBe(false);
    expect(transport.reportPlayed).not.toHaveBeenCalled();
  });

  it("does not send with a missing bridge, stale deadline, or already-cancelled source", async () => {
    const { playback, transport, controller } = reportFixture();
    await expect(reportReplayPlayback(playback, null, controller.signal)).resolves.toBe(false);
    await expect(
      reportReplayPlayback(playback, { cancel: transport.cancel }, controller.signal),
    ).resolves.toBe(false);
    await expect(
      reportReplayPlayback({ ...playback, deadline: 0 }, transport, controller.signal),
    ).resolves.toBe(false);
    controller.abort();
    await expect(reportReplayPlayback(playback, transport, controller.signal)).resolves.toBe(false);
    expect(transport.reportPlayed).not.toHaveBeenCalled();
  });

  it.each([
    { label: "the report timeout", deadline: 5_000, delay: 2_000 },
    { label: "grant expiry", deadline: 700, delay: 700 },
  ])("settles and cancels only the report at $label", async ({ deadline, delay }) => {
    const { playback, transport, controller } = reportFixture(deadline);
    const pending = deferred<boolean>();
    transport.reportPlayed.mockReturnValueOnce(pending.promise);
    const report = reportReplayPlayback(playback, transport, controller.signal);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(transport.cancel).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(report).resolves.toBe(false);
    expect(transport.cancel).toHaveBeenCalledOnce();
    expect(transport.cancel).toHaveBeenCalledWith(transport.reportPlayed.mock.calls[0][0]);
    pending.resolve(true);
    controller.abort();
    expect(transport.reportPlayed).toHaveBeenCalledOnce();
    expect(transport.cancel).toHaveBeenCalledOnce();
  });

  it("cancels a source teardown immediately and drops the bridge's late success", async () => {
    const { playback, transport, controller } = reportFixture();
    const pending = deferred<boolean>();
    transport.reportPlayed.mockReturnValueOnce(pending.promise);
    const report = reportReplayPlayback(playback, transport, controller.signal);
    controller.abort();
    pending.resolve(true);
    await expect(report).resolves.toBe(false);
    expect(transport.cancel).toHaveBeenCalledWith(transport.reportPlayed.mock.calls[0][0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("settles bridge denials and failures without a retry", async () => {
    const { playback, transport, controller } = reportFixture();
    transport.reportPlayed
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("synthetic failure"))
      .mockImplementationOnce(() => {
        throw new Error("synthetic bridge failure");
      });
    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(reportReplayPlayback(playback, transport, controller.signal)).resolves.toBe(
        false,
      );
    }
    expect(transport.reportPlayed).toHaveBeenCalledTimes(3);
    expect(transport.cancel).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

function issue(expiresAt = now + 60_000, playbackId = "grant_1") {
  return Response.json(
    { playbackId, expiresAt },
    { headers: { date: new Date(now).toUTCString() } },
  );
}

function videoResponse() {
  return new Response(null, { headers: { "content-type": "video/mp4" } });
}

function captionResponse(body = captions, length = String(body.length)) {
  return new Response(body, {
    headers: { "content-type": "text/vtt; charset=utf-8", "content-length": length },
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup() {
  const signal = new AbortController();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const getBearer = vi.fn(async () => "default.clerk.token");
  return {
    signal,
    fetch,
    getBearer,
    open: (overrides: Partial<Parameters<typeof openPrivateReplay>[0]> = {}) =>
      openPrivateReplay({
        chapterId: "chapter_01",
        replay,
        apiBaseUrl: origin,
        fetch,
        getBearer,
        signal: signal.signal,
        monotonicNow: () => monotonicStart,
        ...overrides,
      }),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("adult Vault client", () => {
  const adult = { userId: "user_adult", sessionId: "sess_adult" };
  const access = {
    focused: true,
    foreground: true,
    authLoaded: true,
    signedIn: true,
    account: adult,
    session: adult,
    offline: false,
  };

  it("gates data through loading, sign out, and a matching adult session", () => {
    expect(vaultRouteAccess({ ...access, authLoaded: false })).toBe("loading");
    expect(vaultRouteAccess({ ...access, signedIn: false })).toBe("denied");
    expect(vaultRouteAccess({ ...access, session: null })).toBe("denied");
    expect(vaultRouteAccess(access)).toBe("ready");
  });

  it("closes access while the Clerk account or session rotates", () => {
    const other = { userId: "user_other", sessionId: "sess_other" };
    expect(vaultRouteAccess({ ...access, account: other })).toBe("denied");
    expect(vaultRouteAccess({ ...access, account: { ...adult, sessionId: "sess_new" } })).toBe(
      "denied",
    );
    expect(vaultRouteAccess({ ...access, account: other, session: other })).toBe("ready");
  });

  it("suspends access on navigation blur, app interruption, and network loss", () => {
    expect(vaultRouteAccess({ ...access, focused: false })).toBe("inactive");
    expect(vaultRouteAccess({ ...access, foreground: false })).toBe("inactive");
    expect(vaultRouteAccess({ ...access, offline: true })).toBe("offline");
  });

  it("handles loading, empty results, retryable faults, and a subsequent successful query", () => {
    const values = { page: [], continueCursor: "", isDone: true };
    const validate = chapterVaultPageSchema.parse;
    expect(readVaultQuery(() => undefined, validate)).toEqual({ kind: "loading" });
    expect(
      readVaultQuery(() => {
        throw new Error("private server detail");
      }, validate),
    ).toEqual({ kind: "error" });
    expect(readVaultQuery(() => values, validate)).toEqual({ kind: "ready", value: values });
  });

  it("reports authorization denials without exposing server data", () => {
    const get = () => {
      throw new ConvexError({ code: "vault_access_denied", private: "discard" });
    };
    expect(readVaultQuery(get, chapterVaultPageSchema.parse)).toEqual({ kind: "denied" });
  });

  it("keeps storage unavailable distinct from zero usage", () => {
    const empty = { usedBytes: null, limitBytes: null, calculatedAt: null };
    const zero = { usedBytes: 0, limitBytes: 1_000, calculatedAt: now };
    expect(readVaultQuery(() => empty, chapterVaultStorageSchema.parse)).toEqual({
      kind: "ready",
      value: empty,
    });
    expect(readVaultQuery(() => zero, chapterVaultStorageSchema.parse)).toEqual({
      kind: "ready",
      value: zero,
    });
    expect(
      readVaultQuery(() => ({ ...zero, usedBytes: -1 }), chapterVaultStorageSchema.parse),
    ).toEqual({ kind: "error" });
  });

  it.each(
    [undefined, [], ["chapter_01"], "../chapter_01", "chapter?token=synthetic", "//other.test"].map(
      (id) => ({ id }),
    ),
  )("rejects an invalid route id ($id)", ({ id }) => expect(readChapterAddress(id)).toBeNull());

  it("accepts the authorized ID and rejects a different chapter or untrusted extra fields", () => {
    expect(readChapterAddress("chapter_01")).toBe("chapter_01");
    expect(readChapterDetail(null, "chapter_01")).toBeNull();
    expect(() => readChapterDetail({ ...record, status: "READY", replay }, "chapter_02")).toThrow();
    expect(() =>
      readChapterDetail(
        { ...record, status: "READY", replay: { ...replay, originUrl: "https://origin.test" } },
        "chapter_01",
      ),
    ).toThrow();
  });

  it.each([
    ["PROCESSING", "Preparing"],
    ["RECOVERABLE_FAILURE", "couldn’t be prepared"],
    ["DELETING", "being removed"],
  ])("presents %s without a playable rendition", (status, copy) => {
    const entry = readChapterDetail({ ...record, status, replay: null }, record.chapterId);
    expect(entry).not.toBeNull();
    if (!entry) throw new Error("missing validated result");
    expect(chapterStatus(entry)).toContain(copy);
  });
});

describe("native authorized replay requests", () => {
  it("keeps session credentials in headers and uses the configured gateway without cache", async () => {
    const { fetch, open } = setup();
    fetch
      .mockResolvedValueOnce(issue())
      .mockResolvedValueOnce(videoResponse())
      .mockResolvedValueOnce(captionResponse());
    const result = await open();
    expect(result).toMatchObject({
      kind: "ready",
      source: {
        uri: `${route}/video`,
        headers: {
          Authorization: "Bearer default.clerk.token",
          "x-storytime-playback-id": "grant_1",
        },
        useCaching: false,
      },
      deadline: monotonicStart + 59_000,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${route}/session`,
      `${route}/video`,
      `${route}/captions`,
    ]);
    for (const [, request] of fetch.mock.calls) {
      expect(request).toMatchObject({ cache: "no-store", credentials: "omit", redirect: "error" });
      expect(request?.headers).toMatchObject({ Authorization: "Bearer default.clerk.token" });
    }
    expect(fetch.mock.calls[0][1]).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer default.clerk.token" },
    });
    expect(fetch.mock.calls[0][1]?.headers).not.toHaveProperty("x-storytime-playback-id");
    expect(fetch.mock.calls[1][1]).toMatchObject({
      method: "HEAD",
      headers: { "x-storytime-playback-id": "grant_1" },
    });
    expect(fetch.mock.calls[2][1]?.headers).toMatchObject({ "x-storytime-playback-id": "grant_1" });
  });

  it("renews at the earlier server expiry with fresh header credentials", async () => {
    const { fetch, getBearer, open } = setup();
    getBearer.mockResolvedValueOnce("first.clerk.token").mockResolvedValueOnce("next.clerk.token");
    fetch
      .mockResolvedValueOnce(issue())
      .mockResolvedValueOnce(videoResponse())
      .mockResolvedValueOnce(issue(now + 65_000, "grant_2"))
      .mockResolvedValueOnce(videoResponse());
    const input = { replay: { ...replay, captionCueCount: 0 } };
    const first = await open(input);
    const second = await open(input);
    expect(first).toMatchObject({ kind: "ready", deadline: monotonicStart + 59_000, captions: [] });
    expect(second).toMatchObject({
      kind: "ready",
      source: {
        headers: { "x-storytime-playback-id": "grant_2", Authorization: "Bearer next.clerk.token" },
      },
      deadline: monotonicStart + 64_000,
    });
    expect(playbackRenewalDelay(now + 60_000, now)).toBe(58_000);
    expect(playbackRenewalDelay(now, now)).toBe(0);
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("rejects an unavailable replay before obtaining any bearer", async () => {
    const { fetch, getBearer, open } = setup();
    await expect(open({ replay: { ...replay, canPlay: false } })).resolves.toEqual({
      kind: "denied",
    });
    expect(getBearer).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    "http://api.example.test",
    "http://localhost:3000",
    "https://user@storytime.test",
    "https://storytime.test?token=synthetic",
  ])("declines noncanonical origins (%s) before retrieving a session token", async (apiBaseUrl) => {
    const { fetch, getBearer, open } = setup();
    await expect(open({ apiBaseUrl })).resolves.toEqual({ kind: "unavailable" });
    expect(getBearer).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, "expired"],
    [403, "denied"],
    [404, "denied"],
    [429, "limited"],
    [503, "unavailable"],
  ])("does not build a playable source for gateway HTTP %i", async (status, kind) => {
    const { fetch, open } = setup();
    fetch.mockResolvedValueOnce(new Response(null, { status }));
    await expect(open()).resolves.toEqual({ kind });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0, "expired"],
    [3_000, "expired"],
    [6_000, "expired"],
  ])("drops an unusable playback deadline (%i ms)", async (remaining, kind) => {
    const { fetch, open } = setup();
    fetch.mockResolvedValueOnce(issue(now + remaining));
    await expect(open()).resolves.toEqual({ kind });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("caps the server lifetime and ignores early and late device wall clocks", async () => {
    const { fetch, open } = setup();
    const wall = vi.spyOn(Date, "now");
    const input = { replay: { ...replay, captionCueCount: 0 } };
    try {
      for (const skew of [-3600_000, 3600_000]) {
        wall.mockReturnValue(now + skew);
        fetch.mockResolvedValueOnce(issue(now + 400_000)).mockResolvedValueOnce(videoResponse());
        await expect(open(input)).resolves.toMatchObject({
          kind: "ready",
          deadline: monotonicStart + 300_000,
        });
      }
    } finally {
      wall.mockRestore();
    }
  });

  it.each([null, "not a date"])(
    "fails closed for a missing or invalid HTTP Date (%s)",
    async (date) => {
      const { fetch, open } = setup();
      const issued = issue();
      if (date === null) issued.headers.delete("date");
      else issued.headers.set("date", date);
      fetch.mockResolvedValueOnce(issued);
      await expect(open()).resolves.toEqual({ kind: "unavailable" });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("charges a delayed grant response against its remaining lifetime", async () => {
    const { fetch, open } = setup();
    const started = deferred<void>();
    const pending = deferred<Response>();
    let clock = monotonicStart;
    fetch.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const request = open({ monotonicNow: () => clock });
    await started.promise;
    clock += 4_000;
    pending.resolve(issue(now + 7_000));
    await expect(request).resolves.toEqual({ kind: "expired" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not publish a source whose authorization elapsed while fetching captions", async () => {
    const { fetch, open } = setup();
    const started = deferred<void>();
    const pending = deferred<Response>();
    let clock = monotonicStart;
    fetch
      .mockResolvedValueOnce(issue(now + 8_000))
      .mockResolvedValueOnce(videoResponse())
      .mockImplementationOnce(() => {
        started.resolve();
        return pending.promise;
      });
    const request = open({ monotonicNow: () => clock });
    await started.promise;
    clock += 8_000;
    pending.resolve(captionResponse());
    await expect(request).resolves.toEqual({ kind: "expired" });
  });

  it("blocks a changed or redirected session response before any media request", async () => {
    const { fetch, open } = setup();
    const redirect = issue();
    Object.defineProperty(redirect, "url", { value: "https://private-origin.test/video" });
    fetch.mockResolvedValueOnce(redirect);
    await expect(open()).resolves.toEqual({ kind: "unavailable" });
    fetch.mockResolvedValueOnce(issue(now + 60_000, "untrusted\nheader"));
    await expect(open()).resolves.toEqual({ kind: "unavailable" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("releases the attempt on a video denial and supports a fresh authorized retry", async () => {
    const { fetch, open } = setup();
    fetch.mockResolvedValueOnce(issue()).mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(open()).resolves.toEqual({ kind: "denied" });
    expect(fetch).toHaveBeenCalledTimes(2);
    fetch
      .mockResolvedValueOnce(issue())
      .mockResolvedValueOnce(videoResponse())
      .mockResolvedValueOnce(captionResponse());
    expect((await open()).kind).toBe("ready");
  });

  it("fails closed if caption authorization changes after the video preflight", async () => {
    const { fetch, open } = setup();
    fetch
      .mockResolvedValueOnce(issue())
      .mockResolvedValueOnce(videoResponse())
      .mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(open()).resolves.toEqual({ kind: "denied" });
  });

  it("rejects improperly sized caption responses", async () => {
    const { fetch, open } = setup();
    fetch
      .mockResolvedValueOnce(issue())
      .mockResolvedValueOnce(videoResponse())
      .mockResolvedValueOnce(captionResponse(captions, "1048577"));
    await expect(open()).resolves.toEqual({ kind: "unavailable" });
  });

  it("abandons an old account's token request on a route interruption", async () => {
    const { fetch, open, signal } = setup();
    const token = deferred<string>();
    const request = open({ getBearer: () => token.promise });
    signal.abort();
    await expect(request).resolves.toEqual({ kind: "cancelled" });
    token.resolve("late.clerk.token");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("discards a late media response following background teardown", async () => {
    const { fetch, open, signal } = setup();
    const started = deferred<AbortSignal>();
    const pending = deferred<Response>();
    fetch.mockResolvedValueOnce(issue()).mockImplementationOnce((_, init) => {
      if (!init?.signal) throw new Error("missing cancellation");
      started.resolve(init.signal);
      return pending.promise;
    });
    const request = open();
    const fetchSignal = await started.promise;
    signal.abort();
    expect(fetchSignal.aborted).toBe(true);
    pending.resolve(videoResponse());
    await expect(request).resolves.toEqual({ kind: "cancelled" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("bounds an unresponsive token refresh", async () => {
    vi.useFakeTimers();
    const { fetch, open } = setup();
    const request = open({ getBearer: () => deferred<string>().promise });
    await vi.advanceTimersByTimeAsync(12_000);
    await expect(request).resolves.toEqual({ kind: "unavailable" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("replay captions", () => {
  it("preserves speaker and AI provenance labels and synchronizes at exact cue transitions", () => {
    const cues = readReplayCaptions(captions.replaceAll("\n", "\r\n"), 2, 12_000);
    expect(cues).toHaveLength(2);
    if (!cues) throw new Error("missing caption cues");
    expect(captionAt(cues, 0.999)).toBe("");
    expect(captionAt(cues, 1)).toBe("Remote adult: The moon is awake.");
    expect(captionAt(cues, 4)).toBe("Story (AI-assisted): The story continues.");
    expect(captionAt(cues, 8)).toBe("");
  });

  it.each([
    captions.replace("WEBVTT", "HTML"),
    captions.replace("00:00:04.000 --> 00:00:08.000", "00:00:03.999 --> 00:00:08.000"),
    captions.replace("00:00:08.000", "00:00:12.001"),
    captions.replace("The moon is awake.", "<script>invalid</script>"),
  ])("rejects invalid reviewed caption data", (input) => {
    expect(readReplayCaptions(input, 2, 12_000)).toBeNull();
  });

  it("rejects an incomplete valid transcript", () => {
    expect(readReplayCaptions(captions, 3, 12_000)).toBeNull();
  });
});
