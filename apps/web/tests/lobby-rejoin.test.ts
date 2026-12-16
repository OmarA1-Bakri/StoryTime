import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRANT_ID, PHONE_SESSION, TABLET_SESSION } from "./fixtures/callDb";
import {
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";
import {
  RECORDING_NOTICE_VERSION,
  callCommand,
  calls,
  lobby,
  lobbyCommand,
  presenceEvent,
  request,
  setupRecordingTest,
  verificationArgs,
  type LobbyResult,
} from "./fixtures/recordingDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Binding = ReturnType<typeof lobbyCommand>;
type Verification = ReturnType<typeof verificationArgs>;
type View = LobbyResult & {
  canJoin: boolean;
  role: "remote" | "nearby";
  remotePresent: boolean;
  nearbyPresent: boolean;
};
type Handler<Args, Result> = { _handler: (ctx: TestContext, args: Args) => Promise<Result> };

const { read } = await vi.importActual<{ read: Handler<{ callId: string }, View | null> }>(
  "../../../convex/adultLobbyView",
);
const transport = await vi.importActual<{
  request: Handler<
    Binding,
    { stage: "provision" | "bound"; roomName: string; roomSid: string | null }
  >;
  authorize: Handler<
    Binding,
    {
      role: View["role"];
      roomName: string;
      roomSid: string;
      identity: string;
      version: number;
      authorityRevision: number;
    }
  >;
}>("../../../convex/lobbyTransport");
const recording = await vi.importActual<{
  accept: Handler<Omit<Verification, "callerConfirmed"> & { noticeVersion: string }, unknown>;
  confirmHandoff: Handler<Verification, LobbyResult & { recording: string }>;
}>("../../../convex/recordingOps");

let fixture: Awaited<ReturnType<typeof setupRecordingTest>>;

beforeEach(async () => {
  fixture = await setupRecordingTest();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

async function joinableView(ctx: TestContext, callId: string) {
  const view = await read._handler(ctx, { callId });
  if (!view?.canJoin) throw new Error("Expected an authenticated, joinable adult lobby view");
  return view;
}

async function expectDenied(ctx: TestContext, binding: Binding, code: string) {
  const before = fixture.db.snapshot();
  for (const handler of [transport.request, transport.authorize]) {
    await expect(fixture.invoke<Binding, unknown>(handler, ctx, binding)).rejects.toMatchObject({
      data: { code },
    });
  }
  expect(fixture.db.snapshot()).toEqual(before);
}

async function claimAndOpen() {
  const accepted = await fixture.claim();
  const opening = lobbyCommand(await joinableView(fixture.db.caller, accepted.callId));
  const { roomName } = await fixture.invoke(transport.request, fixture.db.caller, opening);
  const room = await fixture.begin(accepted);
  expect(room.roomName).toBe(roomName);
  await expect(
    fixture.invoke(transport.authorize, fixture.db.caller, opening),
  ).resolves.toMatchObject({
    roomSid: room.roomSid,
    identity: room.remoteIdentity,
  });
  return { accepted, opening, room };
}

describe("adult lobby transport with projected call versions", () => {
  it("joins the second adult from a fresh view after the first adult is present", async () => {
    const { accepted, room } = await claimAndOpen();
    const { db, internal, invoke } = fixture;
    const joined = await invoke(lobby.recordPresence, internal, presenceEvent(room, "remote"));
    const view = await joinableView(db.recipient, accepted.callId);
    expect(view).toMatchObject({
      role: "nearby",
      status: "JOINING",
      version: joined.version,
      remotePresent: true,
      nearbyPresent: false,
    });

    const before = db.snapshot();
    const binding = lobbyCommand(view);
    await expect(invoke(transport.request, db.recipient, binding)).resolves.toMatchObject({
      stage: "bound",
      roomName: room.roomName,
      roomSid: room.roomSid,
    });
    await expect(invoke(transport.authorize, db.recipient, binding)).resolves.toMatchObject({
      role: "nearby",
      identity: room.nearbyIdentity,
      roomSid: room.roomSid,
      version: view.version,
      authorityRevision: view.authorityRevision,
    });
    expect(db.snapshot()).toEqual(before);
    expect(db.tables.callSessions[0].adultLobby).toMatchObject({
      openedFromVersion: accepted.version,
    });
  });

  it("allows both adults to open concurrently with the same accepted version", async () => {
    const accepted = await fixture.claim();
    const { db, invoke } = fixture;
    const participants = [db.caller, db.recipient];
    const openings = await Promise.all(
      participants.map(async (ctx) => {
        const binding = lobbyCommand(await joinableView(ctx, accepted.callId));
        const response = await invoke(transport.request, ctx, binding);
        expect(response).toMatchObject({ stage: "provision", roomSid: null });
        return binding;
      }),
    );
    expect(openings).toEqual([lobbyCommand(accepted), lobbyCommand(accepted)]);

    const rooms = await Promise.all([fixture.begin(accepted), fixture.begin(accepted)]);
    expect(rooms[0]).toEqual(rooms[1]);
    const credentials = await Promise.all(
      participants.map((ctx, index) => invoke(transport.authorize, ctx, openings[index])),
    );
    expect(credentials).toMatchObject([
      { identity: rooms[0].remoteIdentity, roomSid: rooms[0].roomSid },
      { identity: rooms[0].nearbyIdentity, roomSid: rooms[0].roomSid },
    ]);
    expect(db.tables.callSessions[0]).toMatchObject({
      version: accepted.version + 1,
      adultLobby: { openedFromVersion: accepted.version },
    });
  });

  it("rejoins the same identity and room after a disconnect advances the version", async () => {
    const { accepted, room } = await claimAndOpen();
    const { db, internal, invoke } = fixture;
    await invoke(lobby.recordPresence, internal, presenceEvent(room, "remote"));
    await invoke(lobby.recordPresence, internal, presenceEvent(room, "nearby"));
    const connected = await joinableView(db.caller, accepted.callId);
    expect(connected.status).toBe("ADULT_LOBBY");

    vi.setSystemTime(ISSUED_AT + 1);
    const left = await invoke(
      lobby.recordPresence,
      internal,
      presenceEvent(room, "remote", {
        kind: "left",
        eventId: "remote-left",
      }),
    );
    const disconnected = await joinableView(db.caller, accepted.callId);
    expect(disconnected).toMatchObject({
      status: "JOINING",
      version: left.version,
      remotePresent: false,
      nearbyPresent: true,
    });
    const binding = lobbyCommand(disconnected);
    await expect(invoke(transport.request, db.caller, binding)).resolves.toMatchObject({
      stage: "bound",
      roomSid: room.roomSid,
    });
    await expect(invoke(transport.authorize, db.caller, binding)).resolves.toMatchObject({
      identity: room.remoteIdentity,
      roomName: room.roomName,
      roomSid: room.roomSid,
      version: left.version,
      authorityRevision: disconnected.authorityRevision,
    });
    await expectDenied(db.caller, lobbyCommand(connected), "call_version_conflict");

    vi.setSystemTime(ISSUED_AT + 2);
    const rejoined = await invoke(
      lobby.recordPresence,
      internal,
      presenceEvent(room, "remote", {
        connectionId: "remote-reconnected",
        eventId: "remote-rejoined",
      }),
    );
    expect(await joinableView(db.caller, accepted.callId)).toMatchObject({
      status: "ADULT_LOBBY",
      version: rejoined.version,
      remotePresent: true,
      nearbyPresent: true,
    });
  });

  it("rejects an intermediate version that changes between request and authorize, and a future version", async () => {
    const { accepted, room } = await claimAndOpen();
    const { db, internal, invoke } = fixture;
    const old = lobbyCommand(await joinableView(db.recipient, accepted.callId));
    await expect(invoke(transport.request, db.recipient, old)).resolves.toMatchObject({
      stage: "bound",
    });
    await invoke(lobby.recordPresence, internal, presenceEvent(room, "remote"));
    const current = await joinableView(db.recipient, accepted.callId);
    expect(current.version).toBe(old.expectedCallVersion + 1);
    await expectDenied(db.recipient, old, "call_version_conflict");
    await expectDenied(
      db.recipient,
      {
        ...lobbyCommand(current),
        expectedCallVersion: current.version + 1,
      },
      "call_version_conflict",
    );
  });

  it("requires the exact accepted version before provisioning and keeps it as begin provenance", async () => {
    const accepted = await fixture.claim();
    const { db, internal, invoke } = fixture;
    const opening = lobbyCommand(await joinableView(db.caller, accepted.callId));
    const future = { ...opening, expectedCallVersion: accepted.version + 1 };
    await expect(invoke(transport.request, db.caller, future)).rejects.toMatchObject({
      data: { code: "call_version_conflict" },
    });
    expect(db.tables.callSessions[0].adultLobby).toBeUndefined();
    const room = await fixture.begin(accepted);
    const current = lobbyCommand(await joinableView(db.caller, accepted.callId));
    await expect(
      invoke(lobby.begin, internal, { ...current, roomSid: room.roomSid }),
    ).rejects.toMatchObject({
      data: { code: "call_lobby_conflict" },
    });
    await expect(
      invoke(lobby.begin, internal, { ...opening, roomSid: room.roomSid }),
    ).resolves.toEqual(room);
    expect(db.tables.callSessions[0].adultLobby).toMatchObject({
      openedFromVersion: opening.expectedCallVersion,
    });
  });

  it("revalidates revision, trusted participants, canonical room and current consent", async () => {
    const { accepted, room } = await claimAndOpen();
    const { db } = fixture;
    const binding = lobbyCommand(await joinableView(db.recipient, accepted.callId));
    await expectDenied(db.bind(GUARDIAN_ID, TABLET_SESSION), binding, "call_transport_denied");

    const bound = db.tables.callSessions[0].adultLobby as {
      roomName: string;
      nearby: { identity: string };
    };
    await db.db.patch(room.callId, { adultLobby: { ...bound, roomName: "st-lobby-test-other" } });
    await expectDenied(db.recipient, binding, "call_lobby_conflict");
    await db.db.patch(room.callId, {
      adultLobby: { ...bound, nearby: { ...bound.nearby, identity: "nearby-other" } },
    });
    await expectDenied(db.caller, binding, "call_lobby_conflict");
    await db.db.patch(room.callId, {
      adultLobby: bound,
      authorityRevision: accepted.authorityRevision + 1,
    });
    await expectDenied(db.recipient, binding, "call_authority_changed");
    await expectDenied(
      db.recipient,
      {
        ...binding,
        expectedAuthorityRevision: accepted.authorityRevision + 1,
      },
      "call_authority_changed",
    );

    await db.db.patch(room.callId, { authorityRevision: accepted.authorityRevision });
    await db.db.patch(GRANT_ID, { version: 3 });
    await expectDenied(db.recipient, binding, "call_authority_changed");
  });

  it.each(["requested", "processing"])(
    "denies a fresh bound version when deletion is %s",
    async (status) => {
      const { accepted } = await claimAndOpen();
      const { db } = fixture;
      const binding = lobbyCommand(await joinableView(db.recipient, accepted.callId));
      await db.db.insert("dataRemovalRequests", {
        requestedByUserId: OWNER_ID,
        profileId: PROFILE_ID,
        status,
        scope: "profile",
        requestedAt: ISSUED_AT,
      });
      await expectDenied(db.recipient, binding, "call_lobby_closed");
    },
  );

  it("denies fresh and opening bindings after cancellation", async () => {
    const { accepted, opening, room } = await claimAndOpen();
    const { db, invoke } = fixture;
    const closed = await invoke(
      calls.cancel,
      db.caller,
      callCommand({ ...accepted, ...room }, 130),
    );
    expect(closed.status).toBe("CANCELLED");
    expect(await read._handler(db.caller, { callId: closed.callId })).toBeNull();
    await expectDenied(db.caller, lobbyCommand(closed), "call_transport_denied");
    await expectDenied(db.caller, opening, "call_transport_denied");
  });

  it("denies current and stale lobby bindings after handoff for both adult sessions", async () => {
    const { accepted, room } = await claimAndOpen();
    const { db, internal, invoke } = fixture;
    await invoke(lobby.recordPresence, internal, presenceEvent(room, "remote"));
    const connected = await invoke(lobby.recordPresence, internal, presenceEvent(room, "nearby"));
    const supervisor = db.asAdult(GUARDIAN_ID, {
      issuer: "https://synthetic.example",
      sid: PHONE_SESSION,
      storytime_reauthenticated_at: ISSUED_AT,
    });
    const verified = await invoke(lobby.verify, supervisor, verificationArgs(connected));
    const binding = lobbyCommand(await joinableView(db.recipient, accepted.callId));
    await expect(invoke(transport.authorize, db.recipient, binding)).resolves.toMatchObject({
      identity: room.nearbyIdentity,
      roomSid: room.roomSid,
      version: verified.version,
    });
    for (const [ctx, id] of [
      [db.caller, 300],
      [db.recipient, 301],
    ] as const) {
      await invoke(recording.accept, ctx, {
        ...binding,
        requestId: request(id),
        noticeVersion: RECORDING_NOTICE_VERSION,
      });
    }
    const handoff = await invoke(
      recording.confirmHandoff,
      supervisor,
      verificationArgs(verified, request(302)),
    );
    expect(handoff.recording).toBe("HANDOFF_CONFIRMED");
    const currentBinding = lobbyCommand(handoff);
    await expectDenied(db.recipient, currentBinding, "child_mode_locked");
    await expectDenied(db.recipient, binding, "child_mode_locked");

    const remoteView = await read._handler(db.caller, { callId: accepted.callId });
    expect(remoteView).toMatchObject({
      status: "HANDOFF_CONFIRMED",
      role: "remote",
      version: handoff.version,
      authorityRevision: handoff.authorityRevision,
      canJoin: false,
    });
    await expectDenied(db.caller, currentBinding, "call_lobby_closed");
    await expectDenied(db.caller, binding, "call_authority_changed");
  });
});
