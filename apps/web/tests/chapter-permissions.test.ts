import { readdirSync, readFileSync } from "node:fs";
import type { TrackSource } from "livekit-server-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChapterPermissionProviderError,
  createLiveKitChapterPermissionsProvider,
  readLiveKitChapterPermissionsConfig,
  type ChapterParticipantPermission,
  type ChapterPermissionParticipantSnapshot,
  type ChapterPermissionRoomSnapshot,
  type ChapterPermissionsRequest,
  type ChapterPermissionsRooms,
} from "../app/api/internal/chapter-permissions/provider";
import {
  chapterRoomProviderDeadlineMs,
  type VerifiedChapterRoomBinding,
} from "../app/api/livekit/chapter/provider";

/**
 * Deterministic synthetic provider doubles. The real SDK module is mocked so accidental live
 * construction fails loudly; every adapter instance receives injected room dependencies, and no
 * test performs a network call, sleeps, or reads real family data.
 */
vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: vi.fn(() => {
    throw new Error("live_sdk_construction_forbidden");
  }),
  TrackSource: {
    UNKNOWN: 0,
    CAMERA: 1,
    MICROPHONE: 2,
    SCREEN_SHARE: 3,
    SCREEN_SHARE_AUDIO: 4,
  },
}));

const ENVIRONMENT = "test" as const;
const CALL_ID = "callSessions-synthetic_permissions";
const CHAPTER_ID = "chapters-synthetic_permissions";
const AUTHORITY_REVISION = 3;
const ROOM_TOKEN = "4a".repeat(20);
const ROOM_NAME = `st-chapter-test-${ROOM_TOKEN}`;
const ROOM_SID = "RM_synthetic_permissions_1";
const REMOTE_IDENTITY = `chapter-remote-${"b".repeat(40)}`;
const CHILD_IDENTITY = `chapter-child-${"c".repeat(40)}`;
const SUPERVISOR_IDENTITY = "nearby-synthetic-adult-phone";
const REMOTE_SID = "PA_synthetic_remote_1";
const CHILD_SID = "PA_synthetic_child_1";
const REPLACEMENT_SID = "PA_synthetic_replacement_1";
const LOBBY_ROOM_NAME = `st-lobby-test-${"e".repeat(40)}`;
const PRIVATE_MARKER = "synthetic-provider-detail-do-not-leak";
const TEST_DEADLINE_MS = 25;

const CAMERA = 1 as TrackSource;
const MICROPHONE = 2 as TrackSource;
const SCREEN_SHARE = 3 as TrackSource;

const permissionKeys = [
  "canSubscribe",
  "canPublish",
  "canPublishData",
  "canPublishSources",
  "hidden",
  "recorder",
  "canUpdateMetadata",
  "agent",
  "canSubscribeMetrics",
  "canManageAgentSession",
] as const;

type SyntheticParticipant = {
  identity: string;
  sid: string;
  permission: ChapterParticipantPermission;
};

type SyntheticRoom = {
  name: string;
  sid: string;
  maxParticipants: number;
  activeRecording: boolean;
  participants: SyntheticParticipant[];
  numParticipantsOverride?: number;
};

type UpdateOutcome =
  | "resolve"
  | "reject"
  | "reject-after-apply"
  | "hang"
  | "hang-after-apply"
  | "resolve-without-apply";

type UpdateCall = {
  roomName: string;
  identity: string;
  permission: ChapterParticipantPermission;
};

type UpdateHook = (context: { roomName: string; identity: string }) => void;

type SyntheticState = {
  updateOutcomes: UpdateOutcome[];
  participantListCalls: number;
  failParticipantListAt: Set<number>;
  hangParticipantListAt: Set<number>;
  onUpdate: UpdateHook | null;
};

function providerConfig() {
  return {
    serverUrl: "wss://synthetic.livekit.cloud",
    apiKey: "lk_synthetic_key",
    apiSecret: "lk_synthetic_secret_material_32_chars",
    environment: ENVIRONMENT,
  };
}

function permission(
  overrides: Partial<ChapterParticipantPermission> = {},
): ChapterParticipantPermission {
  const baseline: ChapterParticipantPermission = {
    canSubscribe: false,
    canPublish: false,
    canPublishData: false,
    canPublishSources: [],
    hidden: false,
    recorder: false,
    canUpdateMetadata: false,
    agent: false,
    canSubscribeMetrics: false,
    canManageAgentSession: false,
  };
  return {
    ...baseline,
    ...overrides,
    canPublishSources: [...(overrides.canPublishSources ?? baseline.canPublishSources)],
  };
}

function activatedPermission(
  overrides: Partial<ChapterParticipantPermission> = {},
): ChapterParticipantPermission {
  return permission({
    canPublish: true,
    canPublishSources: [CAMERA, MICROPHONE],
    canSubscribe: true,
    ...overrides,
  });
}

function clonePermission(value: ChapterParticipantPermission): ChapterParticipantPermission {
  return { ...value, canPublishSources: [...value.canPublishSources] };
}

