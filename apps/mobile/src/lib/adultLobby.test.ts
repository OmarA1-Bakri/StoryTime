import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import { AdultReverificationError } from "./adultReverification";
import {
  LobbyMediaRequestError,
  adultLobbyStatuses,
  createAdultLobbyCoordinator,
  createLobbyCommand,
  isAdultLobbyStatus,
  lobbyErrorMessage,
  lobbyMediaFailureMessage,
  lobbyPresentation,
  lobbyStopMessage,
  mediaAllowsStatus,
  parseAdultLobbyMediaGrant,
  parseAdultLobbyRead,
  parseLobbyExit,
  requestLobbyMediaGrant,
  type AdultLobbyCoordinator,
  type AdultLobbyMediaGrant,
  type AdultLobbyTransport,
  type AdultLobbyView,
  type LobbyCommandArgs,
  type LobbyDecisionArgs,
  type LobbyProofCommand,
} from "./adultLobby";
import type { CallId, CallStatus } from "./foregroundCalls";

const callId = "call_fixture" as CallId;
const requestIdPrefix = "00000000-0000-4000-8000-";
const proof = "proof_fixture_1";
const noticeVersion = "2026-07-16-recording-1";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function lobbyView(overrides: Partial<AdultLobbyView> = {}): AdultLobbyView {
  return {
    callId,
    status: "ADULT_LOBBY",
    version: 4,
    authorityRevision: 2,
    role: "nearby",
    noticeVersion,
    remotePresent: true,
    nearbyPresent: true,
    remoteAccepted: false,
    nearbyAccepted: false,
    canJoin: false,
    canVerify: true,
    canAccept: false,
    canRefuse: false,
    canHandoff: false,
    canLeave: true,
    ...overrides,
  };
}

function grant(overrides: Partial<AdultLobbyMediaGrant> = {}): AdultLobbyMediaGrant {
  return {
    token: "livekit_token_fixture",
    serverUrl: "wss://livekit.storytime.test",
    expiresAt: 60_000,
    ...overrides,
  };
}

function fakeTransport() {
  return {
    read: vi.fn(async (_args: { callId: CallId }): Promise<unknown> => lobbyView()),
    leave: vi.fn(async (_args: LobbyCommandArgs): Promise<unknown> => ({
      callId,
      status: "CANCELLED" as CallStatus,
      version: 5,
      authorityRevision: 2,
    })),
    verify: vi.fn(
      async (
        _args: LobbyCommandArgs & { callerConfirmed: true; recentAuthProof: string },
      ): Promise<unknown> => ({}),
    ),
    accept: vi.fn(async (_args: LobbyDecisionArgs): Promise<unknown> => ({})),
    refuse: vi.fn(async (_args: LobbyDecisionArgs): Promise<unknown> => ({})),
    confirmHandoff: vi.fn(
      async (
        _args: LobbyCommandArgs & { callerConfirmed: true; recentAuthProof: string },
      ): Promise<unknown> => ({}),
    ),
  } satisfies AdultLobbyTransport;
}

function setup() {
  const transport = fakeTransport();
  const media = { fetchGrant: vi.fn(async (): Promise<unknown> => grant()) };
  const clock = { now: 5_000 };
  let sequence = 0;
  const newId = vi.fn(() => `${requestIdPrefix}${String(++sequence).padStart(12, "0")}`);
  const prove = vi.fn(async (_command: LobbyProofCommand): Promise<string> => proof);
  const coordinator = createAdultLobbyCoordinator({
    transport,
    media,
    prove,
    newId,
    now: () => clock.now,
  });
  coordinator.bindAccount("adult_session_1");
  return { transport, media, prove, coordinator, newId, clock };
}

type Context = ReturnType<typeof setup>;

async function openWith(context: Context, view: AdultLobbyView | null) {
  vi.mocked(context.transport.read).mockResolvedValueOnce(view);
  expect(await context.coordinator.open(callId)).toEqual({ kind: "applied", view });
}

async function joinedWith(
  context: Context,
  view: AdultLobbyView = lobbyView({ status: "JOINING", canJoin: true, canVerify: false }),
) {
  const joinable = lobbyView({ status: "JOINING", canJoin: true, canVerify: false });
  await openWith(context, joinable);
  expect(await context.coordinator.join()).toEqual({ kind: "applied" });
  context.coordinator.reportConnection("connected");
  context.coordinator.reportTracks({ microphone: true, camera: true });
  if (view.status !== joinable.status || view.version !== joinable.version) {
    vi.mocked(context.transport.read).mockResolvedValueOnce(view);
    expect(await context.coordinator.refresh()).toMatchObject({ kind: "applied" });
  }
  return view;
}

