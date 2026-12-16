import { ConvexError } from "convex/values";
import { describe, expect, it, vi } from "vitest";
import type { FamilyId, ProfileId } from "./profileSetup";
import {
  adultAccess,
  callActions,
  callErrorCode,
  callErrorMessage,
  callPresentation,
  callStatuses,
  callsEntryStep,
  createCallCommand,
  createCallRequestId,
  createCallsCoordinator,
  incomingCallKey,
  incomingStep,
  isAcceptedStatus,
  isTerminalStatus,
  nativeCallPlatform,
  parseCallRecipients,
  parseCallSummary,
  parseCallView,
  parseCallViews,
  parseRegisteredDevice,
  resolveCallEnvironment,
  type AdultId,
  type CallCommandArgs,
  type CallEnvironment,
  type CreateCallArgs,
  type CallId,
  type CallPlatform,
  type CallView,
  type ForegroundCallsTransport,
} from "./foregroundCalls";

const familyId = "family_1" as FamilyId;
const profileId = "profile_1" as ProfileId;
const recipientId = "adult_2" as AdultId;

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function callView(overrides: Partial<CallView> = {}): CallView {
  return {
    callId: "call_1" as CallId,
    status: "RINGING",
    version: 2,
    authorityRevision: 1,
    expiresAt: 10_000,
    role: "recipient",
    canAcknowledge: false,
    canAccept: true,
    canDecline: true,
    canCancel: false,
    ...overrides,
  };
}

function fakeTransport() {
  return {
    registerDevice: vi.fn(
      async (_args: {
        environment: CallEnvironment;
        platform: CallPlatform;
      }): Promise<unknown> => ({
        deviceId: "device_1",
        platform: "ios",
        status: "active",
        version: 1,
      }),
    ),
    recipients: vi.fn(
      async (_args: { familyId: FamilyId; profileId: ProfileId }): Promise<unknown> => [
        { adultId: "adult_2", label: "Uncle Sam" },
      ],
    ),
    list: vi.fn(async (_args: Record<string, never>): Promise<unknown> => []),
    detail: vi.fn(async (_args: { callId: CallId }): Promise<unknown> => null),
    acknowledge: vi.fn(async (_args: CallCommandArgs): Promise<unknown> => ({})),
    create: vi.fn(async (_args: CreateCallArgs): Promise<unknown> => ({ callId: "call_1" })),
    accept: vi.fn(async (_args: CallCommandArgs): Promise<unknown> => ({})),
    decline: vi.fn(async (_args: CallCommandArgs): Promise<unknown> => ({})),
    cancel: vi.fn(async (_args: CallCommandArgs): Promise<unknown> => ({})),
  } satisfies ForegroundCallsTransport;
}

function setup(transport = fakeTransport()) {
  const clock = { now: 1_000 };
  let nextId = 0;
  const newId = vi.fn(() => `00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`);
  const coordinator = createCallsCoordinator({ transport, newId, now: () => clock.now });
  return { transport, coordinator, newId, clock };
}

async function readyJourney() {
  const context = setup();
  context.coordinator.bindAccount("adult_session_1");
  const registered = await context.coordinator.register({
    environment: "development",
    platform: "ios",
  });
  expect(registered).toEqual({ kind: "applied" });
  return context;
}