function remoteParticipant(
  overrides: { sid?: string; permission?: ChapterParticipantPermission } = {},
): SyntheticParticipant {
  return {
    identity: REMOTE_IDENTITY,
    sid: overrides.sid ?? REMOTE_SID,
    permission: overrides.permission ?? permission(),
  };
}

function childParticipant(
  overrides: { sid?: string; permission?: ChapterParticipantPermission } = {},
): SyntheticParticipant {
  return {
    identity: CHILD_IDENTITY,
    sid: overrides.sid ?? CHILD_SID,
    permission: overrides.permission ?? permission(),
  };
}

function roomSnapshot(room: SyntheticRoom): ChapterPermissionRoomSnapshot {
  return {
    name: room.name,
    sid: room.sid,
    maxParticipants: room.maxParticipants,
    numParticipants: room.numParticipantsOverride ?? room.participants.length,
    activeRecording: room.activeRecording,
  };
}

function createSyntheticSdk() {
  const stored = new Map<string, SyntheticRoom>();
  const updateCalls: UpdateCall[] = [];
  const roomListCalls: string[][] = [];
  const participantListCalls: string[] = [];
  const state: SyntheticState = {
    updateOutcomes: [],
    participantListCalls: 0,
    failParticipantListAt: new Set<number>(),
    hangParticipantListAt: new Set<number>(),
    onUpdate: null,
  };

  const listRooms = vi.fn(async (names: string[]): Promise<ChapterPermissionRoomSnapshot[]> => {
    roomListCalls.push([...names]);
    return [...stored.values()]
      .filter((room) => names.includes(room.name))
      .map((room) => roomSnapshot(room));
  });

  const listParticipants = vi.fn(
    async (name: string): Promise<ChapterPermissionParticipantSnapshot[]> => {
      state.participantListCalls += 1;
      participantListCalls.push(name);
      if (state.hangParticipantListAt.has(state.participantListCalls)) {
        return new Promise<never>(() => undefined);
      }
      if (state.failParticipantListAt.has(state.participantListCalls)) {
        throw new Error(PRIVATE_MARKER);
      }
      const room = stored.get(name);
      return (room?.participants ?? []).map((participant) => ({
        identity: participant.identity,
        sid: participant.sid,
        permission: clonePermission(participant.permission),
      }));
    },
  );

  const updateParticipant = vi.fn(
    async (
      name: string,
      identity: string,
      options: { permission: ChapterParticipantPermission },
    ): Promise<unknown> => {
      updateCalls.push({
        roomName: name,
        identity,
        permission: clonePermission(options.permission),
      });
      const outcome = state.updateOutcomes.shift() ?? "resolve";
      const room = stored.get(name);
      const participant = room?.participants.find((entry) => entry.identity === identity);
      if (outcome === "reject") throw new Error(PRIVATE_MARKER);
      if (outcome === "hang") return new Promise<never>(() => undefined);
      if (outcome !== "resolve-without-apply" && participant) {
        participant.permission = clonePermission(options.permission);
      }
      state.onUpdate?.({ roomName: name, identity });
      if (outcome === "reject-after-apply") throw new Error(PRIVATE_MARKER);
      if (outcome === "hang-after-apply") return new Promise<never>(() => undefined);
      return participant;
    },
  );

  const rooms: ChapterPermissionsRooms = { listRooms, listParticipants, updateParticipant };

  return {
    rooms,
    listRooms,
    listParticipants,
    updateParticipant,
    stored,
    state,
    updateCalls,
    roomListCalls,
    participantListCalls,
  };
}

type SyntheticSdk = ReturnType<typeof createSyntheticSdk>;

function setup(options: { deadlineMs?: number } = {}) {
  const sdk = createSyntheticSdk();
  const provider = createLiveKitChapterPermissionsProvider(providerConfig(), {
    rooms: sdk.rooms,
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  });
  return { provider, ...sdk };
}

function verifiedBinding(
  overrides: Partial<VerifiedChapterRoomBinding> = {},
): VerifiedChapterRoomBinding {
  return {
    environment: ENVIRONMENT,
    callId: CALL_ID,
    chapterId: CHAPTER_ID,
    authorityRevision: AUTHORITY_REVISION,
    chapterRoomName: ROOM_NAME,
    remoteParticipantId: REMOTE_IDENTITY,
    childParticipantId: CHILD_IDENTITY,
    supervisorParticipantId: SUPERVISOR_IDENTITY,
    roomSid: ROOM_SID,
    ...overrides,
  };
}

function request(overrides: Partial<ChapterPermissionsRequest> = {}): ChapterPermissionsRequest {
  return {
    binding: verifiedBinding(),
    remoteParticipantSid: REMOTE_SID,
    childParticipantSid: CHILD_SID,
    ...overrides,
  };
}

function requestWithBinding(
  overrides: Partial<VerifiedChapterRoomBinding>,
): ChapterPermissionsRequest {
  return request({ binding: verifiedBinding(overrides) });
}