function currentView(coordinator: AdultLobbyCoordinator): AdultLobbyView | null {
  const read = coordinator.getState().read;
  return read.kind === "ready" ? read.view : null;
}

describe("adult lobby payload boundaries", () => {
  it("accepts only a complete canonical lobby view", () => {
    expect(parseAdultLobbyRead(null)).toEqual({ kind: "ineligible" });
    expect(parseAdultLobbyRead(lobbyView())).toEqual({ kind: "eligible", view: lobbyView() });
    expect(parseAdultLobbyRead({})).toEqual({ kind: "invalid" });
    expect(parseAdultLobbyRead([])).toEqual({ kind: "invalid" });

    for (const corrupt of [
      [],
      "ADULT_LOBBY",
      { ...lobbyView(), callId: "" },
      { ...lobbyView(), callId: "call 1" },
      { ...lobbyView(), status: "LOBBY" },
      { ...lobbyView(), version: 0 },
      { ...lobbyView(), version: 1.5 },
      { ...lobbyView(), authorityRevision: -1 },
      { ...lobbyView(), role: "caller" },
      { ...lobbyView(), noticeVersion: " notice " },
      { ...lobbyView(), noticeVersion: 4 },
      { ...lobbyView(), remotePresent: "yes" },
      { ...lobbyView(), nearbyPresent: undefined },
      { ...lobbyView(), remoteAccepted: 1 },
      { ...lobbyView(), nearbyAccepted: null },
      { ...lobbyView(), canJoin: undefined },
      { ...lobbyView(), canVerify: "true" },
      { ...lobbyView(), canAccept: 0 },
      { ...lobbyView(), canRefuse: null },
      { ...lobbyView(), canHandoff: [] },
      { ...lobbyView(), canLeave: {} },
    ]) {
      expect(parseAdultLobbyRead(corrupt)).toEqual({ kind: "invalid" });
    }
    expect(parseAdultLobbyRead(lobbyView())).not.toEqual({ kind: "invalid" });
  });

  it("exposes only the four statuses that own unrecorded lobby media", () => {
    for (const status of adultLobbyStatuses) {
      expect(isAdultLobbyStatus(status)).toBe(true);
      expect(mediaAllowsStatus(status)).toBe(true);
    }
    for (const status of ["HANDOFF_CONFIRMED", "ACTIVE", "RECONNECTING", "ENDED"] as const) {
      expect(isAdultLobbyStatus(status)).toBe(false);
      expect(mediaAllowsStatus(status)).toBe(false);
    }
  });

  it("parses the exit outcome and refuses another call binding", () => {
    expect(
      parseLobbyExit({ callId, status: "CANCELLED", version: 5, authorityRevision: 2 }),
    ).toEqual({ callId, status: "CANCELLED", version: 5, authorityRevision: 2 });
    expect(parseLobbyExit(null)).toBeNull();
    expect(
      parseLobbyExit({ callId: "", status: "CANCELLED", version: 5, authorityRevision: 2 }),
    ).toBeNull();
    expect(parseLobbyExit({ callId, status: "nope", version: 5, authorityRevision: 2 })).toBeNull();
    expect(
      parseLobbyExit({ callId, status: "CANCELLED", version: 0, authorityRevision: 2 }),
    ).toBeNull();
  });

  it("parses only a native LiveKit grant bound to a UTC expiry", () => {
    expect(parseAdultLobbyMediaGrant(grant())).toEqual(grant());
    expect(parseAdultLobbyMediaGrant(grant({ serverUrl: "ws://localhost:7880" }))).not.toBeNull();
    for (const corrupt of [
      null,
      {},
      grant({ serverUrl: "https://livekit.storytime.test" }),
      grant({ serverUrl: "ws://livekit.storytime.test" }),
      grant({ serverUrl: "wss://livekit.storytime.test/path" }),
      grant({ serverUrl: "wss://user:pass@livekit.storytime.test" }),
      grant({ token: "" }),
      grant({ token: "x".repeat(8_193) }),
      grant({ expiresAt: 0 }),
      grant({ expiresAt: 1.5 }),
      grant({ expiresAt: Number.NaN }),
    ]) {
      expect(parseAdultLobbyMediaGrant(corrupt)).toBeNull();
    }
  });

  it("maps every stop reason and media failure to non-empty adult copy", () => {
    for (const reason of [
      "left",
      "authority",
      "handoff",
      "ended",
      "account",
      "background",
      "denied",
      "error",
      "unmount",
    ] as const) {
      expect(lobbyStopMessage(reason).length).toBeGreaterThan(20);
    }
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
    ] as const) {
      expect(lobbyMediaFailureMessage(failure).length).toBeGreaterThan(20);
    }
  });
});