describe("call payload boundaries", () => {
  it("accepts only a complete canonical call view", () => {
    expect(parseCallView(callView())).toEqual(callView());
    for (const corrupt of [
      null,
      [],
      { ...callView(), callId: "" },
      { ...callView(), callId: "call 1" },
      { ...callView(), status: "RINGING " },
      { ...callView(), version: 0 },
      { ...callView(), version: 1.5 },
      { ...callView(), authorityRevision: -1 },
      { ...callView(), expiresAt: Number.NaN },
      { ...callView(), expiresAt: 0 },
      { ...callView(), role: "adult" },
      { ...callView(), canAccept: "yes" },
      { ...callView(), canCancel: undefined },
    ]) {
      expect(parseCallView(corrupt)).toBeNull();
    }
  });

  it("rejects duplicate or oversized call lists instead of rendering partial data", () => {
    expect(parseCallViews([])).toEqual([]);
    expect(parseCallViews([callView(), callView()])).toBeNull();
    expect(parseCallViews([callView(), callView({ callId: "call_2" as CallId })])).toHaveLength(2);
    expect(parseCallViews({})).toBeNull();
    expect(parseCallViews(Array.from({ length: 51 }, () => callView()))).toBeNull();
  });

  it("trims safe adult labels and rejects control characters and duplicates", () => {
    expect(parseCallRecipients([{ adultId: "adult_2", label: "  Uncle Sam  " }])).toEqual([
      { adultId: "adult_2", label: "Uncle Sam" },
    ]);
    expect(parseCallRecipients([])).toEqual([]);
    for (const corrupt of [
      [{ adultId: "adult_2", label: "" }],
      [{ adultId: "adult_2", label: "Line\nBreak" }],
      [{ adultId: "adult_2", label: "x".repeat(81) }],
      [
        { adultId: "adult_2", label: "One" },
        { adultId: "adult_2", label: "Two" },
      ],
      [{ adultId: "bad id", label: "One" }],
      [{ adultId: "adult_2" }],
    ]) {
      expect(parseCallRecipients(corrupt)).toBeNull();
    }
  });

  it("validates device registration and creation summaries", () => {
    expect(
      parseRegisteredDevice({
        deviceId: "device_1",
        platform: "ios",
        status: "active",
        version: 1,
      }),
    ).toEqual({ deviceId: "device_1", platform: "ios", status: "active", version: 1 });
    expect(
      parseRegisteredDevice({
        deviceId: "device_1",
        platform: "watch",
        status: "active",
        version: 1,
      }),
    ).toBeNull();
    expect(
      parseRegisteredDevice({
        deviceId: "device_1",
        platform: "ios",
        status: "active",
        version: 0,
      }),
    ).toBeNull();
    expect(parseCallSummary({ callId: "call_1", status: "CREATED" })).toEqual({
      callId: "call_1",
    });
    expect(parseCallSummary({ callId: "" })).toBeNull();
  });

  it("takes only an opaque call key from a deep link", () => {
    expect(incomingCallKey(undefined)).toBeNull();
    expect(incomingCallKey({})).toBeNull();
    expect(incomingCallKey({ callId: "call_1" })).toBe("call_1");
    expect(incomingCallKey({ callId: ["call_1", "call_2"] })).toBeNull();
    expect(incomingCallKey({ callId: "call 1" })).toBeNull();
    expect(incomingCallKey({ callId: "call_1/../other" })).toBeNull();
  });

  it("resolves only supported native platforms and environments", () => {
    expect(nativeCallPlatform("ios")).toBe("ios");
    expect(nativeCallPlatform("android")).toBe("android");
    expect(nativeCallPlatform("web")).toBeNull();
    expect(resolveCallEnvironment("test")).toBe("test");
    expect(resolveCallEnvironment("preview")).toBe("preview");
    expect(resolveCallEnvironment("local")).toBe("development");
    expect(resolveCallEnvironment(undefined)).toBe("development");
  });

  it("generates request IDs that satisfy the server's UUID v4 command contract", () => {
    const pattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const generated = new Set(Array.from({ length: 50 }, () => createCallRequestId()));
    expect(generated.size).toBe(50);
    for (const id of generated) expect(id).toMatch(pattern);
  });
});

describe("adult access and journey availability", () => {
  it("waits, signs out, verifies and only then allows calls", () => {
    expect(
      adultAccess({
        authLoaded: false,
        signedIn: undefined,
        sessionId: undefined,
        convexLoading: true,
        convexAuthenticated: false,
      }),
    ).toEqual({ kind: "checking" });
    expect(
      adultAccess({
        authLoaded: true,
        signedIn: false,
        sessionId: null,
        convexLoading: false,
        convexAuthenticated: false,
      }),
    ).toEqual({ kind: "signed_out" });
    expect(
      adultAccess({
        authLoaded: true,
        signedIn: true,
        sessionId: "session_1",
        convexLoading: false,
        convexAuthenticated: false,
      }),
    ).toEqual({ kind: "unverified" });
    expect(
      adultAccess({
        authLoaded: true,
        signedIn: true,
        sessionId: "session_1",
        convexLoading: false,
        convexAuthenticated: true,
      }),
    ).toEqual({ kind: "ready" });
  });

  it("explains every entry state before a call can start", () => {
    const ready = { kind: "ready" as const };
    const device = { kind: "ready" as const, deviceId: "device_1", platform: "ios" as const };
    const recipients = { kind: "ready" as const, items: [{ adultId: recipientId, label: "Sam" }] };
    const base = {
      access: ready,
      platform: "ios" as const,
      online: true,
      device,
      recipients,
      hasProfile: true,
    };
    expect(callsEntryStep({ ...base, access: { kind: "checking" } })).toEqual({
      kind: "checking_auth",
    });
    expect(callsEntryStep({ ...base, access: { kind: "signed_out" } })).toEqual({
      kind: "signed_out",
    });
    expect(callsEntryStep({ ...base, access: { kind: "unverified" } })).toEqual({
      kind: "unverified",
    });
    expect(callsEntryStep({ ...base, platform: null })).toEqual({ kind: "unsupported" });
    expect(callsEntryStep({ ...base, online: false })).toEqual({ kind: "offline" });
    expect(callsEntryStep({ ...base, device: { kind: "idle" } })).toEqual({ kind: "register" });
    expect(callsEntryStep({ ...base, device: { kind: "registering" } })).toEqual({
      kind: "registering",
    });
    expect(
      callsEntryStep({
        ...base,
        device: { kind: "error", message: "No", code: "device_unavailable" },
      }),
    ).toEqual({ kind: "device_error", message: "No", code: "device_unavailable" });
    expect(callsEntryStep({ ...base, hasProfile: false })).toEqual({ kind: "choose_profile" });
    expect(callsEntryStep({ ...base, recipients: { kind: "idle" } })).toEqual({
      kind: "loading_recipients",
    });
    expect(callsEntryStep({ ...base, recipients: { kind: "loading" } })).toEqual({
      kind: "loading_recipients",
    });
    expect(
      callsEntryStep({
        ...base,
        recipients: { kind: "error", message: "No", code: null },
      }),
    ).toEqual({ kind: "recipients_error", message: "No" });
    expect(callsEntryStep({ ...base, recipients: { kind: "ready", items: [] } })).toEqual({
      kind: "no_recipients",
    });
    expect(callsEntryStep(base)).toEqual({ kind: "ready" });
  });
});