function seedRoom(sdk: SyntheticSdk, overrides: Partial<SyntheticRoom> = {}): SyntheticRoom {
  const room: SyntheticRoom = {
    name: ROOM_NAME,
    sid: ROOM_SID,
    maxParticipants: 2,
    activeRecording: false,
    participants: [],
    ...overrides,
  };
  sdk.stored.set(room.name, room);
  return room;
}

function seedChapter(
  sdk: SyntheticSdk,
  participants: SyntheticParticipant[] = [remoteParticipant(), childParticipant()],
): SyntheticRoom {
  return seedRoom(sdk, { participants });
}

function storedParticipant(sdk: SyntheticSdk, identity: string): SyntheticParticipant {
  const participant = sdk.stored
    .get(ROOM_NAME)
    ?.participants.find((entry) => entry.identity === identity);
  if (!participant) throw new Error(`missing synthetic participant ${identity}`);
  return participant;
}

async function expectFailure(
  code: "invalid" | "conflict" | "unavailable" | "rollback_unconfirmed" | "revocation_unconfirmed",
  run: Promise<unknown>,
): Promise<ChapterPermissionProviderError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(ChapterPermissionProviderError);
    const failure = error as ChapterPermissionProviderError;
    expect(failure.code).toBe(code);
    expect(failure.name).toBe("ChapterPermissionProviderError");
    expect(failure.message).toBe("chapter_permissions_provider_failure");
    for (const secret of [
      PRIVATE_MARKER,
      ROOM_NAME,
      ROOM_SID,
      REMOTE_IDENTITY,
      CHILD_IDENTITY,
      REMOTE_SID,
      CHILD_SID,
      REPLACEMENT_SID,
    ]) {
      expect(failure.message).not.toContain(secret);
      expect(failure.stack ?? "").not.toContain(secret);
    }
    return failure;
  }
  throw new Error(`expected ${code} chapter permissions failure`);
}