describe("adult lobby presentation", () => {
  it("states that the lobby is unrecorded wherever adult media is allowed", () => {
    for (const status of adultLobbyStatuses) {
      const presentation = lobbyPresentation(lobbyView({ status }));
      expect(presentation.mediaAllowed).toBe(true);
      expect(`${presentation.title} ${presentation.detail}`.toLowerCase()).toContain("unrecorded");
    }
  });

  it("closes media as soon as the server leaves the lobby states", () => {
    for (const status of [
      "HANDOFF_CONFIRMED",
      "ACTIVE",
      "RECONNECTING",
      "ENDING",
      "ENDED",
      "DECLINED",
      "CANCELLED",
      "FAILED",
    ] as const) {
      expect(lobbyPresentation(lobbyView({ status })).mediaAllowed).toBe(false);
    }
    expect(lobbyPresentation(null).mediaAllowed).toBe(false);
    expect(lobbyPresentation(null).detail.toLowerCase()).toContain("nothing is recorded");
    expect(lobbyPresentation(lobbyView({ status: "HANDOFF_CONFIRMED" })).detail).toContain(
      "camera and microphone stop",
    );
  });

  it("keeps server denials redacted and actionable", () => {
    expect(lobbyErrorMessage(new ConvexError({ code: "call_authority_changed" }))).toContain(
      "authority changed",
    );
    expect(lobbyErrorMessage(new ConvexError({ code: "call_lobby_verifier_invalid" }))).toContain(
      "nearby adult",
    );
    expect(lobbyErrorMessage(new ConvexError({ code: "recording_notice_stale" }))).toContain(
      "notice changed",
    );
    expect(lobbyErrorMessage(new AdultReverificationError("cancelled"))).toContain("cancelled");
    expect(lobbyErrorMessage(new LobbyMediaRequestError("denied"))).toContain("denied");
    expect(lobbyErrorMessage(null)).toContain("sign-in has expired");
  });
});

