import { getFunctionName } from "convex/server";
import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdultLobbyView } from "../../lib/adultLobby";
import type { CallId } from "../../lib/foregroundCalls";
import { useAdultLobby } from "./useAdultLobby";

const { query, mutation, runHandoff, runWithProof, cleanups } = vi.hoisted(() => ({
  query: vi.fn(),
  mutation: vi.fn(),
  runHandoff: vi.fn(),
  runWithProof: vi.fn(),
  cleanups: [] as (() => void)[],
}));

vi.mock("@clerk/expo", () => ({ useSession: () => ({ session: null }) }));
vi.mock("convex/react", () => ({ useConvex: () => ({ query, mutation }) }));
vi.mock("../../lib/AuthRouter", () => ({ useChildModeHandoff: () => runHandoff }));
vi.mock("../profile/AdultReverification", () => ({
  useAdultReverification: () => ({ runWithProof }),
}));
vi.mock("react-native", () => ({
  AppState: {
    currentState: "active",
    addEventListener: () => ({ remove: vi.fn() }),
  },
}));
vi.mock("react", () => ({
  useEffect: (setup: () => void | (() => void)) => {
    const cleanup = setup();
    if (cleanup) cleanups.push(cleanup);
  },
  useRef: <T>(current: T) => ({ current }),
  useState: <T>(initial: () => T) => [initial(), vi.fn()],
}));

const callId = "call_fixture" as CallId;
const proof = "synthetic_adult_proof";
const lobbyView: AdultLobbyView = {
  callId,
  status: "ADULT_VERIFIED",
  version: 5,
  authorityRevision: 2,
  role: "nearby",
  noticeVersion: "recording-fixture-1",
  remotePresent: true,
  nearbyPresent: true,
  remoteAccepted: true,
  nearbyAccepted: true,
  canJoin: false,
  canVerify: false,
  canAccept: false,
  canRefuse: false,
  canHandoff: true,
  canLeave: true,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function unmount() {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
}

async function mountLobby() {
  const { coordinator } = useAdultLobby("adult_session_fixture", callId);
  expect(await coordinator.refresh()).toEqual({ kind: "applied", view: lobbyView });
  return coordinator;
}

beforeEach(() => {
  vi.resetAllMocks();
  query.mockResolvedValue(lobbyView);
  runWithProof.mockResolvedValue(proof);
});

afterEach(unmount);

describe("mobile lobby handoff transport", () => {
  it("waits for adult proof and the pending navigation guard before sending the exact mutation", async () => {
    const coordinator = await mountLobby();
    const verify = deferred<string>();
    const guardEntered = deferred<void>();
    const guardReady = deferred<void>();
    const sent = deferred<void>();
    const response = deferred<unknown>();
    runWithProof.mockReturnValueOnce(verify.promise);
    runHandoff.mockImplementationOnce(async (_intent, send: () => Promise<unknown>) => {
      guardEntered.resolve();
      await guardReady.promise;
      return send();
    });
    mutation.mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });

    const confirmation = coordinator.confirmHandoff();
    expect(runWithProof).toHaveBeenCalledOnce();
    expect(runHandoff).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();

    verify.resolve(proof);
    await guardEntered.promise;
    const command = runWithProof.mock.calls[0]?.[0];
    expect(command).toEqual({
      action: "recordingOps:confirmHandoff",
      payload: {
        callId,
        requestId: expect.any(String),
        expectedCallVersion: 5,
        expectedAuthorityRevision: 2,
        callerConfirmed: true,
      },
    });
    expect(runHandoff).toHaveBeenCalledWith(
      { callId, requestId: command.payload.requestId },
      expect.any(Function),
    );
    expect(mutation).not.toHaveBeenCalled();
    await coordinator.refresh();
    expect(coordinator.getState().command).toEqual({ kind: "running", action: "handoff" });
    expect(mutation).not.toHaveBeenCalled();

    guardReady.resolve();
    await sent.promise;
    const [reference, args] = mutation.mock.calls[0] ?? [];
    expect(getFunctionName(reference)).toBe("recordingOps:confirmHandoff");
    expect(args).toEqual({ ...command.payload, recentAuthProof: proof });
    expect(await coordinator.confirmHandoff()).toEqual({ kind: "blocked", reason: "busy" });
    query.mockResolvedValue(null);
    response.resolve({});
    expect(await confirmation).toEqual({ kind: "applied" });
    expect(mutation).toHaveBeenCalledOnce();
  });

  it("leaves transmission to the guard and retries a rejected handoff with the same bound request", async () => {
    const coordinator = await mountLobby();
    runHandoff
      .mockRejectedValueOnce(new Error("Could not persist pending navigation"))
      .mockImplementation((_intent, send: () => Promise<unknown>) => send());
    mutation.mockRejectedValueOnce(new ConvexError({ code: "recording_authority_changed" }));

    expect(await coordinator.confirmHandoff()).toMatchObject({ kind: "failed" });
    expect(mutation).not.toHaveBeenCalled();
    expect(await coordinator.confirmHandoff()).toMatchObject({
      kind: "failed",
      code: "recording_authority_changed",
    });
    expect(mutation).toHaveBeenCalledOnce();
    expect(runHandoff.mock.calls[1]?.[0]).toEqual(runHandoff.mock.calls[0]?.[0]);
  });

  it("does not reach the guard or mutation if the lobby unmounts during verification", async () => {
    const coordinator = await mountLobby();
    const verify = deferred<string>();
    runWithProof.mockReturnValueOnce(verify.promise);

    const confirmation = coordinator.confirmHandoff();
    unmount();
    verify.resolve(proof);

    expect(await confirmation).toEqual({ kind: "stale" });
    expect(runHandoff).not.toHaveBeenCalled();
    expect(mutation).not.toHaveBeenCalled();
  });

  it("does not apply a delayed mutation response to a disposed lobby", async () => {
    const coordinator = await mountLobby();
    const sent = deferred<void>();
    const response = deferred<unknown>();
    runHandoff.mockImplementationOnce((_intent, send: () => Promise<unknown>) => send());
    mutation.mockImplementationOnce(() => {
      sent.resolve();
      return response.promise;
    });

    const confirmation = coordinator.confirmHandoff();
    await sent.promise;
    unmount();
    const reads = query.mock.calls.length;
    response.resolve({});

    expect(await confirmation).toEqual({ kind: "stale" });
    expect(query).toHaveBeenCalledTimes(reads);
    expect(runHandoff).toHaveBeenCalledOnce();
  });
});