async function settleDeadline(run: Promise<unknown>): Promise<void> {
  // Attach a handler before advancing the fake clock so a deliberately late rejection is never an
  // unhandled rejection; the caller still awaits the original promise.
  void run.catch(() => undefined);
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(TEST_DEADLINE_MS);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("canonical chapter permissions configuration", () => {
  it("reads LiveKit chapter configuration only in development or test", () => {
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
    vi.stubEnv("LIVEKIT_API_KEY", "lk_synthetic_key");
    vi.stubEnv("LIVEKIT_API_SECRET", "lk_synthetic_secret_material_32_chars");
    for (const environment of ["development", "test"] as const) {
      vi.stubEnv("APP_ENV", environment);
      expect(readLiveKitChapterPermissionsConfig(process.env)).toEqual({
        serverUrl: "wss://synthetic.livekit.cloud",
        apiKey: "lk_synthetic_key",
        apiSecret: "lk_synthetic_secret_material_32_chars",
        environment,
      });
    }
    for (const environment of ["production", "preview", ""]) {
      vi.stubEnv("APP_ENV", environment);
      expect(readLiveKitChapterPermissionsConfig(process.env)).toBeNull();
    }
  });

  it("refuses a provider outside development or test and an unbounded deadline", () => {
    const sdk = setup();
    for (const environment of ["production", "preview"] as const) {
      expect(() =>
        createLiveKitChapterPermissionsProvider(
          { ...providerConfig(), environment: environment as "test" },
          { rooms: sdk.rooms },
        ),
      ).toThrow(ChapterPermissionProviderError);
    }
    expect(() =>
      createLiveKitChapterPermissionsProvider(
        { ...providerConfig(), serverUrl: "https://synthetic.livekit.cloud" },
        { rooms: sdk.rooms },
      ),
    ).toThrow(ChapterPermissionProviderError);
    expect(() =>
      createLiveKitChapterPermissionsProvider(providerConfig(), {
        rooms: sdk.rooms,
        deadlineMs: chapterRoomProviderDeadlineMs + 1,
      }),
    ).toThrow(ChapterPermissionProviderError);
    expect(sdk.listRooms).not.toHaveBeenCalled();
  });

  const invalidRequests: Array<[string, ChapterPermissionsRequest]> = [
    ["a missing binding", { ...request(), binding: null as unknown as VerifiedChapterRoomBinding }],
    ["a missing room SID", requestWithBinding({ roomSid: undefined as unknown as string })],
    ["a lobby room", requestWithBinding({ chapterRoomName: LOBBY_ROOM_NAME })],
    [
      "a room from another environment",
      requestWithBinding({ environment: "development", chapterRoomName: ROOM_NAME }),
    ],
    ["a non-canonical room", requestWithBinding({ chapterRoomName: `${ROOM_NAME}.extra` })],
    ["a zero authority revision", requestWithBinding({ authorityRevision: 0 })],
    ["a fractional authority revision", requestWithBinding({ authorityRevision: 1.5 })],
    ["an unsafe call id", requestWithBinding({ callId: "bad call id" })],
    ["a reused participant identity", requestWithBinding({ childParticipantId: REMOTE_IDENTITY })],
    [
      "a supervisor identity collision",
      requestWithBinding({ supervisorParticipantId: REMOTE_IDENTITY }),
    ],
    ["a room SID as the remote participant SID", request({ remoteParticipantSid: ROOM_SID })],
    ["an unsafe remote participant SID", request({ remoteParticipantSid: "not-a-participant" })],
    ["an unsafe child participant SID", request({ childParticipantSid: "PA_" })],
    ["the same participant SID twice", request({ childParticipantSid: REMOTE_SID })],
    ["a non-string participant SID", request({ remoteParticipantSid: 123 as unknown as string })],
  ];

  it.each(invalidRequests)(
    "rejects %s before any provider call",
    async (_label, invalidRequest) => {
      const sdk = setup();
      await expectFailure("invalid", sdk.provider.activate(invalidRequest));
      await expectFailure("invalid", sdk.provider.revoke(invalidRequest));
      expect(sdk.listRooms).not.toHaveBeenCalled();
      expect(sdk.listParticipants).not.toHaveBeenCalled();
      expect(sdk.updateParticipant).not.toHaveBeenCalled();
    },
  );
});

describe("chapter permission activation", () => {
  it("enables only camera, microphone and subscription for both exact current SIDs", async () => {
    const sdk = setup();
    seedChapter(sdk);

    const result = await sdk.provider.activate(request());

    expect(result).toEqual({
      operation: "activate",
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      participants: [
        {
          role: "remote",
          identity: REMOTE_IDENTITY,
          sid: REMOTE_SID,
          permission: activatedPermission(),
          changed: true,
        },
        {
          role: "child",
          identity: CHILD_IDENTITY,
          sid: CHILD_SID,
          permission: activatedPermission(),
          changed: true,
        },
      ],
    });
    expect(sdk.updateCalls).toEqual([
      { roomName: ROOM_NAME, identity: REMOTE_IDENTITY, permission: activatedPermission() },
      { roomName: ROOM_NAME, identity: CHILD_IDENTITY, permission: activatedPermission() },
    ]);
    for (const call of sdk.updateCalls) {
      expect(Object.keys(call.permission).sort()).toEqual([...permissionKeys].sort());
      expect(call.permission.canPublish).toBe(true);
      expect(call.permission.canSubscribe).toBe(true);
      expect(call.permission.canPublishSources).toEqual([CAMERA, MICROPHONE]);
      for (const forbidden of [
        "canPublishData",
        "hidden",
        "recorder",
        "canUpdateMetadata",
        "agent",
        "canSubscribeMetrics",
        "canManageAgentSession",
      ] as const) {
        expect(call.permission[forbidden]).toBe(false);
      }
    }
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(activatedPermission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(activatedPermission());
    expect(sdk.listRooms).toHaveBeenCalledTimes(2);
    expect(sdk.listParticipants).toHaveBeenCalledTimes(2);
  });

  it("is idempotent when both participants already have the canonical active permission", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      childParticipant({ permission: activatedPermission() }),
    ]);

    const result = await sdk.provider.activate(request());

    expect(result.participants.map((participant) => participant.changed)).toEqual([false, false]);
    expect(result.participants.map((participant) => participant.permission)).toEqual([
      activatedPermission(),
      activatedPermission(),
    ]);
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
    expect(sdk.listParticipants).toHaveBeenCalledTimes(1);
  });

  it("converges a partially activated connection to the canonical active permission", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      childParticipant({ permission: permission() }),
    ]);

    const result = await sdk.provider.activate(request());

    expect(sdk.updateCalls).toHaveLength(1);
    expect(sdk.updateCalls[0]?.identity).toBe(CHILD_IDENTITY);
    expect(sdk.updateCalls[0]?.permission).toEqual(activatedPermission());
    expect(result.participants.map((participant) => participant.changed)).toEqual([false, true]);
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(activatedPermission());
  });

  const rejectedBaselines: Array<[string, Partial<ChapterParticipantPermission>]> = [
    ["data publish", { canPublishData: true }],
    ["hidden visibility", { hidden: true }],
    ["recorder mode", { recorder: true }],
    ["agent mode", { agent: true }],
    ["metadata update", { canUpdateMetadata: true }],
    ["metrics subscription", { canSubscribeMetrics: true }],
    ["agent session management", { canManageAgentSession: true }],
    ["a screen-share source", { canPublish: true, canPublishSources: [SCREEN_SHARE] }],
    ["camera plus screen share", { canPublish: true, canPublishSources: [CAMERA, SCREEN_SHARE] }],
    ["an empty source list that means all sources", { canPublish: true, canPublishSources: [] }],
    ["sources while publish is denied", { canPublish: false, canPublishSources: [CAMERA] }],
    ["duplicate sources", { canPublish: true, canPublishSources: [CAMERA, CAMERA] }],
  ];

  it.each(rejectedBaselines)(
    "refuses a baseline carrying %s before any write",
    async (_label, overrides) => {
      const sdk = setup();
      const abnormal = permission(overrides);
      seedChapter(sdk, [
        remoteParticipant({ permission: abnormal }),
        childParticipant({ permission: permission() }),
      ]);

      await expectFailure("conflict", sdk.provider.activate(request()));
      expect(sdk.updateParticipant).not.toHaveBeenCalled();
      expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(abnormal);
    },
  );

  const rejectedRosters: Array<[string, SyntheticParticipant[]]> = [
    ["a departed supervisor", [remoteParticipant(), supervisorParticipant()]],
    ["an unknown participant", [remoteParticipant(), unknownParticipant()]],
    ["a third occupant", [remoteParticipant(), childParticipant(), unknownParticipant()]],
  ];

  it.each(rejectedRosters)("rejects %s without writing", async (_label, participants) => {
    const sdk = setup();
    seedChapter(sdk, participants);

    await expectFailure("conflict", sdk.provider.activate(request()));
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("rejects a stale or replaced participant SID without touching either connection", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ sid: REPLACEMENT_SID }),
      childParticipant({ permission: activatedPermission() }),
    ]);

    await expectFailure("conflict", sdk.provider.activate(request()));
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(permission());
  });

  it("rejects a missing, duplicate or malformed roster", async () => {
    const missing = setup();
    seedChapter(missing, [remoteParticipant()]);
    await expectFailure("conflict", missing.provider.activate(request()));
    expect(missing.updateParticipant).not.toHaveBeenCalled();

    const duplicateIdentity = setup();
    seedChapter(duplicateIdentity, [
      remoteParticipant(),
      remoteParticipant({ sid: REPLACEMENT_SID }),
    ]);
    await expectFailure("conflict", duplicateIdentity.provider.activate(request()));

    const duplicateSid = setup();
    seedChapter(duplicateSid, [remoteParticipant(), childParticipant({ sid: REMOTE_SID })]);
    await expectFailure("conflict", duplicateSid.provider.activate(request()));

    const malformedIdentity = setup();
    seedChapter(malformedIdentity, [
      remoteParticipant(),
      { ...childParticipant(), identity: "bad identity" },
    ]);
    await expectFailure("unavailable", malformedIdentity.provider.activate(request()));

    const malformedSid = setup();
    seedChapter(malformedSid, [remoteParticipant(), { ...childParticipant(), sid: "PA_" }]);
    await expectFailure("unavailable", malformedSid.provider.activate(request()));
    expect(malformedSid.updateParticipant).not.toHaveBeenCalled();
  });

  it("requires the exact bound room SID and rejects absence or name reuse", async () => {
    const absent = setup();
    await expectFailure("conflict", absent.provider.activate(request()));
    expect(absent.listParticipants).not.toHaveBeenCalled();

    const replaced = setup();
    seedRoom(replaced, { sid: "RM_replacement_room" });
    await expectFailure("conflict", replaced.provider.activate(request()));
    expect(replaced.listParticipants).not.toHaveBeenCalled();
    expect(replaced.updateParticipant).not.toHaveBeenCalled();
  });

  it("rejects an over-capacity room or inconsistent provider participant count", async () => {
    const capped = setup();
    seedChapter(capped);
    capped.stored.get(ROOM_NAME)!.maxParticipants = 3;
    await expectFailure("conflict", capped.provider.activate(request()));
    expect(capped.updateParticipant).not.toHaveBeenCalled();

    const inconsistent = setup();
    seedChapter(inconsistent);
    inconsistent.stored.get(ROOM_NAME)!.numParticipantsOverride = 1;
    await expectFailure("conflict", inconsistent.provider.activate(request()));
    expect(inconsistent.updateParticipant).not.toHaveBeenCalled();
  });

  it("rejects duplicate rooms under the canonical name", async () => {
    const sdk = setup();
    const room = seedRoom(sdk, { participants: [remoteParticipant(), childParticipant()] });
    sdk.listRooms.mockResolvedValueOnce([roomSnapshot(room), roomSnapshot(room)]);

    await expectFailure("conflict", sdk.provider.activate(request()));
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("rejects malformed permission evidence instead of assuming a grant", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.listParticipants.mockResolvedValueOnce([
      { identity: REMOTE_IDENTITY, sid: REMOTE_SID, permission: { canPublish: "yes" } as never },
      { identity: CHILD_IDENTITY, sid: CHILD_SID, permission: permission() },
    ]);

    await expectFailure("unavailable", sdk.provider.activate(request()));
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("treats omitted provider permission evidence as the denied join baseline", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.listParticipants.mockResolvedValueOnce([
      { identity: REMOTE_IDENTITY, sid: REMOTE_SID },
      { identity: CHILD_IDENTITY, sid: CHILD_SID },
    ]);

    const result = await sdk.provider.activate(request());

    expect(result.participants.map((participant) => participant.permission)).toEqual([
      activatedPermission(),
      activatedPermission(),
    ]);
    expect(sdk.updateCalls).toHaveLength(2);
  });

  it("does not confuse a post-handoff recording room with the pre-handoff prepare gate", async () => {
    const sdk = setup();
    seedRoom(sdk, {
      activeRecording: true,
      participants: [remoteParticipant(), childParticipant()],
    });

    const result = await sdk.provider.activate(request());

    expect(result.participants.map((participant) => participant.changed)).toEqual([true, true]);
    expect(sdk.updateCalls).toHaveLength(2);
  });

  it("verifies the provider effect and compensates a write that did not apply", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.state.updateOutcomes = ["resolve-without-apply"];

    await expectFailure("conflict", sdk.provider.activate(request()));

    expect(sdk.updateCalls).toHaveLength(4);
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(permission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(permission());
  });

  it("compensates both participants when the second enable write fails", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.state.updateOutcomes = ["resolve", "reject"];

    await expectFailure("unavailable", sdk.provider.activate(request()));

    expect(sdk.updateCalls.map((call) => call.identity)).toEqual([
      REMOTE_IDENTITY,
      CHILD_IDENTITY,
      REMOTE_IDENTITY,
      CHILD_IDENTITY,
    ]);
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(permission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(permission());
  });

  it("reports an unconfirmed rollback when a live grant cannot be cleared", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.state.updateOutcomes = ["resolve", "reject", "reject", "resolve"];

    await expectFailure("rollback_unconfirmed", sdk.provider.activate(request()));

    expect(sdk.updateCalls).toHaveLength(4);
    // The dangerous state is preserved truthfully: the remote connection is still live.
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(activatedPermission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(permission());
  });

  it("reports an unconfirmed rollback when the compensating read fails", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.state.updateOutcomes = ["resolve", "reject"];
    sdk.state.failParticipantListAt.add(3);

    await expectFailure("rollback_unconfirmed", sdk.provider.activate(request()));
    expect(sdk.updateCalls).toHaveLength(4);
  });

  it("treats a timed-out write that applied late as success", async () => {
    vi.useFakeTimers();
    const sdk = setup({ deadlineMs: TEST_DEADLINE_MS });
    seedChapter(sdk);
    sdk.state.updateOutcomes = ["resolve", "hang-after-apply"];

    const pending = sdk.provider.activate(request());
    await settleDeadline(pending);
    const result = await pending;

    expect(result.participants.map((participant) => participant.changed)).toEqual([true, true]);
    expect(sdk.updateCalls).toHaveLength(2);
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(activatedPermission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(activatedPermission());
  });

  it("compensates and normalizes a timed-out write that did not apply", async () => {
    vi.useFakeTimers();
    const sdk = setup({ deadlineMs: TEST_DEADLINE_MS });
    seedChapter(sdk);
    sdk.state.updateOutcomes = ["hang"];

    const pending = sdk.provider.activate(request());
    await settleDeadline(pending);
    await expectFailure("unavailable", pending);

    expect(sdk.updateCalls).toHaveLength(3);
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(permission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(permission());
  });

  it("detects a replacement connection during activation and compensates", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.state.onUpdate = ({ identity }) => {
      if (identity !== REMOTE_IDENTITY) return;
      storedParticipant(sdk, CHILD_IDENTITY).sid = REPLACEMENT_SID;
    };

    await expectFailure("conflict", sdk.provider.activate(request()));

    expect(sdk.updateCalls).toHaveLength(4);
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(permission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(permission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).sid).toBe(REPLACEMENT_SID);
  });
});

