import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import {
  chapterEntryPhase,
  chapterPresence,
  chapterRoomConnectOptions,
  chapterTokenFailureMessage,
  createChapterEntryCoordinator,
  initialChapterEntryState,
  parseChapterEntryView,
  parseChapterJoinGrant,
  parseChapterRead,
  requestChapterToken,
  type ChapterEntryView,
  type ChapterJoinGrant,
  type ChapterRoomHandle,
  type ChapterRoomInput,
  type ChapterTokenFailure,
  type ChapterTokenSource,
  type ChapterTokenResult,
} from "./chapterEntry";
import { callActions, type CallId, type CallView } from "./foregroundCalls";
import type { RecordingTransport, RecordingView } from "./chapterRecording";

const callId = "call_chapter_1" as CallId;
const account = "adult_session_1";

function chapterView(overrides: Partial<ChapterEntryView> = {}): ChapterEntryView {
  return {
    callId,
    version: 4,
    authorityRevision: 2,
    role: "remote",
    stage: "ready",
    remotePresent: false,
    childPresent: false,
    ...overrides,
  };
}

function grant(overrides: Partial<ChapterJoinGrant> = {}): ChapterJoinGrant {
  return {
    token: "livekit-join-token",
    serverUrl: "wss://livekit.example.test",
    expiresAt: 30_000,
    ...overrides,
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

type TokenArgs = Parameters<ChapterTokenSource["fetch"]>[0];

type SetupOptions = {
  view?: ChapterEntryView | null;
  tokenResult?: ChapterTokenResult;
  now?: number;
  recording?: RecordingTransport;
};

function setup(options: SetupOptions = {}) {
  const handle: ChapterRoomHandle = {
    localParticipantSid: "PA_local_adult_1",
    stop: vi.fn(async () => undefined),
  };
  const transport = {
    read: vi.fn(async (_args: { callId: CallId }): Promise<unknown> =>
      options.view === undefined ? chapterView() : options.view,
    ),
  } satisfies { read(args: { callId: CallId }): Promise<unknown> };
  const tokens = {
    fetch: vi.fn(
      async (_args: TokenArgs, _signal: AbortSignal): Promise<ChapterTokenResult> =>
        options.tokenResult ?? { ok: true, grant: grant() },
    ),
  } satisfies ChapterTokenSource;
  const room = {
    connect: vi.fn(async (_input: ChapterRoomInput): Promise<ChapterRoomHandle> => handle),
  };
  const clock = { now: options.now ?? 10_000 };
  const coordinator = createChapterEntryCoordinator({
    transport,
    tokens,
    room,
    recording: options.recording,
    now: () => clock.now,
  });
  return { coordinator, transport, tokens, room, handle, clock };
}

it("keeps the existing SID and room when activation closes the waiting projection", async () => {
  const active: RecordingView = {
    callId,
    version: 5,
    authorityRevision: 2,
    boundaryVersion: 1,
    role: "remote",
    phase: "starting",
    canPublish: false,
    canStart: false,
    canStop: true,
    activeStreams: 0,
  };
  const recording = {
    read: vi.fn(async (): Promise<RecordingView | null> => null),
    command: vi.fn(),
  };
  const context = await joined({ recording });
  try {
    await context.coordinator.refresh();
    context.transport.read.mockResolvedValueOnce(null);
    recording.read.mockResolvedValueOnce(null).mockResolvedValueOnce(active);
    await context.coordinator.refresh();
    expect(recording.read).toHaveBeenLastCalledWith(
      { callId, participantSid: context.handle.localParticipantSid },
      expect.any(AbortSignal),
    );
    expect(context.handle.stop).not.toHaveBeenCalled();
    expect(context.room.connect).toHaveBeenCalledTimes(1);
    expect(context.coordinator.getState()).toMatchObject({
      connection: "connected",
      recordingActivated: true,
      recording: { view: active },
    });
    const stopping: RecordingView = {
      ...active,
      version: 6,
      authorityRevision: 3,
      phase: "stopping",
      canStop: false,
    };
    recording.read.mockResolvedValue(stopping);
    context.coordinator.setCallAuthority(3, true);
    await context.coordinator.refresh();
    expect(context.coordinator.getState().recording.view?.phase).toBe("stopping");
    expect(context.handle.stop).not.toHaveBeenCalled();
    context.coordinator.setForeground(false);
    expect(context.handle.stop).toHaveBeenCalledTimes(1);
    expect(context.coordinator.getState().recording.view).toBeNull();
  } finally {
    context.coordinator.dispose();
  }
});

async function openReady(options: SetupOptions = {}) {
  const context = setup(options);
  context.coordinator.bindAccount(account);
  await context.coordinator.open(callId);
  await context.coordinator.setEnabled(true);
  expect(context.coordinator.getState().access.kind).toBe(
    options.view === null ? "unavailable" : "available",
  );
  return context;
}

async function joined(options: SetupOptions = {}) {
  const context = await openReady(options);
  const outcome = await context.coordinator.join();
  expect(outcome).toEqual({ kind: "applied" });
  return context;
}

describe("chapter payload boundaries", () => {
  it("accepts only the exact seven-field chapter view", () => {
    expect(parseChapterEntryView(chapterView())).toEqual(chapterView());
    for (const corrupt of [
      null,
      [],
      { ...chapterView(), extra: true },
      { ...chapterView(), callId: "" },
      { ...chapterView(), callId: "call 1" },
      { ...chapterView(), version: 0 },
      { ...chapterView(), version: 1.5 },
      { ...chapterView(), authorityRevision: -1 },
      { ...chapterView(), role: "adult" },
      { ...chapterView(), stage: "active" },
      { ...chapterView(), remotePresent: "yes" },
      { ...chapterView(), childPresent: undefined },
    ]) {
      expect(parseChapterEntryView(corrupt)).toBeNull();
    }
  });

  it("treats null as no available entry and malformed data as invalid", () => {
    expect(parseChapterRead(null)).toEqual({ kind: "unavailable" });
    expect(parseChapterRead(chapterView())).toEqual({
      kind: "available",
      view: chapterView(),
    });
    expect(parseChapterRead(undefined)).toEqual({ kind: "invalid" });
    expect(parseChapterRead({ ...chapterView(), extra: true })).toEqual({
      kind: "invalid",
    });
  });

  it("accepts only a bounded wss or local ws join grant", () => {
    expect(parseChapterJoinGrant(grant())).toEqual(grant());
    expect(parseChapterJoinGrant(grant({ serverUrl: "ws://localhost:7880" }))).toEqual(
      grant({ serverUrl: "ws://localhost:7880" }),
    );
    for (const corrupt of [
      null,
      { ...grant(), extra: true },
      { ...grant(), token: "" },
      { ...grant(), token: "x".repeat(8_193) },
      { ...grant(), serverUrl: "https://livekit.example.test" },
      { ...grant(), serverUrl: "wss://livekit.example.test/path" },
      { ...grant(), serverUrl: "wss://user:pass@livekit.example.test" },
      { ...grant(), expiresAt: 0 },
      { ...grant(), expiresAt: 1.5 },
      { ...grant(), expiresAt: undefined },
    ]) {
      expect(parseChapterJoinGrant(corrupt)).toBeNull();
    }
  });

  it("derives self and peer presence from the server role", () => {
    expect(
      chapterPresence(chapterView({ role: "remote", remotePresent: true, childPresent: false })),
    ).toEqual({ selfPresent: true, peerPresent: false });
    expect(
      chapterPresence(chapterView({ role: "child", remotePresent: true, childPresent: false })),
    ).toEqual({ selfPresent: false, peerPresent: true });
    expect(
      chapterPresence(chapterView({ role: "child", remotePresent: false, childPresent: true })),
    ).toEqual({ selfPresent: true, peerPresent: false });
  });

  it("maps every truthful phase without inventing presence", () => {
    const base = initialChapterEntryState(account);
    expect(chapterEntryPhase(base)).toBe("paused");
    expect(chapterEntryPhase({ ...base, enabled: true })).toBe("loading");
    expect(
      chapterEntryPhase({
        ...base,
        enabled: true,
        access: { kind: "available", view: chapterView() },
      }),
    ).toBe("ready");
    expect(
      chapterEntryPhase({
        ...base,
        enabled: true,
        access: {
          kind: "available",
          view: chapterView({ stage: "preparing" }),
        },
      }),
    ).toBe("preparing");
    expect(
      chapterEntryPhase({
        ...base,
        enabled: true,
        access: { kind: "available", view: chapterView({ stage: "failed" }) },
      }),
    ).toBe("failed");
    expect(
      chapterEntryPhase({
        ...base,
        enabled: true,
        access: { kind: "unavailable" },
      }),
    ).toBe("unavailable");
    expect(
      chapterEntryPhase({
        ...base,
        enabled: true,
        access: { kind: "denied", message: "denied", code: "x" },
      }),
    ).toBe("denied");
    expect(
      chapterEntryPhase({
        ...base,
        enabled: true,
        access: { kind: "error", message: "error", code: null },
      }),
    ).toBe("error");
    const available = {
      ...base,
      enabled: true,
      access: { kind: "available" as const, view: chapterView() },
      connection: "connected" as const,
    };
    expect(chapterEntryPhase(available)).toBe("waiting");
    expect(
      chapterEntryPhase({
        ...available,
        access: {
          kind: "available",
          view: chapterView({ remotePresent: true, childPresent: true }),
        },
      }),
    ).toBe("connected");
    expect(chapterEntryPhase({ ...available, connection: "reconnecting" })).toBe("reconnecting");
    expect(chapterEntryPhase({ ...available, connection: "disconnected" })).toBe("disconnected");
    expect(
      chapterEntryPhase({
        ...base,
        enabled: true,
        access: { kind: "available", view: chapterView() },
        connection: "idle",
        notice: { kind: "left", message: "left" },
      }),
    ).toBe("left");
    expect(
      chapterEntryPhase({
        ...base,
        foreground: false,
        enabled: true,
        access: { kind: "available", view: chapterView() },
      }),
    ).toBe("paused");
  });
});

describe("chapter token request", () => {
  function responseFetch(response: Response) {
    return vi.fn(async () => response);
  }

  it("posts the exact purpose, call and versions with the native bearer", async () => {
    const fetchImpl = responseFetch(
      new Response(JSON.stringify(grant()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const controller = new AbortController();
    const result = await requestChapterToken({
      callId,
      expectedCallVersion: 7,
      expectedAuthorityRevision: 9,
      sessionToken: "clerk-session-token",
      apiBaseUrl: "https://app.example.test",
      fetch: fetchImpl as unknown as typeof fetch,
      signal: controller.signal,
    });

    expect(result).toEqual({ ok: true, grant: grant() });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit & { headers: Record<string, string> },
    ];
    expect(url).toBe("https://app.example.test/api/livekit/token");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    expect(init.cache).toBe("no-store");
    expect(init.headers.authorization).toBe("Bearer clerk-session-token");
    expect(init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(String(init.body))).toEqual({
      purpose: "chapter",
      callId,
      expectedCallVersion: 7,
      expectedAuthorityRevision: 9,
    });
    expect(JSON.stringify(result)).not.toContain("clerk-session-token");
  });

  it("never calls the network without a fresh adult session token", async () => {
    const fetchImpl = responseFetch(new Response("{}", { status: 200 }));
    for (const sessionToken of [null, undefined, "", "   ", "x".repeat(8_193)]) {
      await expect(
        requestChapterToken({
          callId,
          expectedCallVersion: 7,
          expectedAuthorityRevision: 9,
          sessionToken,
          apiBaseUrl: "https://app.example.test",
          fetch: fetchImpl as unknown as typeof fetch,
        }),
      ).resolves.toEqual({ ok: false, failure: "session_rejected" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects invalid versions or an unconfigured API origin without a request", async () => {
    const fetchImpl = responseFetch(new Response("{}", { status: 200 }));
    await expect(
      requestChapterToken({
        callId,
        expectedCallVersion: 0,
        expectedAuthorityRevision: 9,
        sessionToken: "session",
        apiBaseUrl: "https://app.example.test",
        fetch: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ ok: false, failure: "invalid_request" });
    await expect(
      requestChapterToken({
        callId,
        expectedCallVersion: 7,
        expectedAuthorityRevision: 9,
        sessionToken: "session",
        apiBaseUrl: "http://not-loopback.example.test",
        fetch: fetchImpl as unknown as typeof fetch,
      }),
    ).resolves.toEqual({ ok: false, failure: "configuration_error" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[number, ChapterTokenFailure, Record<string, string>?]>([
    [400, "invalid_request"],
    [401, "session_rejected"],
    [403, "denied"],
    [404, "not_found"],
    [409, "conflict"],
    [503, "unavailable"],
    [415, "invalid_request"],
  ])("maps HTTP %i to %s", async (status, failure, headers) => {
    const result = await requestChapterToken({
      callId,
      expectedCallVersion: 7,
      expectedAuthorityRevision: 9,
      sessionToken: "session",
      apiBaseUrl: "https://app.example.test",
      fetch: responseFetch(
        new Response(JSON.stringify({ error: "opaque" }), { status, headers }),
      ) as unknown as typeof fetch,
    });
    expect(result).toEqual({ ok: false, failure });
    expect(JSON.stringify(result)).not.toContain("opaque");
  });

  it("returns a bounded rate-limit retry window and rejects malformed grants", async () => {
    await expect(
      requestChapterToken({
        callId,
        expectedCallVersion: 7,
        expectedAuthorityRevision: 9,
        sessionToken: "session",
        apiBaseUrl: "https://app.example.test",
        fetch: responseFetch(
          new Response("{}", {
            status: 429,
            headers: { "retry-after": "12" },
          }),
        ) as unknown as typeof fetch,
      }),
    ).resolves.toEqual({
      ok: false,
      failure: "rate_limited",
      retryAfterSeconds: 12,
    });

    for (const body of [
      { ...grant(), extra: true },
      { ...grant(), serverUrl: "https://livekit.example.test" },
      { ...grant(), token: "" },
    ]) {
      await expect(
        requestChapterToken({
          callId,
          expectedCallVersion: 7,
          expectedAuthorityRevision: 9,
          sessionToken: "session",
          apiBaseUrl: "https://app.example.test",
          fetch: responseFetch(
            new Response(JSON.stringify(body), { status: 200 }),
          ) as unknown as typeof fetch,
        }),
      ).resolves.toEqual({ ok: false, failure: "malformed_response" });
    }
  });

  it("aborts a hanging token request at its deterministic deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(
        (_url: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
          }),
      );
      const pending = requestChapterToken({
        callId,
        expectedCallVersion: 7,
        expectedAuthorityRevision: 9,
        sessionToken: "session",
        apiBaseUrl: "https://app.example.test",
        fetch: fetchImpl as unknown as typeof fetch,
        timeoutMs: 250,
      });
      await vi.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toEqual({
        ok: false,
        failure: "network_error",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses stable, non-leaking messages for every failure", () => {
    for (const failure of [
      "invalid_request",
      "session_rejected",
      "denied",
      "conflict",
      "not_found",
      "rate_limited",
      "unavailable",
      "network_error",
      "malformed_response",
      "configuration_error",
    ] satisfies ChapterTokenFailure[]) {
      const message = chapterTokenFailureMessage(failure, 12);
      expect(message.length).toBeGreaterThan(0);
      expect(message).not.toContain("livekit-join-token");
      expect(message).not.toContain("clerk-session-token");
    }
    expect(chapterTokenFailureMessage("rate_limited", 12)).toContain("12");
  });
});

describe("explicit adult-mediated chapter join", () => {
  it("preserves the server-available cancel action after handoff", () => {
    const view: CallView = {
      callId,
      status: "HANDOFF_CONFIRMED",
      version: 4,
      authorityRevision: 2,
      expiresAt: 60_000,
      role: "caller",
      canAcknowledge: false,
      canAccept: false,
      canDecline: false,
      canCancel: true,
    };
    expect(callActions(view, 10_000)).toEqual({
      acknowledge: false,
      accept: false,
      decline: false,
      cancel: true,
    });
  });

  it.each(["remote", "child"] as const)(
    "does not fetch a token or connect the %s role before an explicit join",
    async (role) => {
      const context = await openReady({ view: chapterView({ role }) });

      expect(context.tokens.fetch).not.toHaveBeenCalled();
      expect(context.room.connect).not.toHaveBeenCalled();
      expect(chapterEntryPhase(context.coordinator.getState())).toBe("ready");
    },
  );

  it.each(["remote", "child"] as const)(
    "joins the %s role with the exact payload and no subscription",
    async (role) => {
      const context = await openReady({
        view: chapterView({ role }),
      });
      expect(context.tokens.fetch).not.toHaveBeenCalled();
      expect(context.room.connect).not.toHaveBeenCalled();

      const outcome = await context.coordinator.join();

      expect(outcome).toEqual({ kind: "applied" });
      expect(context.coordinator.getState().connection).toBe("connected");
      expect(context.coordinator.getState().localParticipantSid).toBe(
        context.handle.localParticipantSid,
      );
      expect(context.coordinator.getState().access).toEqual({
        kind: "available",
        view: chapterView({ role }),
      });
      expect(context.tokens.fetch).toHaveBeenCalledTimes(1);
      const [tokenArgs, signal] = context.tokens.fetch.mock.calls[0];
      expect(tokenArgs).toEqual({
        callId,
        expectedCallVersion: 4,
        expectedAuthorityRevision: 2,
      });
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal.aborted).toBe(false);

      expect(context.room.connect).toHaveBeenCalledTimes(1);
      const roomInput = context.room.connect.mock.calls[0][0];
      expect(roomInput).toMatchObject({
        callId,
        serverUrl: "wss://livekit.example.test",
        token: "livekit-join-token",
        role,
        autoSubscribe: false,
      });
      expect(chapterRoomConnectOptions.autoSubscribe).toBe(false);
      expect(JSON.stringify(context.coordinator.getState())).not.toContain("livekit-join-token");
      expect(JSON.stringify(context.coordinator.getState())).not.toContain("clerk-session-token");
    },
  );

  it("waits for provider-backed peer presence instead of inferring connected", async () => {
    const context = await joined();
    expect(chapterEntryPhase(context.coordinator.getState())).toBe("waiting");

    await context.transport.read.mockResolvedValueOnce(chapterView({ childPresent: true }));
    await context.coordinator.refresh();
    expect(chapterEntryPhase(context.coordinator.getState())).toBe("connected");
    expect(context.coordinator.getState().connection).toBe("connected");
    expect(context.handle.stop).not.toHaveBeenCalled();
  });

  it("refuses join while the chapter is preparing or failed", async () => {
    for (const stage of ["preparing", "failed"] as const) {
      const context = await openReady({ view: chapterView({ stage }) });
      const outcome = await context.coordinator.join();
      expect(outcome).toEqual({ kind: "blocked", reason: "not_ready" });
      expect(context.tokens.fetch).not.toHaveBeenCalled();
      expect(context.room.connect).not.toHaveBeenCalled();
      expect(chapterEntryPhase(context.coordinator.getState())).toBe(stage);
    }
  });

  it("returns an empty state without a token or room for a null entry", async () => {
    const context = await openReady({ view: null });
    expect(chapterEntryPhase(context.coordinator.getState())).toBe("unavailable");
    expect(await context.coordinator.join()).toEqual({
      kind: "blocked",
      reason: "not_available",
    });
    expect(context.tokens.fetch).not.toHaveBeenCalled();
    expect(context.room.connect).not.toHaveBeenCalled();
  });

  it("fails closed on a denied read without requesting a token", async () => {
    const context = setup();
    context.coordinator.bindAccount(account);
    await context.coordinator.open(callId);
    context.transport.read.mockRejectedValueOnce(
      new ConvexError({ code: "chapter_access_denied" }),
    );
    await context.coordinator.setEnabled(true);

    const state = context.coordinator.getState();
    expect(state.access).toMatchObject({ kind: "denied" });
    expect(chapterEntryPhase(state)).toBe("denied");
    expect(context.tokens.fetch).not.toHaveBeenCalled();
    expect(context.room.connect).not.toHaveBeenCalled();
  });

  it("surfaces a denied token as a retryable denied failure and never connects", async () => {
    const context = await openReady({
      tokenResult: { ok: false, failure: "denied" },
    });
    const outcome = await context.coordinator.join();

    expect(outcome).toMatchObject({ kind: "failed" });
    const state = context.coordinator.getState();
    expect(state.connection).toBe("idle");
    expect(state.failure).toMatchObject({ denied: true });
    expect(state.failure?.message).toContain("does not have access");
    expect(context.room.connect).not.toHaveBeenCalled();

    context.tokens.fetch.mockResolvedValueOnce({
      ok: true,
      grant: grant(),
    });
    expect(await context.coordinator.join()).toEqual({ kind: "applied" });
  });

  it("rejects an expired or overlong grant before any room connection", async () => {
    for (const expiresAt of [10_000, 130_001]) {
      const context = await openReady({
        tokenResult: { ok: true, grant: grant({ expiresAt }) },
      });
      const outcome = await context.coordinator.join();
      expect(outcome).toMatchObject({
        kind: "failed",
        code: "chapter_token_expired",
      });
      expect(context.room.connect).not.toHaveBeenCalled();
    }
  });

  it("retries a failed room connection only after a new explicit join", async () => {
    const context = await openReady();
    context.room.connect.mockRejectedValueOnce(new Error("provider_blob"));

    const failed = await context.coordinator.join();
    expect(failed).toMatchObject({ kind: "failed" });
    expect(JSON.stringify(failed)).not.toContain("provider_blob");
    expect(context.coordinator.getState().connection).toBe("idle");
    expect(context.coordinator.getState().failure?.message).not.toContain("provider_blob");

    expect(await context.coordinator.join()).toEqual({ kind: "applied" });
    expect(context.room.connect).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the connected room has no valid local participant SID", async () => {
    for (const localParticipantSid of [
      "",
      "not a sid",
      "AB_not_a_participant_sid",
      "PA_",
      "x".repeat(257),
    ]) {
      const context = await openReady();
      const stop = vi.fn(async () => undefined);
      context.room.connect.mockResolvedValueOnce({ localParticipantSid, stop });

      const outcome = await context.coordinator.join();

      expect(outcome).toMatchObject({
        kind: "failed",
        code: "chapter_room_identity_unavailable",
      });
      expect(stop).toHaveBeenCalledTimes(1);
      expect(context.coordinator.getState().connection).toBe("idle");
      expect(context.coordinator.getState().localParticipantSid).toBeNull();
    }
  });
});

describe("late chapter results and recovery", () => {
  it("discards a token that resolves after a local leave", async () => {
    const token = deferred<ChapterTokenResult>();
    const tokenStarted = deferred<void>();
    const captured: { signal: AbortSignal | null } = { signal: null };
    const context = await openReady();
    context.tokens.fetch.mockImplementationOnce((_args, signal) => {
      captured.signal = signal;
      tokenStarted.resolve();
      return token.promise;
    });

    const joining = context.coordinator.join();
    await tokenStarted.promise;
    context.coordinator.leave();
    token.resolve({ ok: true, grant: grant() });

    expect(await joining).toEqual({ kind: "stale" });
    expect(captured.signal?.aborted).toBe(true);
    expect(context.room.connect).not.toHaveBeenCalled();
    expect(context.coordinator.getState().connection).toBe("idle");
    expect(chapterEntryPhase(context.coordinator.getState())).toBe("left");
  });

  it("stops a room handle that resolves after the app backgrounds", async () => {
    const connection = deferred<ChapterRoomHandle>();
    const connectStarted = deferred<void>();
    const context = await openReady();
    context.room.connect.mockImplementationOnce(() => {
      connectStarted.resolve();
      return connection.promise;
    });

    const joining = context.coordinator.join();
    await connectStarted.promise;
    context.coordinator.setForeground(false);
    connection.resolve(context.handle);

    expect(await joining).toEqual({ kind: "stale" });
    expect(context.handle.stop).toHaveBeenCalledTimes(1);
    const state = context.coordinator.getState();
    expect(state.connection).toBe("idle");
    expect(state.foreground).toBe(false);
    expect(chapterEntryPhase(state)).toBe("paused");
    expect(JSON.stringify(state)).not.toContain("livekit-join-token");
  });

  it("ignores a read that resolves after the app backgrounds", async () => {
    const read = deferred<unknown>();
    const context = setup();
    context.coordinator.bindAccount(account);
    await context.coordinator.open(callId);
    context.transport.read.mockImplementationOnce(() => read.promise);

    const enabling = context.coordinator.setEnabled(true);
    await Promise.resolve();
    context.coordinator.setForeground(false);
    read.resolve(chapterView());

    expect(await enabling).toMatchObject({ kind: "stale" });
    const state = context.coordinator.getState();
    expect(state.access).toEqual({ kind: "idle" });
    expect(chapterEntryPhase(state)).toBe("paused");
    expect(context.tokens.fetch).not.toHaveBeenCalled();
    expect(context.room.connect).not.toHaveBeenCalled();
  });

  it("stops the active room when current chapter authority disappears", async () => {
    const context = await joined();
    context.transport.read.mockResolvedValueOnce(null);

    await context.coordinator.refresh();

    expect(context.handle.stop).toHaveBeenCalledTimes(1);
    const state = context.coordinator.getState();
    expect(state.access).toEqual({ kind: "unavailable" });
    expect(state.connection).toBe("idle");
    expect(state.localParticipantSid).toBeNull();
    expect(chapterEntryPhase(state)).toBe("unavailable");
  });

  it("stops the active room when the call version or authority changes", async () => {
    for (const changed of [
      chapterView({ version: 5 }),
      chapterView({ authorityRevision: 3 }),
      chapterView({ role: "child" }),
    ]) {
      const context = await joined();
      context.transport.read.mockResolvedValueOnce(changed);

      await context.coordinator.refresh();

      expect(context.handle.stop).toHaveBeenCalledTimes(1);
      const state = context.coordinator.getState();
      expect(state.connection).toBe("idle");
      expect(state.localParticipantSid).toBeNull();
      expect(state.notice?.kind).toBe("warning");
      expect(state.access).toEqual({ kind: "available", view: changed });
      expect(chapterEntryPhase(state)).toBe("ready");
      expect(context.tokens.fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("stops the active room on an explicit denial even when a refresh started", async () => {
    const context = await joined();
    context.transport.read.mockRejectedValueOnce(
      new ConvexError({ code: "chapter_access_denied" }),
    );

    await context.coordinator.refresh();

    expect(context.handle.stop).toHaveBeenCalledTimes(1);
    expect(context.coordinator.getState().access.kind).toBe("denied");
    expect(context.coordinator.getState().connection).toBe("idle");
  });

  it("keeps a connected room through a transient refresh failure but reports it", async () => {
    const context = await joined();
    context.transport.read.mockRejectedValueOnce(new Error("offline"));

    await context.coordinator.refresh();

    expect(context.handle.stop).not.toHaveBeenCalled();
    expect(context.coordinator.getState().connection).toBe("connected");
    expect(context.coordinator.getState().notice?.kind).toBe("warning");
  });

  it("reports reconnect and disconnect states and allows an explicit rejoin", async () => {
    const context = await joined();
    const firstInput = context.room.connect.mock.calls[0][0];
    firstInput.onConnection("reconnecting");
    expect(context.coordinator.getState().connection).toBe("reconnecting");
    expect(chapterEntryPhase(context.coordinator.getState())).toBe("reconnecting");
    expect(context.handle.stop).not.toHaveBeenCalled();

    firstInput.onConnection("disconnected");
    expect(context.handle.stop).toHaveBeenCalledTimes(1);
    const state = context.coordinator.getState();
    expect(state.connection).toBe("disconnected");
    expect(state.localParticipantSid).toBeNull();
    expect(state.failure?.code).toBe("chapter_room_disconnected");
    expect(chapterEntryPhase(state)).toBe("disconnected");
    expect(context.tokens.fetch).toHaveBeenCalledTimes(1);

    expect(await context.coordinator.join()).toEqual({ kind: "applied" });
    expect(context.tokens.fetch).toHaveBeenCalledTimes(2);
    expect(context.room.connect).toHaveBeenCalledTimes(2);
  });

  it("rejoins after signed loss with a fresh read, grant and participant SID", async () => {
    const context = await joined();
    const firstInput = context.room.connect.mock.calls[0][0];
    const replacement: ChapterRoomHandle = {
      localParticipantSid: "PA_local_adult_2",
      stop: vi.fn(async () => undefined),
    };
    context.room.connect.mockResolvedValueOnce(replacement);
    context.transport.read.mockResolvedValueOnce(chapterView({ version: 5, authorityRevision: 3 }));

    firstInput.onConnection("reconnecting");
    expect(context.coordinator.getState().connection).toBe("reconnecting");
    const outcome = await context.coordinator.rejoin();

    expect(outcome).toEqual({ kind: "applied" });
    expect(context.handle.stop).toHaveBeenCalledTimes(1);
    expect(context.room.connect).toHaveBeenCalledTimes(2);
    expect(context.tokens.fetch).toHaveBeenLastCalledWith(
      { callId, expectedCallVersion: 5, expectedAuthorityRevision: 3 },
      expect.any(AbortSignal),
    );
    expect(context.coordinator.getState()).toMatchObject({
      connection: "connected",
      localParticipantSid: "PA_local_adult_2",
    });

    // A late callback from the released connection is not the current generation and must not
    // tear down the replacement.
    firstInput.onConnection("disconnected");
    expect(replacement.stop).not.toHaveBeenCalled();
    expect(context.coordinator.getState().connection).toBe("connected");
  });

  it("abandons an in-flight join when the adult explicitly rejoins", async () => {
    const token = deferred<ChapterTokenResult>();
    const tokenStarted = deferred<void>();
    const captured: { signal: AbortSignal | null } = { signal: null };
    const context = await openReady();
    context.tokens.fetch.mockImplementationOnce((_args, signal) => {
      captured.signal = signal;
      tokenStarted.resolve();
      return token.promise;
    });

    const firstJoin = context.coordinator.join();
    await tokenStarted.promise;
    const outcome = await context.coordinator.rejoin();

    expect(outcome).toEqual({ kind: "applied" });
    expect(captured.signal?.aborted).toBe(true);
    expect(context.room.connect).toHaveBeenCalledTimes(1);
    token.resolve({ ok: true, grant: grant() });
    expect(await firstJoin).toEqual({ kind: "stale" });
    expect(context.coordinator.getState().connection).toBe("connected");
  });

  it("drops local recording authority and stale media on rejoin", async () => {
    const active: RecordingView = {
      callId,
      version: 5,
      authorityRevision: 2,
      boundaryVersion: 1,
      role: "remote",
      phase: "recording",
      canPublish: true,
      canStart: false,
      canStop: true,
      activeStreams: 4,
    };
    const recording = {
      read: vi.fn(async (): Promise<RecordingView | null> => active),
      command: vi.fn(),
    };
    const context = await joined({ recording });
    await context.coordinator.refresh();
    expect(context.coordinator.getState().recording.view?.phase).toBe("recording");

    await context.coordinator.rejoin();

    const state = context.coordinator.getState();
    expect(state.recording.view).toBeNull();
    expect(state.mediaStatus).toBe("off");
    expect(state.recordingActivated).toBe(false);
    expect(context.handle.stop).toHaveBeenCalledTimes(1);
  });

  it("stops pending and active rooms on disable, account change, foreground loss and dispose", async () => {
    for (const stop of [
      (context: Awaited<ReturnType<typeof joined>>) => context.coordinator.setEnabled(false),
      (context: Awaited<ReturnType<typeof joined>>) =>
        context.coordinator.bindAccount("another_adult"),
      (context: Awaited<ReturnType<typeof joined>>) => context.coordinator.setForeground(false),
      (context: Awaited<ReturnType<typeof joined>>) => context.coordinator.dispose(),
    ]) {
      const context = await joined();
      stop(context);
      expect(context.handle.stop).toHaveBeenCalledTimes(1);
    }
  });

  it("does not emit or accept work after dispose", async () => {
    const context = await joined();
    const listener = vi.fn();
    context.coordinator.subscribe(listener);
    context.coordinator.dispose();

    expect(await context.coordinator.join()).toEqual({ kind: "stale" });
    expect(await context.coordinator.refresh()).toEqual({ kind: "stale" });
    expect(listener).not.toHaveBeenCalled();
    expect(context.tokens.fetch).toHaveBeenCalledTimes(1);
    expect(context.room.connect).toHaveBeenCalledTimes(1);
  });

  it("resumes with a fresh read after returning to the foreground", async () => {
    const context = await openReady();
    context.coordinator.setForeground(false);
    context.transport.read.mockClear();

    const resumed = await context.coordinator.setForeground(true);

    expect(resumed).toMatchObject({ kind: "applied" });
    expect(context.transport.read).toHaveBeenCalledTimes(1);
    expect(context.transport.read).toHaveBeenCalledWith({ callId });
    expect(context.coordinator.getState().access.kind).toBe("available");
  });

  it("clears a local leave notice only when the adult explicitly joins again", async () => {
    const context = await joined();
    context.coordinator.leave();
    expect(chapterEntryPhase(context.coordinator.getState())).toBe("left");
    expect(context.coordinator.getState().localParticipantSid).toBeNull();

    await context.coordinator.refresh();
    expect(chapterEntryPhase(context.coordinator.getState())).toBe("left");

    expect(await context.coordinator.join()).toEqual({ kind: "applied" });
    expect(context.coordinator.getState().notice).toBeNull();
    expect(context.coordinator.getState().connection).toBe("connected");
    expect(context.coordinator.getState().localParticipantSid).toBe(
      context.handle.localParticipantSid,
    );
  });

  it("never retains the Clerk or LiveKit token in coordinator state", async () => {
    const context = await openReady();
    expect(JSON.stringify(context.coordinator.getState())).not.toContain("livekit-join-token");
    await context.coordinator.join();
    expect(JSON.stringify(context.coordinator.getState())).not.toContain("livekit-join-token");
    context.coordinator.leave();
    expect(JSON.stringify(context.coordinator.getState())).not.toContain("livekit-join-token");
  });
});