describe("adult lobby media authorization contract", () => {
  function mediaFetch(response: Response | Promise<Response>) {
    const mock = vi.fn(async (_input: string, _init?: RequestInit) => response);
    return { fetch: mock as unknown as typeof fetch, mock };
  }

  const validGrant = {
    token: "livekit_token_fixture",
    serverUrl: "wss://livekit.storytime.test",
    expiresAt: 60_000,
  };

  it("uses a bearer-only fresh session token and the exact call binding", async () => {
    const { fetch: fetchImpl, mock } = mediaFetch(
      new Response(JSON.stringify(validGrant), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const result = await requestLobbyMediaGrant({
      callId,
      expectedCallVersion: 4,
      expectedAuthorityRevision: 2,
      sessionToken: "synthetic_session_token",
      apiBaseUrl: "https://api.storytime.test",
      fetch: fetchImpl,
    });
    expect(result).toEqual({ ok: true, grant: validGrant });
    const [url, rawInit] = mock.mock.calls[0]!;
    const init = rawInit!;
    expect(url).toBe("https://api.storytime.test/api/livekit/token");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    expect(init.headers).toMatchObject({
      authorization: "Bearer synthetic_session_token",
      "content-type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      callId,
      expectedCallVersion: 4,
      expectedAuthorityRevision: 2,
    });
    expect(String(init.body)).not.toContain("sessionId");
    expect(String(init.body)).not.toContain("identity");
  });

  it.each([
    [400, "invalid_request"],
    [401, "session_rejected"],
    [403, "denied"],
    [404, "not_found"],
    [409, "conflict"],
    [500, "unavailable"],
    [503, "unavailable"],
  ])("maps HTTP %i to %s without leaking provider detail", async (status, failure) => {
    const { fetch: fetchImpl } = mediaFetch(
      new Response(JSON.stringify({ error: "internal_provider_detail" }), { status }),
    );
    expect(
      await requestLobbyMediaGrant({
        callId,
        expectedCallVersion: 4,
        expectedAuthorityRevision: 2,
        sessionToken: "synthetic_session_token",
        apiBaseUrl: "https://api.storytime.test",
        fetch: fetchImpl,
      }),
    ).toEqual({ ok: false, failure });
  });

  it("honours the retry window and refuses a malformed or network response", async () => {
    const { fetch: limited } = mediaFetch(
      new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "retry-after": "12" },
      }),
    );
    expect(
      await requestLobbyMediaGrant({
        callId,
        expectedCallVersion: 4,
        expectedAuthorityRevision: 2,
        sessionToken: "synthetic_session_token",
        apiBaseUrl: "https://api.storytime.test",
        fetch: limited,
      }),
    ).toEqual({ ok: false, failure: "rate_limited", retryAfterSeconds: 12 });

    const { fetch: malformed } = mediaFetch(
      new Response("not json", { status: 200, headers: { "content-type": "text/plain" } }),
    );
    expect(
      await requestLobbyMediaGrant({
        callId,
        expectedCallVersion: 4,
        expectedAuthorityRevision: 2,
        sessionToken: "synthetic_session_token",
        apiBaseUrl: "https://api.storytime.test",
        fetch: malformed,
      }),
    ).toEqual({ ok: false, failure: "malformed_response" });

    const offline = vi.fn(async () => {
      throw new TypeError("Network request failed");
    }) as unknown as typeof fetch;
    expect(
      await requestLobbyMediaGrant({
        callId,
        expectedCallVersion: 4,
        expectedAuthorityRevision: 2,
        sessionToken: "synthetic_session_token",
        apiBaseUrl: "https://api.storytime.test",
        fetch: offline,
      }),
    ).toEqual({ ok: false, failure: "network_error" });
  });

  it("never calls the endpoint without a fresh session token", async () => {
    const { fetch: fetchImpl, mock: fetchMock } = mediaFetch(new Response("{}", { status: 200 }));
    for (const sessionToken of [null, undefined, "", "   "]) {
      expect(
        await requestLobbyMediaGrant({
          callId,
          expectedCallVersion: 4,
          expectedAuthorityRevision: 2,
          sessionToken,
          apiBaseUrl: "https://api.storytime.test",
          fetch: fetchImpl,
        }),
      ).toEqual({ ok: false, failure: "session_rejected" });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("stable lobby intents", () => {
  it("keeps one request ID per unchanged binding and releases it on success", () => {
    let sequence = 0;
    const command = createLobbyCommand(() => String(++sequence));
    const first = command.start("call:4:2");
    expect(first?.requestId).toBe("1");
    expect(command.start("call:4:2")).toBeNull();
    expect(command.finish(first!, false)).toBe(true);
    const retried = command.start("call:4:2");
    expect(retried?.requestId).toBe("1");
    expect(command.finish(retried!, true)).toBe(true);
    const changed = command.start("call:5:2");
    expect(changed?.requestId).toBe("2");
    expect(command.finish(changed!, true)).toBe(true);
    expect(command.start("call:5:2")?.requestId).toBe("3");
  });
});

describe("adult lobby coordinator", () => {
  it("reads the server view and treats the contract's null answer as ineligible", async () => {
    const context = setup();
    await openWith(context, lobbyView());
    expect(currentView(context.coordinator)).toEqual(lobbyView());

    vi.mocked(context.transport.read).mockResolvedValueOnce(null);
    expect(await context.coordinator.refresh()).toEqual({ kind: "applied", view: null });
    expect(context.coordinator.getState().read).toEqual({ kind: "ready", view: null });
  });

  it("rejects an invalid view rather than rendering a partial lobby", async () => {
    const context = setup();
    vi.mocked(context.transport.read).mockResolvedValueOnce({ ...lobbyView(), canJoin: "yes" });
    expect(await context.coordinator.open(callId)).toMatchObject({ kind: "failed" });
    const read = context.coordinator.getState().read;
    expect(read.kind).toBe("error");
    expect(read.kind === "error" ? read.message : "").toContain("could not verify");
  });

  it("keeps the newest read when responses resolve out of order", async () => {
    const context = setup();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    vi.mocked(context.transport.read)
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const older = context.coordinator.open(callId);
    const newer = context.coordinator.refresh();
    second.resolve(lobbyView({ version: 8 }));
    expect(await newer).toMatchObject({ kind: "applied", view: { version: 8 } });
    first.resolve(lobbyView({ version: 7 }));
    expect(await older).toEqual({ kind: "stale" });
    expect(currentView(context.coordinator)?.version).toBe(8);
  });

  it("does not request media without an explicit server canJoin", async () => {
    const context = setup();
    await openWith(context, lobbyView({ canJoin: false }));
    expect(await context.coordinator.join()).toEqual({ kind: "blocked", reason: "not_allowed" });
    expect(context.media.fetchGrant).not.toHaveBeenCalled();
    expect(context.coordinator.getState().media).toEqual({ kind: "idle" });
  });

  it("does not start media while another lobby command is running", async () => {
    const context = setup();
    await openWith(context, lobbyView({ canJoin: true }));
    const pendingProof = deferred<string>();
    vi.mocked(context.prove).mockImplementationOnce(() => pendingProof.promise);
    const verifying = context.coordinator.verify();
    expect(await context.coordinator.join()).toEqual({ kind: "blocked", reason: "busy" });
    expect(context.media.fetchGrant).not.toHaveBeenCalled();
    pendingProof.resolve(proof);
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "ADULT_VERIFIED", version: 5, canVerify: false }),
    );
    expect(await verifying).toEqual({ kind: "applied" });
  });

  it("requests the grant only after explicit permission and binds it to the view", async () => {
    const context = setup();
    const view = lobbyView({ status: "JOINING", canJoin: true, canVerify: false });
    await openWith(context, view);
    expect(await context.coordinator.join()).toEqual({ kind: "applied" });
    expect(context.media.fetchGrant).toHaveBeenCalledWith(
      { callId, expectedCallVersion: 4, expectedAuthorityRevision: 2 },
      expect.any(AbortSignal),
    );
    expect(context.coordinator.getState().media).toEqual({
      kind: "live",
      grant: grant(),
      connection: "connecting",
      tracks: { microphone: false, camera: false },
    });
  });

  it("refuses an expired or malformed media grant", async () => {
    const context = setup();
    await openWith(context, lobbyView({ status: "JOINING", canJoin: true }));
    vi.mocked(context.media.fetchGrant).mockResolvedValueOnce(grant({ expiresAt: 5_000 }));
    expect(await context.coordinator.join()).toMatchObject({ kind: "failed" });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "error",
    });

    vi.mocked(context.media.fetchGrant).mockResolvedValueOnce({
      token: "",
      serverUrl: "https://x",
    });
    expect(await context.coordinator.join()).toMatchObject({ kind: "failed" });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "error",
    });
  });

  it("reports a server media denial without claiming device permission was granted", async () => {
    const context = setup();
    await openWith(context, lobbyView({ status: "JOINING", canJoin: true }));
    vi.mocked(context.media.fetchGrant).mockRejectedValueOnce(new LobbyMediaRequestError("denied"));
    expect(await context.coordinator.join()).toMatchObject({ kind: "failed" });
    const media = context.coordinator.getState().media;
    expect(media).toMatchObject({ kind: "stopped", reason: "error" });
    expect(media.kind === "stopped" ? media.message : "").toContain("denied");
  });

  it("shows device permission denial from the room and offers the settings path", async () => {
    const context = setup();
    await joinedWith(context);
    context.coordinator.reportMediaFailure("denied", lobbyStopMessage("denied"));
    const media = context.coordinator.getState().media;
    expect(media).toMatchObject({ kind: "stopped", reason: "denied" });
    expect(media.kind === "stopped" ? media.message : "").toContain("settings");
  });

  it("prevents a late grant from joining after an account switch", async () => {
    const context = setup();
    await openWith(context, lobbyView({ status: "JOINING", canJoin: true }));
    const pending = deferred<unknown>();
    vi.mocked(context.media.fetchGrant).mockImplementationOnce(() => pending.promise);
    const joining = context.coordinator.join();
    context.coordinator.bindAccount("adult_session_2");
    pending.resolve(grant());
    expect(await joining).toEqual({ kind: "stale" });
    expect(context.coordinator.getState().account).toBe("adult_session_2");
    expect(context.coordinator.getState().media).toEqual({ kind: "idle" });
  });

  it("prevents a late grant from joining after authority loss", async () => {
    const context = setup();
    await openWith(context, lobbyView({ status: "JOINING", canJoin: true }));
    const pending = deferred<unknown>();
    vi.mocked(context.media.fetchGrant).mockImplementationOnce(() => pending.promise);
    const joining = context.coordinator.join();
    expect(context.coordinator.getState().media.kind).toBe("authorizing");
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ version: 6, authorityRevision: 3, canJoin: true }),
    );
    expect(await context.coordinator.refresh()).toMatchObject({ kind: "applied" });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "authority",
    });
    pending.resolve(grant());
    expect(await joining).toEqual({ kind: "stale" });
    expect(context.coordinator.getState().media.kind).not.toBe("live");
  });

  it("prevents a late grant from joining after backgrounding or leaving", async () => {
    for (const interrupt of ["background", "leave"] as const) {
      const context = setup();
      await openWith(context, lobbyView({ status: "JOINING", canJoin: true }));
      const pending = deferred<unknown>();
      vi.mocked(context.media.fetchGrant).mockImplementationOnce(() => pending.promise);
      const joining = context.coordinator.join();
      if (interrupt === "background") {
        context.coordinator.setForeground(false);
      } else {
        expect(await context.coordinator.leave()).toEqual({ kind: "applied" });
      }
      pending.resolve(grant());
      expect(await joining).toEqual({ kind: "stale" });
      expect(context.coordinator.getState().media.kind).not.toBe("live");
    }
  });

  it("stops live media when the server authority revision changes", async () => {
    const context = setup();
    await joinedWith(context);
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "JOINING", version: 6, authorityRevision: 3, canJoin: true }),
    );
    expect(await context.coordinator.refresh()).toMatchObject({ kind: "applied" });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "authority",
    });
  });

  it("stops live media when the server commits handoff", async () => {
    const context = setup();
    await joinedWith(context);
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "HANDOFF_CONFIRMED", version: 9, authorityRevision: 3 }),
    );
    await context.coordinator.refresh();
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "handoff",
    });
  });

  it("records mic and camera state only from the connected room", async () => {
    const context = setup();
    context.coordinator.reportTracks({ microphone: true, camera: true });
    expect(context.coordinator.getState().media).toEqual({ kind: "idle" });
    await joinedWith(context);
    context.coordinator.reportTracks({ microphone: false, camera: true });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "live",
      tracks: { microphone: false, camera: true },
    });
  });

  it("stops media for a room error and never pretends tracks are off", async () => {
    const context = setup();
    await joinedWith(context);
    context.coordinator.reportMediaFailure("error", "The unrecorded adult lobby disconnected.");
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "error",
    });
    expect(context.coordinator.getState().notice).toMatchObject({ kind: "error" });
  });

  it("verifies through a separate action-bound proof and re-reads the server", async () => {
    const context = setup();
    await openWith(context, lobbyView());
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "ADULT_VERIFIED", version: 5, canVerify: false }),
    );
    expect(await context.coordinator.verify()).toEqual({ kind: "applied" });
    const command = vi.mocked(context.prove).mock.calls[0]?.[0];
    expect(command?.action).toBe("adultLobby:verify");
    expect(command?.payload).toEqual({
      callId,
      expectedCallVersion: 4,
      expectedAuthorityRevision: 2,
      requestId: `${requestIdPrefix}000000000001`,
      callerConfirmed: true,
    });
    expect(context.transport.verify).toHaveBeenCalledWith({
      callId,
      expectedCallVersion: 4,
      expectedAuthorityRevision: 2,
      requestId: `${requestIdPrefix}000000000001`,
      callerConfirmed: true,
      recentAuthProof: proof,
    });
    expect(context.coordinator.getState().command).toEqual({ kind: "idle" });
    expect(currentView(context.coordinator)?.status).toBe("ADULT_VERIFIED");
  });

  it("does not run verify without the server flag", async () => {
    const context = setup();
    await openWith(context, lobbyView({ canVerify: false }));
    expect(await context.coordinator.verify()).toEqual({ kind: "blocked", reason: "not_allowed" });
    expect(context.prove).not.toHaveBeenCalled();
    expect(context.transport.verify).not.toHaveBeenCalled();
  });

  it("keeps the same verify request ID across a cancelled challenge and a lost response", async () => {
    const context = setup();
    await openWith(context, lobbyView());
    vi.mocked(context.prove).mockRejectedValueOnce(new AdultReverificationError("cancelled"));
    expect(await context.coordinator.verify()).toMatchObject({ kind: "failed" });
    expect(context.transport.verify).not.toHaveBeenCalled();
    const firstRequestId = vi.mocked(context.prove).mock.calls[0]?.[0].payload.requestId;

    vi.mocked(context.transport.verify).mockRejectedValueOnce(
      new TypeError("Network request failed"),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(lobbyView());
    expect(await context.coordinator.verify()).toMatchObject({ kind: "failed" });
    expect(vi.mocked(context.prove).mock.calls[1]?.[0].payload.requestId).toBe(firstRequestId);

    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "ADULT_VERIFIED", version: 5, canVerify: false }),
    );
    expect(await context.coordinator.verify()).toEqual({ kind: "applied" });
    expect(vi.mocked(context.prove).mock.calls[2]?.[0].payload.requestId).toBe(firstRequestId);
    expect(vi.mocked(context.transport.verify).mock.calls[1]?.[0].requestId).toBe(firstRequestId);
  });

  it("recovers a committed verify after the response is lost", async () => {
    const context = setup();
    await openWith(context, lobbyView());
    vi.mocked(context.transport.verify).mockRejectedValueOnce(
      new TypeError("Network request failed"),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "ADULT_VERIFIED", version: 5, canVerify: false }),
    );
    expect(await context.coordinator.verify()).toEqual({ kind: "applied" });
    expect(context.coordinator.getState().command).toEqual({ kind: "idle" });
  });

  it("records an acceptance with the exact notice version and re-reads both decisions", async () => {
    const context = setup();
    await openWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canVerify: false,
        canAccept: true,
        canRefuse: true,
      }),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 6,
        canVerify: false,
        nearbyAccepted: true,
      }),
    );
    expect(await context.coordinator.accept()).toEqual({ kind: "applied" });
    expect(context.transport.accept).toHaveBeenCalledWith({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
      requestId: `${requestIdPrefix}000000000001`,
      noticeVersion,
    });
    expect(currentView(context.coordinator)?.nearbyAccepted).toBe(true);
    expect(context.coordinator.getState().command).toEqual({ kind: "idle" });
  });

  it("blocks a decision without the exact notice version", async () => {
    const context = setup();
    await openWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        canVerify: false,
        canAccept: true,
        canRefuse: true,
        noticeVersion: null,
      }),
    );
    expect(await context.coordinator.accept()).toEqual({ kind: "blocked", reason: "not_allowed" });
    expect(await context.coordinator.refuse()).toEqual({ kind: "blocked", reason: "not_allowed" });
    expect(context.transport.accept).not.toHaveBeenCalled();
    expect(context.transport.refuse).not.toHaveBeenCalled();
  });

  it("keeps one acceptance request ID across a lost response and proves the commit from a read", async () => {
    const context = setup();
    await openWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canVerify: false,
        canAccept: true,
        canRefuse: true,
      }),
    );
    vi.mocked(context.transport.accept).mockRejectedValueOnce(
      new TypeError("Network request failed"),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "ADULT_VERIFIED", version: 5, canAccept: true, canRefuse: true }),
    );
    expect(await context.coordinator.accept()).toMatchObject({ kind: "failed" });
    const first = context.transport.accept.mock.calls[0]?.[0].requestId;

    vi.mocked(context.transport.accept).mockRejectedValueOnce(
      new TypeError("Network request failed"),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 6,
        canVerify: false,
        nearbyAccepted: true,
      }),
    );
    expect(await context.coordinator.accept()).toEqual({ kind: "applied" });
    expect(context.transport.accept.mock.calls[1]?.[0].requestId).toBe(first);
    expect(context.coordinator.getState().command).toEqual({ kind: "idle" });
  });

  it("closes the lobby and media after a refusal", async () => {
    const context = setup();
    await joinedWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canJoin: false,
        canVerify: false,
        canAccept: true,
        canRefuse: true,
      }),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(null);
    expect(await context.coordinator.refuse()).toEqual({ kind: "applied" });
    expect(context.transport.refuse).toHaveBeenCalledWith({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
      requestId: expect.any(String),
      noticeVersion,
    });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "ended",
    });
    expect(currentView(context.coordinator)).toBeNull();
  });

  it("confirms handoff through its own proof and stops media after the server commits", async () => {
    const context = setup();
    await joinedWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canJoin: false,
        canVerify: false,
        canHandoff: true,
      }),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "HANDOFF_CONFIRMED", version: 6, authorityRevision: 3 }),
    );
    expect(await context.coordinator.confirmHandoff()).toEqual({ kind: "applied" });
    expect(vi.mocked(context.prove).mock.calls[0]?.[0].action).toBe("recordingOps:confirmHandoff");
    expect(vi.mocked(context.prove).mock.calls[0]?.[0].payload).toEqual({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
      requestId: `${requestIdPrefix}000000000001`,
      callerConfirmed: true,
    });
    expect(context.transport.confirmHandoff).toHaveBeenCalledWith({
      callId,
      expectedCallVersion: 5,
      expectedAuthorityRevision: 2,
      requestId: `${requestIdPrefix}000000000001`,
      callerConfirmed: true,
      recentAuthProof: proof,
    });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "handoff",
    });
  });

  it("never stops media or claims handoff from its own request while the read is unresolved", async () => {
    const context = setup();
    await joinedWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canJoin: false,
        canVerify: false,
        canHandoff: true,
      }),
    );
    vi.mocked(context.transport.confirmHandoff).mockRejectedValueOnce(
      new TypeError("Network request failed"),
    );
    const pending = deferred<unknown>();
    vi.mocked(context.transport.read).mockImplementationOnce(() => pending.promise);
    const confirming = context.coordinator.confirmHandoff();
    await Promise.resolve();
    await Promise.resolve();
    expect(context.coordinator.getState().media.kind).toBe("live");
    pending.resolve(lobbyView({ status: "HANDOFF_CONFIRMED", version: 6, authorityRevision: 3 }));
    expect(await confirming).toEqual({ kind: "applied" });
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "handoff",
    });
  });

  it("keeps media when an ambiguous handoff did not commit and retries the same intent", async () => {
    const context = setup();
    await joinedWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canJoin: false,
        canVerify: false,
        canHandoff: true,
      }),
    );
    vi.mocked(context.transport.confirmHandoff).mockRejectedValueOnce(
      new TypeError("Network request failed"),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canJoin: false,
        canVerify: false,
        canHandoff: true,
      }),
    );
    expect(await context.coordinator.confirmHandoff()).toMatchObject({ kind: "failed" });
    expect(context.coordinator.getState().media.kind).toBe("live");
    const first = vi.mocked(context.prove).mock.calls[0]?.[0].payload.requestId;

    vi.mocked(context.transport.confirmHandoff).mockResolvedValueOnce({});
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "HANDOFF_CONFIRMED", version: 6, authorityRevision: 3 }),
    );
    expect(await context.coordinator.confirmHandoff()).toEqual({ kind: "applied" });
    expect(vi.mocked(context.prove).mock.calls[1]?.[0].payload.requestId).toBe(first);
  });

  it("plays no part in a child join: the lobby view has no child participant or grant", () => {
    expect(Object.keys(lobbyView()).sort()).toEqual(
      [
        "authorityRevision",
        "callId",
        "canAccept",
        "canHandoff",
        "canJoin",
        "canLeave",
        "canRefuse",
        "canVerify",
        "nearbyAccepted",
        "nearbyPresent",
        "noticeVersion",
        "remoteAccepted",
        "remotePresent",
        "role",
        "status",
        "version",
      ].sort(),
    );
  });

  it("leaves with a stable request ID, stops media immediately and reports the closed lobby", async () => {
    const context = setup();
    await joinedWith(context);
    vi.mocked(context.transport.leave).mockRejectedValueOnce(
      new TypeError("Network request failed"),
    );
    expect(await context.coordinator.leave()).toMatchObject({ kind: "failed" });
    const first = context.transport.leave.mock.calls[0]?.[0].requestId;
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "left",
    });

    expect(await context.coordinator.leave()).toEqual({ kind: "applied" });
    expect(context.transport.leave.mock.calls[1]?.[0].requestId).toBe(first);
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "left",
    });
    expect(currentView(context.coordinator)).toBeNull();
  });

  it("stops media on background without auto-joining on return", async () => {
    const context = setup();
    await joinedWith(context);
    context.coordinator.setForeground(false);
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "background",
    });
    context.coordinator.setForeground(true);
    expect(context.coordinator.getState().media.kind).toBe("stopped");
    vi.mocked(context.transport.read).mockResolvedValueOnce(lobbyView({ status: "JOINING" }));
    expect(await context.coordinator.refresh()).toMatchObject({ kind: "applied" });
  });

  it("stops media and pending work on dispose and emits no further state", async () => {
    const context = setup();
    await joinedWith(context);
    let notifications = 0;
    context.coordinator.subscribe(() => {
      notifications += 1;
    });
    const before = notifications;
    const pending = deferred<unknown>();
    vi.mocked(context.transport.read).mockImplementationOnce(() => pending.promise);
    const read = context.coordinator.refresh();
    context.coordinator.dispose();
    pending.resolve(lobbyView());
    expect(await read).toEqual({ kind: "stale" });
    expect(notifications).toBe(before);
    expect(context.coordinator.getState().media).toMatchObject({
      kind: "stopped",
      reason: "unmount",
    });
  });

  it("does not let a poll overwrite a command's fresh read", async () => {
    const context = setup();
    await openWith(context, lobbyView());
    const pendingProof = deferred<string>();
    vi.mocked(context.prove).mockImplementationOnce(() => pendingProof.promise);
    const verifying = context.coordinator.verify();
    expect(await context.coordinator.refresh()).toEqual({ kind: "stale" });
    pendingProof.resolve(proof);
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({ status: "ADULT_VERIFIED", version: 5, canVerify: false }),
    );
    expect(await verifying).toEqual({ kind: "applied" });
  });

  it("allocates a new request ID when the call version changed between attempts", async () => {
    const context = setup();
    await openWith(
      context,
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 5,
        canVerify: false,
        canAccept: true,
        canRefuse: true,
      }),
    );
    vi.mocked(context.transport.accept).mockRejectedValueOnce(
      new ConvexError({ code: "call_version_conflict" }),
    );
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 6,
        canVerify: false,
        canAccept: true,
        canRefuse: true,
      }),
    );
    expect(await context.coordinator.accept()).toMatchObject({ kind: "failed" });
    expect(currentView(context.coordinator)?.version).toBe(6);
    vi.mocked(context.transport.read).mockResolvedValueOnce(
      lobbyView({
        status: "ADULT_VERIFIED",
        version: 7,
        canVerify: false,
        canAccept: false,
        canRefuse: false,
        nearbyAccepted: true,
      }),
    );
    expect(await context.coordinator.accept()).toEqual({ kind: "applied" });
    const first = context.transport.accept.mock.calls[0]?.[0].requestId;
    const second = context.transport.accept.mock.calls[1]?.[0].requestId;
    expect(second).not.toBe(first);
  });
});