describe("chapter permission revocation", () => {
  it("revokes camera, microphone and subscription for both exact SIDs", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      childParticipant({ permission: activatedPermission() }),
    ]);

    const result = await sdk.provider.revoke(request());

    expect(result).toEqual({
      operation: "revoke",
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      roomState: "active",
      participants: [
        {
          role: "remote",
          identity: REMOTE_IDENTITY,
          sid: REMOTE_SID,
          present: true,
          sidMatched: true,
          changed: true,
          permission: permission(),
        },
        {
          role: "child",
          identity: CHILD_IDENTITY,
          sid: CHILD_SID,
          present: true,
          sidMatched: true,
          changed: true,
          permission: permission(),
        },
      ],
    });
    expect(sdk.updateCalls.map((call) => call.permission)).toEqual([permission(), permission()]);
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(permission());
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(permission());
    expect(sdk.listRooms).toHaveBeenCalledTimes(2);
    expect(sdk.listParticipants).toHaveBeenCalledTimes(2);
  });

  it("revokes the remaining participant after the other departed", async () => {
    const sdk = setup();
    seedChapter(sdk, [remoteParticipant({ permission: activatedPermission() })]);

    const result = await sdk.provider.revoke(request());

    expect(sdk.updateCalls).toHaveLength(1);
    expect(sdk.updateCalls[0]?.identity).toBe(REMOTE_IDENTITY);
    expect(result.participants).toEqual([
      {
        role: "remote",
        identity: REMOTE_IDENTITY,
        sid: REMOTE_SID,
        present: true,
        sidMatched: true,
        changed: true,
        permission: permission(),
      },
      {
        role: "child",
        identity: CHILD_IDENTITY,
        sid: null,
        present: false,
        sidMatched: false,
        changed: false,
        permission: null,
      },
    ]);
  });

  it("is idempotent when both participants are already denied", async () => {
    const sdk = setup();
    seedChapter(sdk);

    const result = await sdk.provider.revoke(request());

    expect(result.participants.map((participant) => participant.present)).toEqual([true, true]);
    expect(result.participants.map((participant) => participant.changed)).toEqual([false, false]);
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
    expect(sdk.listParticipants).toHaveBeenCalledTimes(1);
  });

  it("treats a provider-confirmed absent room as an idempotent revocation", async () => {
    const sdk = setup();

    const result = await sdk.provider.revoke(request());

    expect(result).toEqual({
      operation: "revoke",
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      roomState: "absent",
      participants: [
        {
          role: "remote",
          identity: REMOTE_IDENTITY,
          sid: null,
          present: false,
          sidMatched: false,
          changed: false,
          permission: null,
        },
        {
          role: "child",
          identity: CHILD_IDENTITY,
          sid: null,
          present: false,
          sidMatched: false,
          changed: false,
          permission: null,
        },
      ],
    });
    expect(sdk.listParticipants).not.toHaveBeenCalled();
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("rejects a replaced room SID instead of touching the new room", async () => {
    const sdk = setup();
    seedRoom(sdk, { sid: "RM_replacement_room" });

    await expectFailure("conflict", sdk.provider.revoke(request()));
    expect(sdk.listParticipants).not.toHaveBeenCalled();
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("revokes a replacement connection under the same chapter identity", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ sid: REPLACEMENT_SID, permission: activatedPermission() }),
      childParticipant({ permission: permission() }),
    ]);

    const result = await sdk.provider.revoke(request());

    expect(sdk.updateCalls).toHaveLength(1);
    expect(sdk.updateCalls[0]?.identity).toBe(REMOTE_IDENTITY);
    expect(result.participants[0]).toMatchObject({
      sid: REPLACEMENT_SID,
      sidMatched: false,
      present: true,
      changed: true,
      permission: permission(),
    });
    expect(result.participants[1]).toMatchObject({
      present: true,
      sidMatched: true,
      changed: false,
    });
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(permission());
  });

  it("never touches the supervisor or an unknown occupant", async () => {
    const sdk = setup();
    const supervisorPermission = permission({ canPublishData: true });
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      { ...supervisorParticipant(), permission: supervisorPermission },
    ]);

    const result = await sdk.provider.revoke(request());

    expect(sdk.updateCalls).toHaveLength(1);
    expect(sdk.updateCalls[0]?.identity).toBe(REMOTE_IDENTITY);
    expect(storedParticipant(sdk, SUPERVISOR_IDENTITY).permission).toEqual(supervisorPermission);
    expect(result.participants[1]).toMatchObject({ present: false, changed: false });

    const unknownSdk = setup();
    const unknownPermission = permission({ canPublishData: true });
    seedChapter(unknownSdk, [
      remoteParticipant({ permission: activatedPermission() }),
      { ...unknownParticipant(), permission: unknownPermission },
    ]);

    const unknownResult = await unknownSdk.provider.revoke(request());

    expect(unknownSdk.updateCalls).toHaveLength(1);
    expect(unknownSdk.updateCalls[0]?.identity).toBe(REMOTE_IDENTITY);
    expect(storedParticipant(unknownSdk, "chapter-child-unexpected").permission).toEqual(
      unknownPermission,
    );
    expect(unknownResult.participants[1]).toMatchObject({ present: false, changed: false });
  });

  it("preserves unmanaged grants while clearing only chapter media", async () => {
    const sdk = setup();
    const preserved = permission({ canUpdateMetadata: true });
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission({ canUpdateMetadata: true }) }),
      childParticipant({ permission: permission() }),
    ]);

    const result = await sdk.provider.revoke(request());

    expect(sdk.updateCalls[0]?.permission).toEqual(preserved);
    expect(sdk.updateCalls[0]?.permission.canPublish).toBe(false);
    expect(sdk.updateCalls[0]?.permission.canSubscribe).toBe(false);
    expect(sdk.updateCalls[0]?.permission.canPublishSources).toEqual([]);
    expect(sdk.updateCalls[0]?.permission.canPublishData).toBe(false);
    expect(result.participants[0]?.permission).toEqual(preserved);
  });

  it("attempts every present target even when one revocation write fails", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      childParticipant({ permission: activatedPermission() }),
    ]);
    sdk.state.updateOutcomes = ["reject", "resolve"];

    await expectFailure("revocation_unconfirmed", sdk.provider.revoke(request()));

    expect(sdk.updateCalls.map((call) => call.identity)).toEqual([REMOTE_IDENTITY, CHILD_IDENTITY]);
    expect(storedParticipant(sdk, CHILD_IDENTITY).permission).toEqual(permission());
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(activatedPermission());
  });

  it("treats a timed-out revocation that applied late as success", async () => {
    vi.useFakeTimers();
    const sdk = setup({ deadlineMs: TEST_DEADLINE_MS });
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      childParticipant({ permission: activatedPermission() }),
    ]);
    sdk.state.updateOutcomes = ["resolve", "hang-after-apply"];

    const pending = sdk.provider.revoke(request());
    await settleDeadline(pending);
    const result = await pending;

    expect(result.roomState).toBe("active");
    expect(result.participants.map((participant) => participant.permission)).toEqual([
      permission(),
      permission(),
    ]);
    expect(sdk.updateCalls).toHaveLength(2);
  });

  it("reports an unconfirmed revocation when the post-write read fails", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      childParticipant({ permission: activatedPermission() }),
    ]);
    sdk.state.failParticipantListAt.add(2);

    await expectFailure("revocation_unconfirmed", sdk.provider.revoke(request()));
    expect(sdk.updateCalls).toHaveLength(2);
  });

  it("reports an unconfirmed revocation when a participant remains active", async () => {
    const sdk = setup();
    seedChapter(sdk, [
      remoteParticipant({ permission: activatedPermission() }),
      childParticipant({ permission: activatedPermission() }),
    ]);
    sdk.state.updateOutcomes = ["resolve-without-apply"];

    await expectFailure("revocation_unconfirmed", sdk.provider.revoke(request()));

    expect(sdk.updateCalls).toHaveLength(2);
    expect(storedParticipant(sdk, REMOTE_IDENTITY).permission).toEqual(activatedPermission());
  });
});