describe("server-authoritative call presentation", () => {
  it("attributes a child safety request to the child without changing the server call phase", () => {
    for (const status of ["HANDOFF_CONFIRMED", "ENDING", "ENDED", "CANCELLED"] as const) {
      for (const role of ["caller", "recipient"] as const) {
        const view = callView({ status, role, childSafetyRequested: true });
        expect(parseCallView(view)).toEqual(view);
        expect(callPresentation(view, 1_000)).toMatchObject({
          detail: "A child asked for help or to stop during this family call.",
          terminal: isTerminalStatus(status),
          accepted: isAcceptedStatus(status),
        });
      }
    }
    expect(parseCallView({ ...callView(), childSafetyRequested: false })).toBeNull();
    expect(callPresentation(callView({ status: "CANCELLED" }), 1_000).detail).toBe(
      "The other adult cancelled this call.",
    );
  });

  it("returns a concrete presentation for every canonical status and both roles", () => {
    for (const status of callStatuses) {
      for (const role of ["caller", "recipient"] as const) {
        const presentation = callPresentation(callView({ status, role }), 1_000);
        expect(presentation.title.length).toBeGreaterThan(0);
        expect(presentation.detail.length).toBeGreaterThan(0);
        expect(presentation.terminal).toBe(isTerminalStatus(status));
        expect(presentation.accepted).toBe(isAcceptedStatus(status));
        expect(presentation.expired).toBe(false);
      }
    }
  });

  it("never claims acceptance before the server reports an accepted phase", () => {
    expect(isAcceptedStatus("RINGING")).toBe(false);
    expect(isAcceptedStatus("ACCEPTED")).toBe(true);
    expect(isAcceptedStatus("ACTIVE")).toBe(true);
    expect(isAcceptedStatus("ENDED")).toBe(false);
    expect(isAcceptedStatus("DECLINED")).toBe(false);
    const accepted = callPresentation(callView({ status: "ACCEPTED" }), 1_000);
    expect(accepted).toMatchObject({ accepted: true, terminal: false });
    expect(accepted.title).toBe("You accepted this call");
  });

  it("turns an answered deadline into a local expired presentation at the exact boundary", () => {
    const view = callView({ expiresAt: 2_000 });
    expect(callPresentation(view, 1_999).expired).toBe(false);
    const expired = callPresentation(view, 2_000);
    expect(expired).toMatchObject({ expired: true, terminal: true, accepted: false });
    expect(expired.title).toBe("This call expired");
    expect(callActions(view, 2_000)).toEqual({
      acknowledge: false,
      accept: false,
      decline: false,
      cancel: false,
    });
  });

  it("maps only server flags with the matching role into UI actions", () => {
    expect(callActions(callView({ canAcknowledge: true }), 1_000)).toEqual({
      acknowledge: true,
      accept: true,
      decline: true,
      cancel: false,
    });
    expect(
      callActions(
        callView({ role: "caller", canAcknowledge: true, canAccept: true, canCancel: true }),
        1_000,
      ),
    ).toEqual({ acknowledge: false, accept: false, decline: false, cancel: true });
    expect(
      callActions(
        callView({
          status: "CREATED",
          canAcknowledge: true,
          canAccept: false,
          canDecline: false,
        }),
        1_000,
      ),
    ).toMatchObject({ acknowledge: true, accept: false, decline: false });
    expect(
      callActions(callView({ status: "ACCEPTED", canAccept: true, canDecline: true }), 1_000),
    ).toEqual({ acknowledge: false, accept: false, decline: false, cancel: false });
    expect(callActions(callView({ status: "ENDED", canCancel: true }), 1_000)).toEqual({
      acknowledge: false,
      accept: false,
      decline: false,
      cancel: false,
    });
  });

  it("treats only a recipient call matching the linked key as incoming", () => {
    const ready = { kind: "ready" as const };
    const linked = "call_1" as CallId;
    const checking = incomingStep({
      access: ready,
      callId: linked,
      call: { kind: "idle" },
      now: 1,
    });
    expect(checking).toEqual({ kind: "checking_call" });
    expect(
      incomingStep({
        access: ready,
        callId: null,
        call: { kind: "idle" },
        now: 1,
      }),
    ).toEqual({ kind: "invalid_link" });
    expect(
      incomingStep({
        access: ready,
        callId: linked,
        call: { kind: "ready", view: null },
        now: 1,
      }),
    ).toMatchObject({ kind: "unavailable" });
    expect(
      incomingStep({
        access: ready,
        callId: linked,
        call: { kind: "ready", view: callView({ role: "caller" }) },
        now: 1,
      }),
    ).toMatchObject({ kind: "unavailable" });
    expect(
      incomingStep({
        access: ready,
        callId: linked,
        call: { kind: "ready", view: callView({ callId: "call_2" as CallId }) },
        now: 1,
      }),
    ).toMatchObject({ kind: "unavailable" });
    expect(
      incomingStep({
        access: ready,
        callId: linked,
        call: { kind: "error", message: "Denied", code: "call_access_denied" },
        now: 1,
      }),
    ).toEqual({ kind: "error", message: "Denied" });
  });

  it("shows incoming, accepted and terminal incoming states from fresh server data", () => {
    const ready = { kind: "ready" as const };
    const linked = "call_1" as CallId;
    const incoming = incomingStep({
      access: ready,
      callId: linked,
      call: {
        kind: "ready",
        view: callView({
          status: "RINGING",
          canAcknowledge: true,
          canAccept: false,
          canDecline: false,
        }),
      },
      now: 1_000,
    });
    expect(incoming).toMatchObject({ kind: "incoming", ready: false });
    const answerable = incomingStep({
      access: ready,
      callId: linked,
      call: { kind: "ready", view: callView({ status: "RINGING", canAcknowledge: false }) },
      now: 1_000,
    });
    expect(answerable).toMatchObject({ kind: "incoming", ready: true });
    expect(
      incomingStep({
        access: ready,
        callId: linked,
        call: { kind: "ready", view: callView({ status: "ACCEPTED" }) },
        now: 1_000,
      }),
    ).toMatchObject({ kind: "accepted" });
    expect(
      incomingStep({
        access: ready,
        callId: linked,
        call: { kind: "ready", view: callView({ status: "CANCELLED" }) },
        now: 1_000,
      }),
    ).toMatchObject({ kind: "terminal", presentation: { title: "Call cancelled" } });
    expect(
      incomingStep({
        access: ready,
        callId: linked,
        call: { kind: "ready", view: callView({ expiresAt: 1_000 }) },
        now: 1_000,
      }),
    ).toMatchObject({ kind: "terminal", presentation: { expired: true } });
    expect(
      incomingStep({
        access: { kind: "signed_out" },
        callId: linked,
        call: { kind: "ready", view: callView() },
        now: 1_000,
      }),
    ).toEqual({ kind: "signed_out" });
  });
});

