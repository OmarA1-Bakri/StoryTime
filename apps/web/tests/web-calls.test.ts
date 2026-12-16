import { createElement, Fragment, useSyncExternalStore } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CallsWorkspace } from "../app/app/calls/calls-workspace";
import {
  CallInboxController,
  CallServerFailure,
  CallSessionGate,
  acknowledgementKey,
  callViewSchema,
  classifyCall,
  failureFromCode,
  failureReason,
  isChapterSurfaceOpen,
  isIncomingCall,
  isLobbySurfaceOpen,
  receiptHint,
  requestIdSchema,
  sameSession,
  sortCalls,
  unwrap,
} from "../app/app/calls/model";
import type {
  CallCommand,
  CallInboxState,
  CallSummary,
  CallTransport,
  CallView,
  CallWorkspace,
} from "../app/app/calls/model";
import { callEnvironmentFrom, clerkCallBackend, loadCallWorkspace } from "../app/app/calls/convex";
import type { CallBackend } from "../app/app/calls/convex";

const { mockAuth } = vi.hoisted(() => ({ mockAuth: vi.fn() }));
vi.mock("@clerk/nextjs/server", () => ({ auth: mockAuth }));
vi.mock("@clerk/nextjs", () => ({
  useAuth: () => ({ isLoaded: true, sessionId: "session_fixture" }),
  useReverification: (action: unknown) => action,
}));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return { ...react, useSyncExternalStore: vi.fn(react.useSyncExternalStore) };
});
const react = await vi.importActual<typeof import("react")>("react");

const now = 1_000_000;
const request = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function callView(overrides: Partial<CallView> = {}): CallView {
  return {
    callId: "call_fixture",
    status: "RINGING",
    version: 3,
    authorityRevision: 2,
    expiresAt: now + 30_000,
    role: "recipient",
    canAcknowledge: true,
    canAccept: true,
    canDecline: true,
    canCancel: false,
    ...overrides,
  };
}

const workspace: CallWorkspace = {
  adultId: "adult_owner",
  families: [{ familyId: "family_fixture", createdAt: now - 10_000 }],
  profiles: [
    { profileId: "profile_fixture", familyId: "family_fixture", displayName: "Synthetic Sprout" },
  ],
};

const invitedWorkspace: CallWorkspace = { adultId: "adult_guest", families: [], profiles: [] };

const device = {
  deviceId: "device_fixture",
  platform: "web" as const,
  status: "active" as const,
  version: 1,
  hasPushReference: false,
  createdAt: now,
  lastSeenAt: now,
  revokedAt: null,
};

const summary: CallSummary = {
  callId: "call_fixture",
  chapterId: "chapter_fixture",
  expiresAt: now + 60_000,
  status: "CREATED",
  version: 1,
  authorityRevision: 1,
};

const recipients = [{ adultId: "adult_guest", label: "Aunt Ada" }];

function makeTransport(overrides: Partial<CallTransport> = {}) {
  return {
    workspace: vi.fn(async () => workspace),
    registerDevice: vi.fn(async () => device),
    inbox: vi.fn(async () => [] as CallView[]),
    detail: vi.fn(async () => null as CallView | null),
    recipients: vi.fn(async () => recipients),
    acknowledge: vi.fn(async () => null as CallView | null),
    create: vi.fn(async () => summary),
    answer: vi.fn(async () => summary),
    ...overrides,
  } satisfies CallTransport;
}

function makeController(transport: CallTransport, online = true) {
  let nextId = 1;
  return new CallInboxController({
    transport,
    online,
    uuid: () => request(nextId++),
  });
}