describe("server-only bounded chapter permissions surface", () => {
  it("exposes only activation and revocation", () => {
    const { provider } = setup();
    expect(Object.keys(provider).sort()).toEqual(["activate", "revoke"]);
  });

  it("constructs no live SDK client when synthetic dependencies are injected", () => {
    expect(() => setup()).not.toThrow();
  });

  it("ships no route, token, publication or room-mutation path", () => {
    const directory = new URL("../app/api/internal/chapter-permissions/", import.meta.url);
    expect(readdirSync(directory)).toEqual(["provider.ts"]);

    const source = readFileSync(new URL("provider.ts", directory), "utf8");
    for (const forbidden of [
      "AccessToken",
      "addGrant",
      "export async function POST",
      "export function POST",
      "createRoom",
      "deleteRoom",
      "removeParticipant",
      "sendData",
      "startRoomCompositeEgress",
      "startTrackEgress",
      "startParticipantEgress",
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });

  it("never reads or writes the adult lobby room", async () => {
    const sdk = setup();
    const lobbyParticipant: SyntheticParticipant = {
      identity: "lobby-synthetic-adult",
      sid: "PA_lobby_1",
      permission: permission(),
    };
    seedRoom(sdk, {
      name: LOBBY_ROOM_NAME,
      sid: "RM_synthetic_lobby_1",
      participants: [lobbyParticipant],
    });
    seedChapter(sdk);

    await sdk.provider.activate(request());
    await sdk.provider.revoke(request());

    expect(sdk.roomListCalls.every((names) => names.length === 1 && names[0] === ROOM_NAME)).toBe(
      true,
    );
    expect(sdk.participantListCalls.every((name) => name === ROOM_NAME)).toBe(true);
    expect(sdk.updateCalls.every((call) => call.roomName === ROOM_NAME)).toBe(true);
    expect(sdk.stored.get(LOBBY_ROOM_NAME)?.participants[0]?.permission).toEqual(permission());
  });

  it("normalizes raw provider listing failures without leaking detail", async () => {
    const sdk = setup();
    seedChapter(sdk);
    sdk.listRooms.mockRejectedValueOnce(new Error(PRIVATE_MARKER));

    await expectFailure("unavailable", sdk.provider.activate(request()));
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });

  it("bounds a hanging room listing", async () => {
    vi.useFakeTimers();
    const sdk = setup({ deadlineMs: TEST_DEADLINE_MS });
    sdk.listRooms.mockImplementationOnce(() => new Promise<never>(() => undefined));

    const pending = sdk.provider.activate(request());
    await settleDeadline(pending);

    await expectFailure("unavailable", pending);
    expect(sdk.listParticipants).not.toHaveBeenCalled();
  });

  it("bounds a hanging participant listing", async () => {
    vi.useFakeTimers();
    const sdk = setup({ deadlineMs: TEST_DEADLINE_MS });
    seedChapter(sdk);
    sdk.state.hangParticipantListAt.add(1);

    const pending = sdk.provider.activate(request());
    await settleDeadline(pending);

    await expectFailure("unavailable", pending);
    expect(sdk.updateParticipant).not.toHaveBeenCalled();
  });
});

function supervisorParticipant(): SyntheticParticipant {
  return {
    identity: SUPERVISOR_IDENTITY,
    sid: "PA_synthetic_supervisor_1",
    permission: permission(),
  };
}

function unknownParticipant(): SyntheticParticipant {
  return {
    identity: "chapter-child-unexpected",
    sid: "PA_synthetic_unknown_1",
    permission: permission(),
  };
}