describe("redacted call errors", () => {
  it("maps every known failure code to an actionable message", () => {
    const cases: [string, string][] = [
      ["device_environment_mismatch", "different call environment"],
      ["device_session_required", "Sign in again"],
      ["device_binding_conflict", "another adult sign-in"],
      ["device_unavailable", "Set up family calls"],
      ["device_revoked", "Calls were turned off"],
      ["call_access_denied", "family access"],
      ["call_consent_unavailable", "Parental consent"],
      ["call_entitlement_unavailable", "adventure credit"],
      ["call_recipient_device_unavailable", "set up family calls"],
      ["call_claimed", "another device"],
      ["call_expired", "expired"],
      ["call_version_conflict", "changed"],
      ["call_delivery_unproven", "could not confirm"],
      ["call_intent_unavailable", "no longer available"],
      ["calls_unavailable", "not available in this build"],
    ];
    for (const [code, fragment] of cases) {
      const message = callErrorMessage(new ConvexError({ code }));
      expect(callErrorCode(new ConvexError({ code }))).toBe(code);
      expect(message).toContain(fragment);
    }
  });

  it("never surfaces transport or provider text", () => {
    expect(callErrorMessage(new TypeError("Network request failed"))).toContain("connection");
    const unknown = callErrorMessage(
      new ConvexError({ code: "synthetic_unknown", details: "private family name" }),
    );
    expect(unknown).toBe("StoryTime could not finish this call step. Try again.");
    expect(unknown).not.toContain("private family name");
    expect(callErrorCode(new Error("raw"))).toBeNull();
  });
});

describe("stable request IDs", () => {
  it("keeps one ID across retries of the same intent and clears it after success", () => {
    let next = 0;
    const command = createCallCommand(() => `request_${++next}`);
    const first = command.start("start", "intent-a");
    expect(first?.requestId).toBe("request_1");
    expect(command.start("start", "intent-a")).toBeUndefined();
    expect(command.finish(first!, false)).toBe(true);
    const retry = command.start("start", "intent-a");
    expect(retry?.requestId).toBe("request_1");
    command.finish(retry!, true);
    expect(command.start("start", "intent-a")?.requestId).toBe("request_2");
  });

  it("replaces the ID when the intent changes and clears on cancel", () => {
    let next = 0;
    const command = createCallCommand(() => `request_${++next}`);
    const first = command.start("accept", "version-1")!;
    command.finish(first, false);
    expect(command.start("accept", "version-2")?.requestId).toBe("request_2");
    command.cancel();
    expect(command.start("accept", "version-2")?.requestId).toBe("request_3");
  });
});