async function ready(transport = makeTransport()) {
  const controller = makeController(transport);
  await controller.loadWorkspace();
  await controller.registerDevice();
  return controller;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function commandSummary(status: CallSummary["status"]): CallSummary {
  return { ...summary, status, version: 4, authorityRevision: 2 };
}

function renderCalls(controller: CallInboxController) {
  vi.stubGlobal("React", { createElement, Fragment });
  vi.mocked(useSyncExternalStore)
    .mockImplementation(react.useSyncExternalStore)
    .mockReturnValueOnce(controller.getState());
  return renderToStaticMarkup(createElement(CallsWorkspace, { sessionId: "session_fixture" }));
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("StoryTime foreground call contract", () => {
  it("accepts only the canonical CallView shape with numeric versions and UTC milliseconds", () => {
    expect(callViewSchema.parse(callView())).toEqual(callView());
    expect(callViewSchema.safeParse(callView({ version: "3" as unknown as number })).success).toBe(
      false,
    );
    expect(
      callViewSchema.safeParse(callView({ status: "CONNECTED" as CallView["status"] })).success,
    ).toBe(false);
    expect(callViewSchema.safeParse(callView({ expiresAt: Number.NaN })).success).toBe(false);
    expect(
      callViewSchema.safeParse(callView({ role: "observer" as CallView["role"] })).success,
    ).toBe(false);
    const { canAccept: _removed, ...missingCapability } = callView();
    expect(callViewSchema.safeParse(missingCapability).success).toBe(false);
    expect(requestIdSchema.safeParse(request(1)).success).toBe(true);
    expect(requestIdSchema.safeParse("retry-me").success).toBe(false);
  });

  it("maps server codes to stable UI failures and never forwards an unknown message", () => {
    expect(failureFromCode("call_version_conflict")).toBe("stale");
    expect(failureFromCode("call_claimed")).toBe("claimed");
    expect(failureFromCode("call_expired")).toBe("expired");
    expect(failureFromCode("call_delivery_unproven")).toBe("not_ready");
    expect(failureFromCode("call_device_unavailable")).toBe("device");
    expect(failureFromCode("call_recipient_device_unavailable")).toBe("recipient");
    expect(failureFromCode("call_version_invalid")).toBe("invalid");
    expect(failureFromCode("call_lobby_closed")).toBe("closed");
    expect(failureFromCode("media_authorization_conflict")).toBe("stale");
    expect(failureFromCode("recording_notice_stale")).toBe("stale");
    expect(failureFromCode("recording_handoff_actor_invalid")).toBe("denied");
    expect(failureFromCode("recent_authentication_required")).toBe("recent_auth");
    expect(failureFromCode("rate_limited")).toBe("rate_limited");
    expect(failureFromCode("call_unavailable")).toBe("unavailable");
    expect(failureFromCode("calls_unavailable")).toBe("unavailable");
    expect(failureFromCode("synthetic_provider_detail")).toBe("unavailable");
    expect(failureReason(new CallServerFailure("denied"))).toBe("denied");
    expect(failureReason(new Error("secret stack detail"))).toBe("unavailable");
    expect(sameSession("sess_one", "sess_one")).toBe(true);
    expect(sameSession("sess_one", "sess_two")).toBe(false);
    expect(sameSession("sess_one", null)).toBe(false);
    expect(unwrap({ ok: true, value: 7 })).toBe(7);
    expect(() => unwrap({ ok: false, reason: "stale" })).toThrow(CallServerFailure);
  });

  it("shows an incoming card only for a delivered recipient and expires it at the exact deadline", () => {
    expect(classifyCall(callView(), { now })).toMatchObject({
      phase: "incoming",
      canAccept: true,
      canDecline: true,
      expired: false,
    });
    expect(classifyCall(callView({ role: "caller" }), { now })).toMatchObject({
      phase: "ringing_outgoing",
      canAccept: true,
    });
    expect(
      classifyCall(callView({ canAccept: false, canDecline: false, canAcknowledge: false }), {
        now,
      }),
    ).toMatchObject({ phase: "ringing_elsewhere" });
    for (const status of ["CREATED", "NOTIFYING"] as const) {
      expect(classifyCall(callView({ status }), { now })).toMatchObject({
        phase: "receiving",
        canAcknowledge: true,
        canAccept: false,
        canDecline: false,
      });
      expect(classifyCall(callView({ status, role: "caller" }), { now }).phase).not.toBe(
        "receiving",
      );
    }
    expect(
      classifyCall(callView({ status: "CREATED", role: "caller", canCancel: true }), { now }),
    ).toMatchObject({ phase: "pending", canCancel: true });
    expect(
      classifyCall(callView({ canAccept: false, canDecline: false, canAcknowledge: true }), {
        now,
      }),
    ).toMatchObject({ phase: "receiving", canAcknowledge: true });
    expect(isIncomingCall(callView({ status: "CREATED" }))).toBe(true);
    expect(isIncomingCall(callView({ role: "caller" }))).toBe(false);
    expect(isIncomingCall(callView({ status: "ACCEPTED" }))).toBe(false);
    expect(classifyCall(callView(), { now: now + 30_000 })).toMatchObject({
      phase: "expired",
      expired: true,
      terminal: true,
      canAccept: false,
      canDecline: false,
      canAcknowledge: false,
      canCancel: false,
    });
    expect(classifyCall(callView({ status: "ACCEPTED" }), { now: now + 30_000 })).toMatchObject({
      phase: "accepted",
      expired: false,
    });
  });

  it("keeps the foreground receipt after the fresh server view stops offering acknowledge", () => {
    expect(receiptHint(callView(), {})).toBe("prompt");
    expect(receiptHint(callView({ status: "CREATED", canAcknowledge: true }), {})).toBe("prompt");
    expect(
      receiptHint(callView({ canAcknowledge: false, canAccept: true }), {
        call_fixture: true,
      }),
    ).toBe("received");
    expect(
      receiptHint(callView({ status: "ACCEPTED", canAcknowledge: false }), {
        call_fixture: true,
      }),
    ).toBe("received");
    expect(receiptHint(callView({ role: "caller" }), { call_fixture: true })).toBeNull();
    expect(
      receiptHint(callView({ status: "CANCELLED", canAcknowledge: false }), {
        call_fixture: true,
      }),
    ).toBeNull();
  });

  it("distinguishes local acceptance, an answer elsewhere and terminal states", () => {
    const accepted = callView({ status: "ACCEPTED", canAccept: false, canCancel: true });
    expect(classifyCall(accepted, { now, locallyAccepted: true }).phase).toBe("accepted_local");
    expect(
      classifyCall(accepted, { now, observedRinging: true, locallyAccepted: false }).phase,
    ).toBe("answered_elsewhere");
    expect(classifyCall(accepted, { now }).phase).toBe("accepted");
    for (const [status, phase] of [
      ["DECLINED", "declined"],
      ["MISSED", "missed"],
      ["CANCELLED", "cancelled"],
      ["EXPIRED", "expired"],
      ["FAILED", "failed"],
      ["ENDED", "ended"],
    ] as const) {
      const result = classifyCall(callView({ status }), { now });
      expect(result).toMatchObject({ phase, terminal: true, canAccept: false, canCancel: false });
    }
    expect(classifyCall(callView({ status: "ACTIVE", canCancel: true }), { now })).toMatchObject({
      phase: "chapter_active",
      terminal: false,
      canCancel: true,
    });
    expect(
      sortCalls([callView({ callId: "ended", status: "ENDED" }), callView()], now)[0].callId,
    ).toBe("call_fixture");
    expect(acknowledgementKey("call_fixture", 3)).toBe("ack|call_fixture|3");
  });

  it("keeps the connected chapter surface mounted through ACTIVE and recording stop", () => {
    for (const status of ["HANDOFF_CONFIRMED", "ACTIVE", "RECONNECTING", "ENDING"] as const) {
      const call = callView({ status });
      expect(isChapterSurfaceOpen(call)).toBe(true);
      expect(isLobbySurfaceOpen(call)).toBe(true);
    }
    for (const status of ["ACCEPTED", "JOINING", "ADULT_LOBBY", "ADULT_VERIFIED"] as const) {
      const call = callView({ status });
      expect(isChapterSurfaceOpen(call)).toBe(false);
      expect(isLobbySurfaceOpen(call)).toBe(true);
    }
    expect(classifyCall(callView({ status: "RECONNECTING" }), { now })).toMatchObject({
      phase: "reconnecting",
      terminal: false,
    });
    expect(classifyCall(callView({ status: "ACTIVE" }), { now })).toMatchObject({
      phase: "chapter_active",
    });
    for (const status of [
      "CREATED",
      "NOTIFYING",
      "RINGING",
      "ENDED",
      "DECLINED",
      "MISSED",
      "CANCELLED",
      "EXPIRED",
      "FAILED",
    ] as const) {
      const call = callView({ status });
      expect(isChapterSurfaceOpen(call)).toBe(false);
      expect(isLobbySurfaceOpen(call)).toBe(false);
    }
  });

  it("drops an earlier generation of reads or commands after backgrounding and closure", () => {
    const gate = new CallSessionGate();
    const first = gate.beginRead();
    const second = gate.beginRead();
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(gate.acceptRead(second as number)).toBe(true);
    expect(gate.acceptRead(first as number)).toBe(false);

    const command = gate.beginCommand();
    expect(gate.setForeground(false)).toBe(true);
    expect(gate.acceptCommand(command as number)).toBe(false);
    expect(gate.beginRead()).toBeNull();
    expect(gate.beginCommand()).toBeNull();

    expect(gate.setForeground(true)).toBe(true);
    const restored = gate.beginCommand();
    expect(gate.acceptCommand(restored as number)).toBe(true);
    gate.close();
    expect(gate.acceptCommand(restored as number)).toBe(false);
  });
});

describe("StoryTime call inbox orchestration", () => {
  it("loads signed-in family reads, registers explicitly, then lists for this device", async () => {
    const transport = makeTransport({
      inbox: vi.fn(async () => [callView()]),
    });
    const controller = makeController(transport);
    expect(controller.getState().device).toBeNull();
    expect(transport.inbox).not.toHaveBeenCalled();

    await controller.loadWorkspace();
    expect(controller.getState()).toMatchObject({
      workspace,
      selectedFamilyId: "family_fixture",
      selectedProfileId: "profile_fixture",
      recipients: [{ adultId: "adult_guest", label: "Aunt Ada" }],
      device: null,
    });
    expect(transport.inbox).not.toHaveBeenCalled();

    await controller.registerDevice();
    expect(transport.registerDevice).toHaveBeenCalledTimes(1);
    expect(transport.inbox).toHaveBeenCalledTimes(1);
    expect(controller.getState().device).toEqual(device);
    expect(controller.getState().inbox).toHaveLength(1);
    expect(controller.getState().inboxStatus).toBe("ready");
  });

  it("keeps one request id and one create across duplicate start submits", async () => {
    const pending = deferred<CallSummary>();
    const create = vi.fn((_input: Parameters<CallTransport["create"]>[0]) => pending.promise);
    const controller = await ready(makeTransport({ create }));

    const first = controller.startCall("adult_guest");
    const second = controller.startCall("adult_guest");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toEqual({
      familyId: "family_fixture",
      profileId: "profile_fixture",
      recipientAdultId: "adult_guest",
      requestId: request(1),
    });

    pending.resolve(summary);
    await Promise.all([first, second]);
    expect(create).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({ command: null, lastSuccess: "start" });
  });

  it("uses a fresh request id for a new call after a completed one", async () => {
    const create = vi.fn(async (_input: Parameters<CallTransport["create"]>[0]) => summary);
    const controller = await ready(makeTransport({ create }));
    await controller.startCall("adult_guest");
    await controller.startCall("adult_guest");
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[0][0].requestId).not.toBe(create.mock.calls[1][0].requestId);
  });

  it("retries a lost create with the same request id and re-reads the inbox", async () => {
    let attempts = 0;
    const create = vi.fn(async (_input: Parameters<CallTransport["create"]>[0]) => {
      attempts += 1;
      if (attempts === 1) throw new CallServerFailure("unavailable");
      return summary;
    });
    const inbox = vi.fn(async () => [] as CallView[]);
    const controller = await ready(makeTransport({ create, inbox }));
    const inboxCallsBeforeStart = inbox.mock.calls.length;

    await controller.startCall("adult_guest");
    expect(controller.getState().commandFailure).toBe("unavailable");
    expect(inbox.mock.calls.length).toBe(inboxCallsBeforeStart + 1);
    expect(create.mock.calls[0][0].requestId).toBe(request(1));

    await controller.startCall("adult_guest");
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].requestId).toBe(request(1));
    expect(controller.getState().lastSuccess).toBe("start");
  });

  it("does not read while backgrounded and recovers the workspace on return", async () => {
    const transport = makeTransport();
    const controller = makeController(transport);
    await controller.setForeground(false);
    await controller.loadWorkspace();
    expect(transport.workspace).not.toHaveBeenCalled();
    expect(controller.getState().workspace).toBeNull();

    await controller.setForeground(true);
    expect(transport.workspace).toHaveBeenCalledTimes(1);
    expect(controller.getState()).toMatchObject({
      foreground: true,
      selectedProfileId: "profile_fixture",
      recipientsStatus: "ready",
    });
  });

  it("suppresses an older list response so it cannot overwrite a newer one", async () => {
    const inbox = vi.fn(async () => [] as CallView[]);
    const controller = await ready(makeTransport({ inbox }));
    const older = deferred<CallView[]>();
    const newer = deferred<CallView[]>();
    inbox.mockReset();
    inbox.mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise);

    const first = controller.refreshInbox();
    const second = controller.refreshInbox();
    newer.resolve([callView({ callId: "call_newer" })]);
    await second;
    older.resolve([callView({ callId: "call_older" })]);
    await first;

    expect(controller.getState().inbox.map((call) => call.callId)).toEqual(["call_newer"]);
  });

  it("ignores in-flight results while backgrounded and reads fresh state on return", async () => {
    const inbox = vi.fn(async () => [] as CallView[]);
    const controller = await ready(makeTransport({ inbox }));
    const pending = deferred<CallView[]>();
    inbox.mockReset();
    inbox.mockImplementationOnce(() => pending.promise);

    const refresh = controller.refreshInbox();
    await controller.setForeground(false);
    pending.resolve([callView({ callId: "call_hidden" })]);
    await refresh;
    expect(controller.getState()).toMatchObject({ foreground: false, inbox: [] });

    inbox.mockImplementation(async () => [callView({ callId: "call_visible" })]);
    await controller.setForeground(true);
    expect(controller.getState().inbox.map((call) => call.callId)).toEqual(["call_visible"]);
  });

  it("reconciles an accept after a lost response and marks a local acceptance from fresh state", async () => {
    const inbox = vi.fn(async () => [callView()]);
    const detail = vi.fn(async () =>
      callView({ status: "ACCEPTED", canAccept: false, canCancel: true }),
    );
    let answers = 0;
    const answer = vi.fn(async (_input: Parameters<CallTransport["answer"]>[0]) => {
      answers += 1;
      if (answers === 1) throw new CallServerFailure("unavailable");
      return commandSummary("ACCEPTED");
    });
    const controller = await ready(makeTransport({ inbox, detail, answer }));

    await controller.answer("call_fixture", "accept", 3);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(controller.getState().commandFailure).toBe("unavailable");
    expect(detail).toHaveBeenCalledWith("call_fixture");
    expect(controller.getState().inbox[0]?.status).toBe("ACCEPTED");
    expect(controller.getState().locallyAccepted.call_fixture).toBeUndefined();

    await controller.answer("call_fixture", "accept", 3);
    expect(answer).toHaveBeenCalledTimes(2);
    expect(answer.mock.calls[1][0].requestId).toBe(request(1));
    expect(controller.getState().locallyAccepted.call_fixture).toBe(true);
    expect(controller.getState().lastSuccess).toBe("accept");
  });

  it("reports an answer elsewhere after a claimed accept", async () => {
    const answer = vi.fn(async (_input: Parameters<CallTransport["answer"]>[0]) => {
      throw new CallServerFailure("claimed");
    });
    const detail = vi.fn(async () =>
      callView({ status: "ACCEPTED", canAcknowledge: false, canAccept: false, canCancel: true }),
    );
    const controller = await ready(makeTransport({ answer, detail }));

    await controller.answer("call_fixture", "accept", 3);
    expect(controller.getState().commandFailure).toBe("claimed");
    const [fresh] = controller.getState().inbox;
    expect(fresh).toBeDefined();
    expect(
      classifyCall(fresh as CallView, { now, observedRinging: true, locallyAccepted: false }).phase,
    ).toBe("answered_elsewhere");
  });

  it("acknowledges a receiving card before accept becomes available", async () => {
    const inbox = vi.fn(async () => [
      callView({
        status: "CREATED",
        canAcknowledge: true,
        canAccept: false,
        canDecline: false,
      }),
    ]);
    const acknowledged = callView({
      status: "RINGING",
      canAcknowledge: false,
      canAccept: true,
      canDecline: true,
    });
    const detail = vi.fn(async () => null as CallView | null);
    const ack = vi.fn(
      async (_input: Parameters<CallTransport["acknowledge"]>[0]): Promise<CallView | null> =>
        acknowledged,
    );
    const controller = await ready(makeTransport({ inbox, detail, acknowledge: ack }));
    expect(controller.getState().inbox[0]?.status).toBe("CREATED");

    await controller.acknowledge("call_fixture", 3);
    expect(ack).toHaveBeenCalledTimes(1);
    const [fresh] = controller.getState().inbox;
    expect(fresh).toBeDefined();
    expect(fresh?.status).toBe("RINGING");
    expect(classifyCall(fresh as CallView, { now })).toMatchObject({
      phase: "incoming",
      canAccept: true,
    });
    expect(detail).not.toHaveBeenCalled();
  });

  it("keeps a call-level receipt after the acknowledged snapshot version advances", async () => {
    const inbox = vi.fn(async () => [
      callView({
        status: "CREATED",
        canAcknowledge: true,
        canAccept: false,
        canDecline: false,
      }),
    ]);
    const fresh = callView({
      status: "RINGING",
      version: 4,
      canAcknowledge: false,
      canAccept: true,
      canDecline: true,
    });
    const ack = vi.fn(async () => fresh);
    const controller = await ready(makeTransport({ inbox, acknowledge: ack }));
    await controller.acknowledge("call_fixture", 3);
    const [current] = controller.getState().inbox;
    expect(current).toMatchObject({ version: 4, canAcknowledge: false });
    expect(
      controller.getState().acknowledged[acknowledgementKey("call_fixture", 4)],
    ).toBeUndefined();
    expect(controller.getState().receivedCalls.call_fixture).toBe(true);
    expect(receiptHint(current as CallView, controller.getState().receivedCalls)).toBe("received");
    await controller.acknowledge("call_fixture", 4);
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it("stops retrying an acknowledgement that the server definitively denied", async () => {
    const ack = vi.fn(
      async (_input: Parameters<CallTransport["acknowledge"]>[0]): Promise<CallView | null> => {
        throw new CallServerFailure("denied");
      },
    );
    const controller = await ready(makeTransport({ acknowledge: ack }));
    await controller.acknowledge("call_fixture", 3);
    await controller.acknowledge("call_fixture", 3);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(controller.getState().acknowledgementFailure).toBe("denied");
  });

  it("sends one acknowledgement for a visible card and rejects a background acknowledgement", async () => {
    const ack = vi.fn(
      async (_input: Parameters<CallTransport["acknowledge"]>[0]): Promise<CallView | null> => null,
    );
    const controller = await ready(makeTransport({ acknowledge: ack }));

    await controller.acknowledge("call_fixture", 3);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack.mock.calls[0][0]).toEqual({
      callId: "call_fixture",
      expectedVersion: 3,
      requestId: request(1),
    });
    await controller.acknowledge("call_fixture", 3);
    expect(ack).toHaveBeenCalledTimes(1);

    await controller.setForeground(false);
    await controller.acknowledge("call_other", 1);
    expect(ack).toHaveBeenCalledTimes(1);
  });

  it("deduplicates concurrent acknowledgements and retains a stable id after a lost receipt", async () => {
    const pending = deferred<CallView | null>();
    let acknowledgements = 0;
    const ack = vi.fn(
      (_input: Parameters<CallTransport["acknowledge"]>[0]): Promise<CallView | null> => {
        acknowledgements += 1;
        if (acknowledgements === 1) return pending.promise;
        if (acknowledgements === 2) return Promise.reject(new CallServerFailure("unavailable"));
        return Promise.resolve(null);
      },
    );
    const controller = await ready(makeTransport({ acknowledge: ack }));

    const first = controller.acknowledge("call_fixture", 3);
    const duplicate = controller.acknowledge("call_fixture", 3);
    expect(ack).toHaveBeenCalledTimes(1);
    pending.resolve(null);
    await Promise.all([first, duplicate]);
    expect(controller.getState().acknowledged[acknowledgementKey("call_fixture", 3)]).toBe(true);

    await controller.acknowledge("call_next", 1);
    expect(controller.getState().acknowledgementFailure).toBe("unavailable");
    await controller.acknowledge("call_next", 1);
    expect(ack.mock.calls[1][0].requestId).toBe(ack.mock.calls[2][0].requestId);
    expect(controller.getState().acknowledgementFailure).toBeNull();
  });

  it("stops all reads and commands after an account change", async () => {
    const inbox = vi.fn(async () => [] as CallView[]);
    const create = vi.fn(async (_input: Parameters<CallTransport["create"]>[0]) => summary);
    const controller = await ready(makeTransport({ inbox, create }));
    const inboxCalls = inbox.mock.calls.length;

    controller.accountChanged();
    expect(controller.getState().accountChanged).toBe(true);
    await controller.refreshInbox();
    await controller.startCall("adult_guest");
    expect(inbox.mock.calls.length).toBe(inboxCalls);
    expect(create).not.toHaveBeenCalled();
  });

  it("drops in-flight reads when the account changes or the page unmounts", async () => {
    const accountInbox = vi.fn(async () => [] as CallView[]);
    const controller = await ready(makeTransport({ inbox: accountInbox }));
    const pendingAccount = deferred<CallView[]>();
    accountInbox.mockReset();
    accountInbox.mockImplementationOnce(() => pendingAccount.promise);
    const accountRead = controller.refreshInbox();
    controller.accountChanged();
    pendingAccount.resolve([callView({ callId: "call_after_account_change" })]);
    await accountRead;
    expect(controller.getState().inbox).toEqual([]);

    const unmountInbox = vi.fn(async () => [] as CallView[]);
    const unmounting = await ready(makeTransport({ inbox: unmountInbox }));
    const pendingUnmount = deferred<CallView[]>();
    unmountInbox.mockReset();
    unmountInbox.mockImplementationOnce(() => pendingUnmount.promise);
    const unmountRead = unmounting.refreshInbox();
    unmounting.dispose();
    pendingUnmount.resolve([callView({ callId: "call_after_unmount" })]);
    await unmountRead;
    expect(unmounting.getState().inbox).toEqual([]);
  });

  it("does not pretend a create succeeded when the response is still unknown", async () => {
    const create = vi.fn(async (_input: Parameters<CallTransport["create"]>[0]) => {
      throw new CallServerFailure("offline");
    });
    const controller = await ready(makeTransport({ create }));
    await controller.startCall("adult_guest");
    const state: CallInboxState = controller.getState();
    expect(state.commandFailure).toBe("offline");
    expect(state.lastSuccess).toBeNull();
    expect(state.inbox).toEqual([]);
  });
});