describe("foreground call coordinator", () => {
  it("requires an explicit session-bound device registration first", async () => {
    const { coordinator, transport } = setup();
    coordinator.bindAccount("adult_session_1");

    expect(await coordinator.start({ familyId, profileId, recipientAdultId: recipientId })).toEqual(
      {
        kind: "blocked",
        reason: "device",
      },
    );
    expect(transport.create).not.toHaveBeenCalled();

    const result = await coordinator.register({ environment: "development", platform: "ios" });
    expect(result).toEqual({ kind: "applied" });
    expect(transport.registerDevice).toHaveBeenCalledWith({
      environment: "development",
      platform: "ios",
    });
    expect(coordinator.getState().device).toEqual({
      kind: "ready",
      deviceId: "device_1",
      platform: "ios",
    });
  });

  it("reports re-registration and environment failures without trusting the device payload", async () => {
    const { coordinator, transport } = setup();
    coordinator.bindAccount("adult_session_1");
    vi.mocked(transport.registerDevice).mockResolvedValueOnce({
      deviceId: "device_1",
      platform: "ios",
      status: "revoked",
      version: 2,
    });
    const revoked = await coordinator.register({ environment: "development", platform: "ios" });
    expect(revoked).toMatchObject({ kind: "failed", code: "device_revoked" });
    expect(coordinator.getState().device).toMatchObject({ kind: "error" });

    vi.mocked(transport.registerDevice).mockRejectedValueOnce(
      new ConvexError({ code: "device_environment_mismatch" }),
    );
    const mismatch = await coordinator.register({ environment: "development", platform: "ios" });
    expect(mismatch).toMatchObject({ kind: "failed", code: "device_environment_mismatch" });
    expect(coordinator.getState().device).toMatchObject({
      kind: "error",
      message: expect.stringContaining("different call environment"),
    });
  });

  it("loads recipients and keeps the newest response when they arrive out of order", async () => {
    const { coordinator, transport } = await readyJourney();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    vi.mocked(transport.recipients)
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);

    const older = coordinator.loadRecipients({ familyId, profileId });
    const newer = coordinator.loadRecipients({ familyId, profileId });
    second.resolve([{ adultId: "adult_3", label: "Aunt Ada" }]);
    expect(await newer).toMatchObject({ kind: "applied" });
    first.resolve([{ adultId: "adult_2", label: "Uncle Sam" }]);
    expect(await older).toEqual({ kind: "stale" });
    expect(coordinator.getState().recipients).toEqual({
      kind: "ready",
      items: [{ adultId: "adult_3", label: "Aunt Ada" }],
    });
  });

  it("drops recipient responses after an account change or a background transition", async () => {
    const { coordinator, transport } = await readyJourney();
    const pending = deferred<unknown>();
    vi.mocked(transport.recipients).mockImplementationOnce(() => pending.promise);
    const loading = coordinator.loadRecipients({ familyId, profileId });
    coordinator.bindAccount("adult_session_2");
    pending.resolve([{ adultId: "adult_3", label: "Aunt Ada" }]);
    expect(await loading).toEqual({ kind: "stale" });
    expect(coordinator.getState()).toMatchObject({
      account: "adult_session_2",
      recipients: { kind: "idle" },
      device: { kind: "idle" },
    });

    coordinator.bindAccount("adult_session_1");
    await coordinator.register({ environment: "development", platform: "ios" });
    const backgrounded = deferred<unknown>();
    vi.mocked(transport.recipients).mockImplementationOnce(() => backgrounded.promise);
    const load = coordinator.loadRecipients({ familyId, profileId });
    coordinator.setForeground(false);
    backgrounded.resolve([{ adultId: "adult_3", label: "Aunt Ada" }]);
    expect(await load).toEqual({ kind: "stale" });
    expect(coordinator.getState().recipients).toEqual({ kind: "idle" });

    coordinator.setForeground(true);
    vi.mocked(transport.recipients).mockResolvedValueOnce([
      { adultId: "adult_3", label: "Aunt Ada" },
    ]);
    expect(await coordinator.loadRecipients({ familyId, profileId })).toMatchObject({
      kind: "applied",
    });
  });

  it("surfaces recipient read failures with a redacted retry message", async () => {
    const { coordinator, transport } = await readyJourney();
    vi.mocked(transport.recipients).mockRejectedValueOnce(new TypeError("Network request failed"));
    expect(await coordinator.loadRecipients({ familyId, profileId })).toMatchObject({
      kind: "failed",
    });
    expect(coordinator.getState().recipients).toMatchObject({
      kind: "error",
      message: expect.stringContaining("connection"),
    });

    vi.mocked(transport.recipients).mockResolvedValueOnce([]);
    expect(await coordinator.loadRecipients({ familyId, profileId })).toEqual({
      kind: "applied",
      items: [],
    });
    expect(coordinator.getState().recipients).toEqual({ kind: "ready", items: [] });
  });

  it("suppresses duplicate starts and keeps the request ID after a lost response", async () => {
    const { coordinator, transport, newId } = await readyJourney();
    vi.mocked(transport.create).mockRejectedValueOnce(new TypeError("Network request failed"));
    const first = await coordinator.start({ familyId, profileId, recipientAdultId: recipientId });
    expect(first).toMatchObject({ kind: "failed" });
    expect(transport.create).toHaveBeenCalledTimes(1);
    const firstRequest = vi.mocked(transport.create).mock.calls[0]?.[0].requestId;
    expect(firstRequest).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );

    vi.mocked(transport.create).mockResolvedValueOnce({ callId: "call_1" });
    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ role: "caller", canAcknowledge: false, canAccept: false, canDecline: false }),
    );
    const retry = await coordinator.start({ familyId, profileId, recipientAdultId: recipientId });
    expect(retry).toEqual({ kind: "applied" });
    expect(vi.mocked(transport.create).mock.calls[1]?.[0].requestId).toBe(firstRequest);
    expect(newId).toHaveBeenCalledTimes(1);
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { role: "caller", status: "RINGING" },
    });
  });

  it("does not start twice while the first start is still in flight", async () => {
    const { coordinator, transport } = await readyJourney();
    const pending = deferred<unknown>();
    vi.mocked(transport.create).mockImplementationOnce(() => pending.promise);
    const first = coordinator.start({ familyId, profileId, recipientAdultId: recipientId });
    expect(await coordinator.start({ familyId, profileId, recipientAdultId: recipientId })).toEqual(
      { kind: "duplicate" },
    );
    expect(transport.create).toHaveBeenCalledTimes(1);
    pending.resolve({ callId: "call_1" });
    expect(await first).toEqual({ kind: "applied" });
  });

  it("ignores a start response that arrives after the account changed", async () => {
    const { coordinator, transport } = await readyJourney();
    const pending = deferred<unknown>();
    vi.mocked(transport.create).mockImplementationOnce(() => pending.promise);
    const start = coordinator.start({ familyId, profileId, recipientAdultId: recipientId });
    coordinator.bindAccount("adult_session_2");
    pending.resolve({ callId: "call_1" });
    expect(await start).toEqual({ kind: "stale" });
    expect(coordinator.getState()).toMatchObject({
      account: "adult_session_2",
      call: { kind: "idle" },
      command: { kind: "idle" },
    });
  });

  it("uses a fresh request ID after a request conflict and keeps failures retryable", async () => {
    const { coordinator, transport, newId } = await readyJourney();
    vi.mocked(transport.create).mockRejectedValueOnce(
      new ConvexError({ code: "call_request_conflict" }),
    );
    const conflict = await coordinator.start({
      familyId,
      profileId,
      recipientAdultId: recipientId,
    });
    expect(conflict).toMatchObject({ kind: "failed", code: "call_request_conflict" });
    const conflictRequest = vi.mocked(transport.create).mock.calls[0]?.[0].requestId;

    vi.mocked(transport.create).mockRejectedValueOnce(new TypeError("offline"));
    await coordinator.start({ familyId, profileId, recipientAdultId: recipientId });
    expect(vi.mocked(transport.create).mock.calls[1]?.[0].requestId).not.toBe(conflictRequest);
    expect(newId).toHaveBeenCalledTimes(2);
  });

  it("keeps the creation request ID when the follow-up read fails", async () => {
    const { coordinator, transport } = await readyJourney();
    vi.mocked(transport.create).mockResolvedValue({ callId: "call_1" });
    vi.mocked(transport.detail).mockRejectedValueOnce(new TypeError("Network request failed"));
    expect(
      await coordinator.start({ familyId, profileId, recipientAdultId: recipientId }),
    ).toMatchObject({ kind: "failed" });
    const request = vi.mocked(transport.create).mock.calls[0]?.[0].requestId;

    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ role: "caller", canAcknowledge: false, canAccept: false, canDecline: false }),
    );
    expect(await coordinator.start({ familyId, profileId, recipientAdultId: recipientId })).toEqual(
      { kind: "applied" },
    );
    expect(vi.mocked(transport.create).mock.calls[1]?.[0].requestId).toBe(request);
  });

  it("reads fresh state after every command instead of trusting the mutation result", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({ status: "RINGING", canAcknowledge: false, canAccept: true });
    vi.mocked(transport.accept).mockResolvedValueOnce({ status: "ACCEPTED" });
    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ status: "DECLINED", canAccept: false, canDecline: false }),
    );
    const outcome = await coordinator.answer(view, "accept");
    expect(outcome).toEqual({ kind: "applied" });
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { status: "DECLINED" },
    });
    const call = coordinator.getState().call;
    if (call.kind !== "ready" || !call.view) throw new Error("expected a call view");
    expect(callPresentation(call.view, 1_000).accepted).toBe(false);
  });

  it("blocks answers before StoryTime has confirmed delivery", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({ canAcknowledge: true, canAccept: false });
    expect(await coordinator.answer(view, "accept")).toEqual({
      kind: "blocked",
      reason: "not_allowed",
    });
    expect(transport.accept).not.toHaveBeenCalled();
  });

  it("acknowledges only a call that is visibly displayed and in the foreground", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({ canAcknowledge: true, canAccept: false });
    expect(await coordinator.acknowledge(view)).toEqual({
      kind: "blocked",
      reason: "not_visible",
    });
    coordinator.setIncomingVisible(view.callId);
    coordinator.setForeground(false);
    coordinator.setForeground(true);
    expect(await coordinator.acknowledge(view)).toEqual({
      kind: "blocked",
      reason: "not_visible",
    });
    expect(transport.acknowledge).not.toHaveBeenCalled();

    coordinator.setIncomingVisible(view.callId);
    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ canAcknowledge: false, canAccept: true }),
    );
    expect(await coordinator.acknowledge(view)).toEqual({ kind: "applied" });
    expect(transport.acknowledge).toHaveBeenCalledWith({
      callId: view.callId,
      expectedVersion: view.version,
      requestId: expect.any(String),
    });
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { canAcknowledge: false, canAccept: true },
    });
  });

  it("does not acknowledge caller cards or expired cards", async () => {
    const { coordinator, transport } = await readyJourney();
    const caller = callView({ role: "caller", canAcknowledge: true });
    coordinator.setIncomingVisible(caller.callId);
    expect(await coordinator.acknowledge(caller)).toEqual({
      kind: "blocked",
      reason: "not_allowed",
    });
    const expired = callView({ canAcknowledge: true, expiresAt: 1_000 });
    coordinator.setIncomingVisible(expired.callId);
    expect(await coordinator.acknowledge(expired)).toEqual({ kind: "blocked", reason: "expired" });
    expect(transport.acknowledge).not.toHaveBeenCalled();
  });

  it("suppresses an acknowledgement response after backgrounding or unmount", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({ canAcknowledge: true, canAccept: false });
    coordinator.setIncomingVisible(view.callId);
    const pending = deferred<unknown>();
    vi.mocked(transport.acknowledge).mockImplementationOnce(() => pending.promise);
    const acknowledgement = coordinator.acknowledge(view);
    coordinator.setForeground(false);
    pending.resolve({});
    expect(await acknowledgement).toEqual({ kind: "stale" });
    expect(coordinator.getState().call).toEqual({ kind: "idle" });

    coordinator.setForeground(true);
    coordinator.setIncomingVisible(view.callId);
    const disposed = deferred<unknown>();
    let notifications = 0;
    coordinator.subscribe(() => {
      notifications += 1;
    });
    vi.mocked(transport.acknowledge).mockImplementationOnce(() => disposed.promise);
    const afterDispose = coordinator.acknowledge(view);
    coordinator.dispose();
    const current = notifications;
    disposed.resolve({});
    expect(await afterDispose).toEqual({ kind: "stale" });
    expect(notifications).toBe(current);
    expect(transport.detail).not.toHaveBeenCalled();
  });

  it("retries an acknowledgement with the same request ID after a lost response", async () => {
    const { coordinator, transport, newId } = await readyJourney();
    const view = callView({ canAcknowledge: true, canAccept: false });
    coordinator.setIncomingVisible(view.callId);
    vi.mocked(transport.acknowledge).mockRejectedValueOnce(new TypeError("Network request failed"));
    expect(await coordinator.acknowledge(view)).toMatchObject({ kind: "failed" });
    const first = vi.mocked(transport.acknowledge).mock.calls[0]?.[0].requestId;

    vi.mocked(transport.acknowledge).mockResolvedValueOnce({});
    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ canAcknowledge: false, canAccept: true }),
    );
    expect(await coordinator.acknowledge(view)).toEqual({ kind: "applied" });
    expect(vi.mocked(transport.acknowledge).mock.calls[1]?.[0].requestId).toBe(first);
    expect(newId).toHaveBeenCalledTimes(1);
  });

  it("retries an accept with the same request ID after a lost response", async () => {
    const { coordinator, transport, newId } = await readyJourney();
    const view = callView({ canAccept: true, canAcknowledge: false });
    vi.mocked(transport.accept).mockRejectedValueOnce(new TypeError("Network request failed"));
    expect(await coordinator.answer(view, "accept")).toMatchObject({ kind: "failed" });
    const first = vi.mocked(transport.accept).mock.calls[0]?.[0].requestId;

    vi.mocked(transport.accept).mockResolvedValueOnce({});
    vi.mocked(transport.detail).mockResolvedValueOnce(callView({ status: "ACCEPTED" }));
    expect(await coordinator.answer(view, "accept")).toEqual({ kind: "applied" });
    expect(vi.mocked(transport.accept).mock.calls[1]?.[0].requestId).toBe(first);
    expect(newId).toHaveBeenCalledTimes(1);
  });

  it("blocks an expired answer locally without contacting the server", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({ expiresAt: 1_000, canAccept: true, canAcknowledge: false });
    expect(await coordinator.answer(view, "accept")).toEqual({
      kind: "blocked",
      reason: "expired",
    });
    expect(transport.accept).not.toHaveBeenCalled();
  });
  it("reports answered elsewhere and reads the authoritative accepted state", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({ canAccept: true, canAcknowledge: false });
    vi.mocked(transport.accept).mockRejectedValueOnce(new ConvexError({ code: "call_claimed" }));
    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ status: "ACCEPTED", canAccept: false, canDecline: false }),
    );
    expect(await coordinator.answer(view, "accept")).toMatchObject({
      kind: "failed",
      code: "call_claimed",
    });
    expect(coordinator.getState().notice?.message).toContain("another device");
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { status: "ACCEPTED" },
    });
  });

  it("cancels a caller's call and shows the terminal server status", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({
      role: "caller",
      canAcknowledge: false,
      canAccept: false,
      canDecline: false,
      canCancel: true,
    });
    vi.mocked(transport.cancel).mockResolvedValueOnce({});
    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ role: "caller", status: "CANCELLED", canCancel: false }),
    );
    expect(await coordinator.cancelCall(view)).toEqual({ kind: "applied" });
    const call = coordinator.getState().call;
    if (call.kind !== "ready" || !call.view) throw new Error("expected a call view");
    expect(call.view.status).toBe("CANCELLED");
    expect(callActions(call.view, 1_000).cancel).toBe(false);
  });

  it("declines an incoming call and keeps terminal state until a new intent", async () => {
    const { coordinator, transport } = await readyJourney();
    const view = callView({ canDecline: true, canAccept: true });
    vi.mocked(transport.decline).mockResolvedValueOnce({});
    vi.mocked(transport.detail).mockResolvedValueOnce(
      callView({ status: "DECLINED", canAccept: false, canDecline: false }),
    );
    expect(await coordinator.answer(view, "decline")).toEqual({ kind: "applied" });
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { status: "DECLINED" },
    });
    coordinator.startAnother();
    expect(coordinator.getState().call).toEqual({ kind: "idle" });
  });

  it("chooses the open call from a device inbox and ignores terminal history", async () => {
    const { coordinator, transport } = await readyJourney();
    vi.mocked(transport.list).mockResolvedValueOnce([
      callView({ callId: "call_terminal" as CallId, status: "ENDED" }),
      callView({ callId: "call_open" as CallId, status: "RINGING" }),
    ]);
    expect(await coordinator.refreshCall()).toMatchObject({
      kind: "applied",
      view: { callId: "call_open" },
    });
    vi.mocked(transport.list).mockResolvedValueOnce([]);
    expect(await coordinator.refreshCall()).toMatchObject({ kind: "applied", view: null });
  });

  it("keeps the latest call read when inbox responses resolve out of order", async () => {
    const { coordinator, transport } = await readyJourney();
    const first = deferred<unknown>();
    const second = deferred<unknown>();
    vi.mocked(transport.list)
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    const older = coordinator.refreshCall();
    const newer = coordinator.refreshCall();
    second.resolve([callView({ callId: "call_2" as CallId })]);
    expect(await newer).toMatchObject({ kind: "applied", view: { callId: "call_2" } });
    first.resolve([callView({ callId: "call_1" as CallId })]);
    expect(await older).toEqual({ kind: "stale" });
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { callId: "call_2" },
    });
  });

  it("rejects a detail payload that is not bound to the requested call", async () => {
    const { coordinator, transport } = await readyJourney();
    vi.mocked(transport.detail).mockResolvedValueOnce(callView({ callId: "call_2" as CallId }));
    expect(await coordinator.refreshCall("call_1" as CallId)).toMatchObject({ kind: "failed" });
    expect(coordinator.getState().call).toMatchObject({
      kind: "error",
      message: expect.stringContaining("could not"),
    });
  });

  it("keeps the last good call view when a periodic refresh fails", async () => {
    const { coordinator, transport } = await readyJourney();
    vi.mocked(transport.detail).mockResolvedValueOnce(callView({ status: "ACCEPTED" }));
    await coordinator.refreshCall("call_1" as CallId);
    vi.mocked(transport.detail).mockRejectedValueOnce(new TypeError("offline"));
    expect(await coordinator.refreshCall("call_1" as CallId)).toMatchObject({ kind: "failed" });
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { status: "ACCEPTED" },
    });
    expect(coordinator.getState().notice).toMatchObject({
      kind: "warning",
      message: expect.stringContaining("Could not refresh"),
    });
  });

  it("does not let a background poll overwrite a command's fresh state", async () => {
    const { coordinator, transport } = await readyJourney();
    const poll = deferred<unknown>();
    vi.mocked(transport.detail).mockImplementationOnce(() => poll.promise);
    const stalePoll = coordinator.refreshCall("call_1" as CallId);
    const view = callView({ canAccept: true });
    vi.mocked(transport.accept).mockResolvedValueOnce({});
    vi.mocked(transport.detail).mockResolvedValueOnce(callView({ status: "ACCEPTED" }));
    expect(await coordinator.answer(view, "accept")).toEqual({ kind: "applied" });
    poll.resolve(callView({ status: "RINGING", canAccept: true }));
    expect(await stalePoll).toEqual({ kind: "stale" });
    expect(coordinator.getState().call).toMatchObject({
      kind: "ready",
      view: { status: "ACCEPTED" },
    });
  });

  it("resets every call-scoped state when the account changes", async () => {
    const { coordinator } = await readyJourney();
    coordinator.setIncomingVisible("call_1" as CallId);
    coordinator.bindAccount("adult_session_9");
    expect(coordinator.getState()).toMatchObject({
      account: "adult_session_9",
      foreground: true,
      device: { kind: "idle" },
      recipients: { kind: "idle" },
      call: { kind: "idle" },
      command: { kind: "idle" },
    });
  });
});