describe("StoryTime browser inbox for invited adults", () => {
  it.each([
    { action: "accept", status: "ACCEPTED", title: "You accepted" },
    { action: "decline", status: "DECLINED", title: "Call declined" },
  ] as const)(
    "renders and settles $action without an owned family or profile",
    async ({ action, status, title }) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      const incoming = callView({ canAcknowledge: false });
      const saved = callView({
        status,
        version: 4,
        canAcknowledge: false,
        canAccept: false,
        canDecline: false,
      });
      const inbox = vi
        .fn<CallTransport["inbox"]>()
        .mockResolvedValueOnce([incoming])
        .mockResolvedValue([saved]);
      const answer = vi.fn<CallTransport["answer"]>().mockResolvedValue(commandSummary(status));
      const transport = makeTransport({
        workspace: vi.fn(async () => invitedWorkspace),
        inbox,
        answer,
        detail: vi.fn(async () => saved),
      });
      const controller = await ready(transport);
      const markup = renderCalls(controller);
      expect(markup).toContain("This browser is registered for calls");
      expect(markup).toContain("Calls for this browser");
      expect(markup).toContain("Family setup needed");
      expect(markup).toContain(">Accept</button>");
      expect(markup).toContain(">Decline</button>");
      expect(markup).not.toMatch(/<select|>Start call</);
      expect(transport.recipients).not.toHaveBeenCalled();
      await controller.startCall("adult_owner");
      expect(transport.create).not.toHaveBeenCalled();

      await controller.answer(incoming.callId, action, incoming.version);
      expect(answer).toHaveBeenCalledTimes(1);
      expect(answer).toHaveBeenCalledWith({
        action,
        callId: incoming.callId,
        expectedVersion: 3,
        requestId: request(1),
      });
      expect(controller.getState().inbox).toEqual([saved]);
      expect(renderCalls(controller)).toContain(`<h3>${title}</h3>`);
      expect(controller.getState().workspace).toEqual(invitedWorkspace);
    },
  );

  it("recovers the registered inbox on return while family spaces remain pending", async () => {
    const pendingWorkspace = deferred<CallWorkspace>();
    const inbox = vi.fn<CallTransport["inbox"]>().mockResolvedValue([]);
    const controller = makeController(
      makeTransport({ workspace: () => pendingWorkspace.promise, inbox }),
    );
    const workspaceRead = controller.loadWorkspace();
    await controller.registerDevice();
    expect(renderCalls(controller)).toContain("No calls right now");
    expect(renderCalls(controller)).toContain("Loading your family spaces");
    await controller.setForeground(false);
    const returning = controller.setForeground(true);
    expect(inbox).toHaveBeenCalledTimes(2);
    pendingWorkspace.resolve(invitedWorkspace);
    await Promise.all([workspaceRead, returning]);
    expect(controller.getState()).toMatchObject({
      workspace: invitedWorkspace,
      loadingWorkspace: false,
    });
  });

  it("shows inbox retry and an empty result independently of unavailable family spaces", async () => {
    const transport = makeTransport({
      workspace: vi.fn(async () => {
        throw new CallServerFailure("denied");
      }),
      inbox: vi
        .fn<CallTransport["inbox"]>()
        .mockRejectedValueOnce(new CallServerFailure("unavailable"))
        .mockResolvedValueOnce([]),
    });
    const controller = await ready(transport);
    const failed = renderCalls(controller);
    expect(failed).toContain("Retry inbox");
    expect(failed).toContain("Retry family spaces");
    expect(failed).not.toContain("No calls right now");
    await controller.refreshInbox();
    expect(renderCalls(controller)).toContain("No calls right now");
    expect(controller.getState().workspaceFailure).toBe("denied");
  });

  it.each(["stale", "denied"] as const)(
    "re-renders the recipient outcome after a %s answer",
    async (reason) => {
      vi.spyOn(Date, "now").mockReturnValue(now);
      const incoming = callView({ canAcknowledge: false });
      const current = callView({
        status: "CANCELLED",
        version: 4,
        canAcknowledge: false,
        canAccept: false,
        canDecline: false,
      });
      const controller = await ready(
        makeTransport({
          workspace: async () => invitedWorkspace,
          inbox: vi
            .fn<CallTransport["inbox"]>()
            .mockResolvedValueOnce([incoming])
            .mockResolvedValue(reason === "stale" ? [current] : []),
          answer: vi.fn<CallTransport["answer"]>().mockRejectedValue(new CallServerFailure(reason)),
          detail: async () => (reason === "stale" ? current : null),
        }),
      );
      expect(renderCalls(controller)).toContain(">Accept</button>");
      await controller.answer(incoming.callId, "accept", incoming.version);
      const markup = renderCalls(controller);
      expect(markup).toContain(reason === "stale" ? "This call changed" : "can’t access that call");
      expect(markup).toContain(reason === "stale" ? "Call cancelled" : "No calls right now");
      expect(markup).not.toMatch(/>Accept<|>Decline<|>Start call</);
      expect(controller.getState().locallyAccepted).toEqual({});
    },
  );

  it("keeps the owner’s profile selection and start form available", async () => {
    const pendingRecipients = deferred<typeof recipients>();
    const lookup = vi.fn<CallTransport["recipients"]>(() => pendingRecipients.promise);
    const controller = makeController(makeTransport({ recipients: lookup }));
    await controller.registerDevice();
    const outgoing = controller.loadWorkspace();
    // The workspace result starts the recipient lookup in a microtask.
    await Promise.resolve();
    expect(lookup).toHaveBeenCalledWith("family_fixture", "profile_fixture");
    await controller.refreshInbox();
    pendingRecipients.resolve(recipients);
    await outgoing;

    const markup = renderCalls(controller);
    expect(markup).toContain("Synthetic Sprout");
    expect(markup).toContain("Aunt Ada");
    expect(markup).toMatch(/<button type="submit">Start call<\/button>/);
    expect(markup).not.toContain("Family setup needed");
  });
});

describe("StoryTime call server binding", () => {
  it("refuses an old account before asking Clerk for a token", async () => {
    const getToken = vi.fn();
    mockAuth.mockResolvedValueOnce({ userId: "adult_new", sessionId: "session_new", getToken });
    await expect(clerkCallBackend("session_old")).rejects.toMatchObject({
      reason: "account_changed",
    });
    expect(getToken).not.toHaveBeenCalled();
  });

  it("fails closed on missing configuration and environment", async () => {
    const getToken = vi.fn().mockResolvedValue("synthetic-token");
    mockAuth.mockResolvedValue({ userId: "adult_fixture", sessionId: "session_fixture", getToken });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", undefined);
    await expect(clerkCallBackend("session_fixture")).rejects.toMatchObject({
      reason: "unavailable",
    });
    expect(getToken).not.toHaveBeenCalled();
    expect(() => callEnvironmentFrom(undefined)).toThrow(CallServerFailure);
    expect(() => callEnvironmentFrom("local")).toThrow(CallServerFailure);
    expect(callEnvironmentFrom("test")).toBe("test");
    expect(callEnvironmentFrom("production")).toBe("production");
  });

  it("calls the contracted query and mutation paths with the same-session token", async () => {
    const getToken = vi.fn().mockResolvedValue("synthetic-token");
    mockAuth.mockResolvedValue({
      userId: "adult_fixture",
      sessionId: "session_fixture",
      sessionClaims: { aud: ["convex"] },
      getToken,
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const success = (value: unknown) => new Response(JSON.stringify({ status: "success", value }));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(success(recipients))
      .mockResolvedValueOnce(success([callView()]))
      .mockResolvedValueOnce(success(callView()))
      .mockResolvedValueOnce(success(callView({ canAcknowledge: false, canAccept: true })))
      .mockResolvedValueOnce(success(summary))
      .mockResolvedValueOnce(success(device));
    vi.stubGlobal("fetch", fetcher);
    const call = await clerkCallBackend("session_fixture");

    await expect(call.recipients("family_fixture", "profile_fixture")).resolves.toEqual(recipients);
    await expect(call.inbox()).resolves.toHaveLength(1);
    await expect(call.detail("call_fixture")).resolves.toMatchObject({ callId: "call_fixture" });
    await expect(
      call.acknowledge({
        callId: "call_fixture",
        expectedVersion: 3,
        requestId: request(1),
      }),
    ).resolves.toMatchObject({ callId: "call_fixture", canAccept: true });
    await expect(
      call.create({
        familyId: "family_fixture",
        profileId: "profile_fixture",
        recipientAdultId: "adult_guest",
        requestId: request(2),
      }),
    ).resolves.toEqual(summary);
    await expect(call.registerDevice("test")).resolves.toEqual(device);

    expect(getToken.mock.calls).toEqual([[]]);
    expect(fetcher).toHaveBeenCalledTimes(6);
    const bodies = fetcher.mock.calls.map(([, init]) =>
      JSON.parse(String((init as RequestInit).body)),
    );
    expect(bodies).toEqual([
      {
        path: "callInbox:recipients",
        args: [{ familyId: "family_fixture", profileId: "profile_fixture" }],
        format: "convex_encoded_json",
      },
      { path: "callInbox:list", args: [{}], format: "convex_encoded_json" },
      {
        path: "callInbox:detail",
        args: [{ callId: "call_fixture" }],
        format: "convex_encoded_json",
      },
      {
        path: "callInbox:acknowledge",
        args: [{ callId: "call_fixture", expectedVersion: 3, requestId: request(1) }],
        format: "convex_encoded_json",
      },
      {
        path: "calls:create",
        args: [
          {
            familyId: "family_fixture",
            profileId: "profile_fixture",
            recipientAdultId: "adult_guest",
            requestId: request(2),
          },
        ],
        format: "convex_encoded_json",
      },
      {
        path: "devices:register",
        args: [{ environment: "test", platform: "web" }],
        format: "convex_encoded_json",
      },
    ]);
    expect(fetcher).toHaveBeenCalledWith(
      "https://fixture.convex.cloud/api/query",
      expect.objectContaining({
        cache: "no-store",
        redirect: "error",
        headers: {
          Authorization: "Bearer synthetic-token",
          "Content-Type": "application/json",
        },
      }),
    );
    expect(fetcher).toHaveBeenCalledWith(
      "https://fixture.convex.cloud/api/mutation",
      expect.anything(),
    );
  });

  it("reads the signed-in adult, families and child profiles through the same token", async () => {
    const getToken = vi.fn().mockResolvedValue("synthetic-token");
    mockAuth.mockResolvedValue({
      userId: "adult_fixture",
      sessionId: "session_fixture",
      sessionClaims: { aud: "convex" },
      getToken,
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const success = (value: unknown) => new Response(JSON.stringify({ status: "success", value }));
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(success({ _id: "adult_fixture" }))
      .mockResolvedValueOnce(success([{ _id: "family_fixture", createdAt: now }]))
      .mockResolvedValueOnce(
        success([
          { _id: "profile_fixture", familyId: "family_fixture", displayName: "Synthetic Sprout" },
        ]),
      );
    vi.stubGlobal("fetch", fetcher);
    const call = await clerkCallBackend("session_fixture");
    await expect(loadCallWorkspace(call)).resolves.toEqual({
      ...workspace,
      adultId: "adult_fixture",
      families: [{ familyId: "family_fixture", createdAt: now }],
    });
    expect(
      fetcher.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)).path),
    ).toEqual(["users:getCurrent", "families:listMine", "profiles:listMine"]);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it("keeps every command on its canonical calls mutation and validates request ids", async () => {
    const getToken = vi.fn().mockResolvedValue("synthetic-token");
    mockAuth.mockResolvedValue({
      userId: "adult_fixture",
      sessionId: "session_fixture",
      sessionClaims: { aud: "convex" },
      getToken,
    });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const fetcher = vi.fn(
      async (url: string, _init?: RequestInit) =>
        new Response(
          JSON.stringify({
            status: "success",
            value: url.includes("mutation") ? commandSummary("ACCEPTED") : null,
          }),
        ),
    );
    vi.stubGlobal("fetch", fetcher);
    const call = await clerkCallBackend("session_fixture");

    for (const action of ["accept", "decline", "cancel"] as CallCommand[]) {
      await call.answer({
        callId: "call_fixture",
        expectedVersion: 4,
        requestId: request(3),
        action,
      });
    }
    const paths = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).path);
    expect(paths).toEqual(["calls:accept", "calls:decline", "calls:cancel"]);
    await expect(
      call.answer({
        callId: "call_fixture",
        expectedVersion: 4,
        requestId: "retry-me",
        action: "accept",
      }),
    ).rejects.toMatchObject({ reason: "invalid" });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("maps Convex application errors and HTTP denial without leaking provider messages", async () => {
    const getToken = vi.fn().mockResolvedValue("synthetic-token");
    mockAuth.mockResolvedValue({ userId: "adult_fixture", sessionId: "session_fixture", getToken });
    vi.stubEnv("NEXT_PUBLIC_CONVEX_URL", "https://fixture.convex.cloud");
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            status: "error",
            errorMessage: "synthetic internal detail",
            errorData: { code: "call_version_conflict" },
          }),
          { status: 560 },
        ),
      )
      .mockResolvedValueOnce(new Response("denied", { status: 401 }))
      .mockResolvedValueOnce(new Response("not json", { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: "success", value: { not: "a call" } })),
      );
    vi.stubGlobal("fetch", fetcher);
    const call = await clerkCallBackend("session_fixture");

    await expect(call.inbox()).rejects.toMatchObject({ reason: "stale" });
    await expect(call.inbox()).rejects.toMatchObject({ reason: "session" });
    await expect(call.inbox()).rejects.toMatchObject({ reason: "unavailable" });
    await expect(call.detail("call_fixture")).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("maps signed-in records into the browser workspace without inventing ids", async () => {
    const call = {
      currentAdult: vi.fn(async () => ({ _id: "adult_fixture" })),
      families: vi.fn(async () => [{ _id: "family_fixture", createdAt: now }]),
      profiles: vi.fn(async () => [
        { _id: "profile_fixture", familyId: "family_fixture", displayName: "Synthetic Sprout" },
      ]),
    } as unknown as CallBackend;
    await expect(loadCallWorkspace(call)).resolves.toEqual({
      adultId: "adult_fixture",
      families: [{ familyId: "family_fixture", createdAt: now }],
      profiles: [
        {
          profileId: "profile_fixture",
          familyId: "family_fixture",
          displayName: "Synthetic Sprout",
        },
      ],
    });
    const missing = {
      ...call,
      currentAdult: vi.fn(async () => null),
    } as unknown as CallBackend;
    await expect(loadCallWorkspace(missing)).rejects.toMatchObject({ reason: "denied" });
  });
});
