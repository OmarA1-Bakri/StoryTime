import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ChapterRoomProviderError,
  chapterRoomDepartureTimeoutSeconds,
  chapterRoomEmptyTimeoutSeconds,
  chapterRoomMaxParticipants,
  chapterRoomProviderDeadlineMs,
  createLiveKitChapterRoomProvider,
  isCanonicalChapterRoomName,
  readLiveKitChapterRoomConfig,
  type ChapterEgress,
  type ChapterRoomBinding,
  type ChapterRooms,
} from "../app/api/livekit/chapter/provider";

/**
 * Synthetic provider doubles only. The real SDK module is mocked so accidental construction fails
 * loudly; every adapter instance under test receives injected room and egress services.
 */
vi.mock("livekit-server-sdk", () => ({
  RoomServiceClient: vi.fn(() => {
    throw new Error("live_sdk_construction_forbidden");
  }),
  EgressClient: vi.fn(() => {
    throw new Error("live_sdk_construction_forbidden");
  }),
}));

const PROVIDER_ENVIRONMENT = "test" as const;
const CALL_ID = "callSessions-synthetic_chapter";
const CHAPTER_ID = "chapters-synthetic_chapter";
const AUTHORITY_REVISION = 2;
const CHAPTER_ROOM_TOKEN = "4a".repeat(20);
const ROOM_NAME = `st-chapter-test-${CHAPTER_ROOM_TOKEN}`;
const ROOM_SID = "RM_synthetic_chapter_1";
const REMOTE_IDENTITY = `chapter-remote-${"b".repeat(40)}`;
const CHILD_IDENTITY = `chapter-child-${"c".repeat(40)}`;
const SUPERVISOR_IDENTITY = "nearby-synthetic-adult-phone";
const PRIVATE_MARKER = "synthetic-provider-detail-do-not-leak";

type SyntheticRoom = {
  name: string;
  sid: string;
  maxParticipants: number;
  activeRecording: boolean;
  participants: string[];
};

type SyntheticSdk = {
  rooms: ChapterRooms;
  egress: ChapterEgress;
  stored: Map<string, SyntheticRoom>;
  createOptions: Array<Record<string, unknown>>;
  participantChecks: string[];
  egressChecks: string[];
  state: { failCreateAfterInsert: boolean };
};

function providerConfig() {
  return {
    serverUrl: "wss://synthetic.livekit.cloud",
    apiKey: "lk_synthetic_key",
    apiSecret: "lk_synthetic_secret_material_32_chars",
    environment: PROVIDER_ENVIRONMENT,
  };
}

function roomSnapshot(room: SyntheticRoom) {
  return {
    name: room.name,
    sid: room.sid,
    maxParticipants: room.maxParticipants,
    activeRecording: room.activeRecording,
    numParticipants: room.participants.length,
  };
}

function createSyntheticSdk(): SyntheticSdk {
  const stored = new Map<string, SyntheticRoom>();
  const createOptions: Array<Record<string, unknown>> = [];
  const participantChecks: string[] = [];
  const egressChecks: string[] = [];
  const state = { failCreateAfterInsert: false };
  let nextSid = 1;

  return {
    stored,
    createOptions,
    participantChecks,
    egressChecks,
    state,
    rooms: {
      createRoom: vi.fn(async (options) => {
        createOptions.push({ ...options });
        const existing = stored.get(options.name);
        if (existing) return roomSnapshot(existing);
        const room: SyntheticRoom = {
          name: options.name,
          sid: `RM_synthetic_chapter_${nextSid++}`,
          maxParticipants: options.maxParticipants,
          activeRecording: false,
          participants: [],
        };
        stored.set(room.name, room);
        // Simulate a provider that committed the room before the transport failed.
        if (state.failCreateAfterInsert) throw new Error(PRIVATE_MARKER);
        return roomSnapshot(room);
      }),
      listRooms: vi.fn(async (names: string[]) =>
        [...stored.values()]
          .filter((room) => names.includes(room.name))
          .map((room) => roomSnapshot(room)),
      ),
      deleteRoom: vi.fn(async (name: string) => {
        stored.delete(name);
      }),
      listParticipants: vi.fn(async (name: string) => {
        participantChecks.push(name);
        return (stored.get(name)?.participants ?? []).map((identity) => ({ identity }));
      }),
    },
    egress: {
      listActive: vi.fn(async (name: string) => {
        egressChecks.push(name);
        return [];
      }),
    },
  };
}

function setup(options: { deadlineMs?: number } = {}) {
  const sdk = createSyntheticSdk();
  const provider = createLiveKitChapterRoomProvider(providerConfig(), {
    rooms: sdk.rooms,
    egress: sdk.egress,
    ...(options.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
  });
  return { provider, ...sdk };
}

function binding(overrides: Partial<ChapterRoomBinding> = {}): ChapterRoomBinding {
  return {
    environment: PROVIDER_ENVIRONMENT,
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

function verifiedBinding(
  overrides: Partial<ChapterRoomBinding> = {},
): ChapterRoomBinding & { roomSid: string } {
  return binding(overrides) as ChapterRoomBinding & { roomSid: string };
}

function seedRoom(sdk: SyntheticSdk, overrides: Partial<SyntheticRoom> = {}): SyntheticRoom {
  const room: SyntheticRoom = {
    name: ROOM_NAME,
    sid: ROOM_SID,
    maxParticipants: chapterRoomMaxParticipants,
    activeRecording: false,
    participants: [],
    ...overrides,
  };
  sdk.stored.set(room.name, room);
  return room;
}

async function expectFailure(
  code: "invalid" | "conflict" | "unavailable",
  run: Promise<unknown>,
): Promise<ChapterRoomProviderError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(ChapterRoomProviderError);
    const failure = error as ChapterRoomProviderError;
    expect(failure.code).toBe(code);
    expect(failure.name).toBe("ChapterRoomProviderError");
    expect(failure.message).toBe("chapter_room_provider_failure");
    expect(failure.message).not.toContain(PRIVATE_MARKER);
    return failure;
  }
  throw new Error(`expected ${code} chapter room provider failure`);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("canonical chapter room identity", () => {
  it("accepts only the server-derived chapter namespace, never a lobby or production room", () => {
    expect(isCanonicalChapterRoomName(ROOM_NAME)).toBe(true);
    expect(isCanonicalChapterRoomName(`st-chapter-development-${CHAPTER_ROOM_TOKEN}`)).toBe(true);
    expect(isCanonicalChapterRoomName(`st-lobby-test-${CHAPTER_ROOM_TOKEN}`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-production-${CHAPTER_ROOM_TOKEN}`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-test-`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-test-${"a".repeat(39)}`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-test-${"a".repeat(41)}`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-test-${"A".repeat(40)}`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-test-${"a".repeat(257)}`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-test-${CHAPTER_ROOM_TOKEN}.extra`)).toBe(false);
    expect(isCanonicalChapterRoomName(`st-chapter-test-${CHAPTER_ROOM_TOKEN}/extra`)).toBe(false);
    expect(isCanonicalChapterRoomName(null)).toBe(false);
  });

  const invalidBindings: Array<[string, Record<string, unknown>]> = [
    ["a lobby room", { chapterRoomName: `st-lobby-test-${CHAPTER_ROOM_TOKEN}` }],
    ["a production room", { chapterRoomName: `st-chapter-production-${CHAPTER_ROOM_TOKEN}` }],
    [
      "a room from another environment",
      {
        environment: "development",
        chapterRoomName: `st-chapter-development-${CHAPTER_ROOM_TOKEN}`,
      },
    ],
    ["a non-opaque room", { chapterRoomName: `st-chapter-test-${CHAPTER_ROOM_TOKEN}.extra` }],
    ["a short room digest", { chapterRoomName: `st-chapter-test-${"a".repeat(39)}` }],
    ["an uppercase room digest", { chapterRoomName: `st-chapter-test-${"A".repeat(40)}` }],
    ["an oversized room", { chapterRoomName: `st-chapter-test-${"a".repeat(257)}` }],
    ["a zero revision", { authorityRevision: 0 }],
    ["a fractional revision", { authorityRevision: 1.5 }],
    ["an unsafe call id", { callId: "bad call id" }],
    ["a missing chapter id", { chapterId: "" }],
    ["an unsafe room SID", { roomSid: "not a room sid" }],
    ["a lobby remote identity", { remoteParticipantId: "remote-synthetic-adult" }],
    ["a short remote digest", { remoteParticipantId: `chapter-remote-${"a".repeat(39)}` }],
    ["a nearby child identity", { childParticipantId: SUPERVISOR_IDENTITY }],
    ["a non-nearby supervisor", { supervisorParticipantId: "supervisor-synthetic" }],
    ["a reused remote identity", { childParticipantId: REMOTE_IDENTITY }],
    ["a reused supervisor identity", { supervisorParticipantId: REMOTE_IDENTITY }],
    ["a non-string call id", { callId: 123 }],
    ["a non-string room SID", { roomSid: 123 }],
    ["a non-string remote identity", { remoteParticipantId: { identity: REMOTE_IDENTITY } }],
    ["a production environment", { environment: "production" }],
  ];

  it.each(invalidBindings)("rejects %s before any provider call", async (_label, overrides) => {
    const { provider, rooms, egress } = setup();
    await expectFailure(
      "invalid",
      provider.prepareRoom({
        ...binding(),
        ...overrides,
      } as ChapterRoomBinding),
    );
    expect(rooms.listRooms).not.toHaveBeenCalled();
    expect(rooms.createRoom).not.toHaveBeenCalled();
    expect(rooms.listParticipants).not.toHaveBeenCalled();
    expect(egress.listActive).not.toHaveBeenCalled();
  });

  it("refuses a provider whose process environment is not development or test", () => {
    const sdk = createSyntheticSdk();
    for (const environment of ["production", "preview"] as const) {
      expect(() =>
        createLiveKitChapterRoomProvider(
          { ...providerConfig(), environment: environment as "test" },
          { rooms: sdk.rooms, egress: sdk.egress },
        ),
      ).toThrow(ChapterRoomProviderError);
    }
    expect(sdk.rooms.listRooms).not.toHaveBeenCalled();
  });

  it("refuses a binding prepared for a different environment", async () => {
    const { provider, rooms } = setup();
    await expectFailure(
      "invalid",
      provider.prepareRoom(
        binding({
          environment: "development",
          chapterRoomName: `st-chapter-development-${CHAPTER_ROOM_TOKEN}`,
        }),
      ),
    );
    expect(rooms.listRooms).not.toHaveBeenCalled();
  });

  it("refuses malformed provider configuration and an unbounded call deadline", () => {
    const sdk = createSyntheticSdk();
    expect(() =>
      createLiveKitChapterRoomProvider(
        { ...providerConfig(), serverUrl: "https://synthetic.livekit.cloud" },
        { rooms: sdk.rooms, egress: sdk.egress },
      ),
    ).toThrow(ChapterRoomProviderError);
    expect(() =>
      createLiveKitChapterRoomProvider(providerConfig(), {
        rooms: sdk.rooms,
        egress: sdk.egress,
        deadlineMs: chapterRoomProviderDeadlineMs + 1,
      }),
    ).toThrow(ChapterRoomProviderError);
    expect(sdk.rooms.listRooms).not.toHaveBeenCalled();
  });

  it("reads LiveKit chapter configuration only in development or test", () => {
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
    vi.stubEnv("LIVEKIT_API_KEY", "lk_synthetic_key");
    vi.stubEnv("LIVEKIT_API_SECRET", "lk_synthetic_secret_material_32_chars");
    for (const environment of ["development", "test"] as const) {
      vi.stubEnv("APP_ENV", environment);
      expect(readLiveKitChapterRoomConfig(process.env)).toEqual({
        serverUrl: "wss://synthetic.livekit.cloud",
        apiKey: "lk_synthetic_key",
        apiSecret: "lk_synthetic_secret_material_32_chars",
        environment,
      });
    }
    for (const environment of ["production", "preview", ""]) {
      vi.stubEnv("APP_ENV", environment);
      expect(readLiveKitChapterRoomConfig(process.env)).toBeNull();
    }
    vi.stubEnv("APP_ENV", "test");
    vi.stubEnv("LIVEKIT_URL", "https://synthetic.livekit.cloud");
    expect(readLiveKitChapterRoomConfig(process.env)).toBeNull();
    vi.stubEnv("LIVEKIT_URL", "ws://synthetic.livekit.cloud");
    expect(readLiveKitChapterRoomConfig(process.env)).toBeNull();
    vi.stubEnv("LIVEKIT_URL", "wss://user:secret@synthetic.livekit.cloud");
    expect(readLiveKitChapterRoomConfig(process.env)).toBeNull();
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud/path");
    expect(readLiveKitChapterRoomConfig(process.env)).toBeNull();
    vi.stubEnv("LIVEKIT_URL", "wss://synthetic.livekit.cloud");
    vi.stubEnv("LIVEKIT_API_SECRET", "");
    expect(readLiveKitChapterRoomConfig(process.env)).toBeNull();
  });
});

describe("chapter room preparation", () => {
  it("creates one capped unrecorded room and returns the confirmed exact provider SID", async () => {
    const { provider, rooms, egress, createOptions, egressChecks, participantChecks } = setup();

    const prepared = await provider.prepareRoom(binding({ roomSid: undefined }));

    expect(prepared).toEqual({
      chapterRoomName: ROOM_NAME,
      roomSid: "RM_synthetic_chapter_1",
      created: true,
      participantIdentities: [],
    });
    expect(createOptions).toEqual([
      {
        name: ROOM_NAME,
        emptyTimeout: chapterRoomEmptyTimeoutSeconds,
        departureTimeout: chapterRoomDepartureTimeoutSeconds,
        maxParticipants: chapterRoomMaxParticipants,
      },
    ]);
    expect(Object.keys(createOptions[0] ?? {})).toEqual([
      "name",
      "emptyTimeout",
      "departureTimeout",
      "maxParticipants",
    ]);
    expect(rooms.listRooms).toHaveBeenNthCalledWith(1, [ROOM_NAME]);
    expect(rooms.listRooms).toHaveBeenNthCalledWith(2, [ROOM_NAME]);
    expect(participantChecks).toEqual([ROOM_NAME]);
    expect(egressChecks).toEqual([ROOM_NAME]);
    expect(egress.listActive).toHaveBeenCalledTimes(1);
    expect(rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("verifies the persisted binding idempotently without creating or replacing a room", async () => {
    const sdk = setup();
    seedRoom(sdk);

    const first = await sdk.provider.verifyRoom(verifiedBinding());
    const second = await sdk.provider.verifyRoom(verifiedBinding());

    expect(first).toEqual({
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      participantIdentities: [],
    });
    expect(second).toEqual(first);
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses to adopt a room by canonical name alone", async () => {
    const sdk = setup();
    seedRoom(sdk);

    await expectFailure("conflict", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects a persisted SID on the create path before provider calls", async () => {
    const { provider, rooms } = setup();

    await expectFailure("invalid", provider.prepareRoom(binding()));

    expect(rooms.listRooms).not.toHaveBeenCalled();
    expect(rooms.createRoom).not.toHaveBeenCalled();
  });

  it("never replaces a bound room that disappeared", async () => {
    const { provider, rooms } = setup();
    await expectFailure("conflict", provider.verifyRoom(verifiedBinding()));
    expect(rooms.createRoom).not.toHaveBeenCalled();
    expect(rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects a bound room whose provider SID changed", async () => {
    const sdk = setup();
    seedRoom(sdk, { sid: "RM_replacement" });

    await expectFailure("conflict", sdk.provider.verifyRoom(verifiedBinding()));
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects duplicate provider rooms with the same canonical name", async () => {
    const sdk = setup();
    const room = seedRoom(sdk);
    vi.mocked(sdk.rooms.listRooms).mockResolvedValueOnce([
      roomSnapshot(room),
      { ...roomSnapshot(room), sid: "RM_duplicate" },
    ]);

    await expectFailure("conflict", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
  });

  it("leaves an ambiguous create unknown even when the provider inserted the room", async () => {
    const sdk = setup();
    sdk.state.failCreateAfterInsert = true;

    await expectFailure("unavailable", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.rooms.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.stored.size).toBe(1);
  });

  it("fails closed when an ambiguous create cannot be confirmed", async () => {
    const sdk = setup();
    vi.mocked(sdk.rooms.createRoom).mockRejectedValueOnce(new Error(PRIVATE_MARKER));

    await expectFailure("unavailable", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.rooms.listRooms).toHaveBeenCalledTimes(1);
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
    expect(sdk.stored.size).toBe(0);
  });

  it("rejects a created room whose confirmed SID differs from the creation response", async () => {
    const sdk = setup();
    vi.mocked(sdk.rooms.listRooms)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          name: ROOM_NAME,
          sid: "RM_confirmed",
          maxParticipants: chapterRoomMaxParticipants,
          activeRecording: false,
          numParticipants: 0,
        },
      ]);

    await expectFailure("conflict", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  const rejectedCreatedRooms: Array<[string, Record<string, unknown>, "conflict" | "unavailable"]> =
    [
      ["a foreign name", { name: "st-chapter-test-other-1" }, "unavailable"],
      ["an unsafe SID", { sid: "not a room sid" }, "unavailable"],
      ["an over-limit room", { maxParticipants: 3 }, "conflict"],
      ["an auto-recording room", { activeRecording: true }, "conflict"],
      ["too many participants", { numParticipants: 3 }, "conflict"],
    ];

  it.each(rejectedCreatedRooms)(
    "rejects a created room with %s",
    async (_label, overrides, code) => {
      const sdk = setup();
      vi.mocked(sdk.rooms.createRoom).mockResolvedValueOnce({
        name: ROOM_NAME,
        sid: ROOM_SID,
        maxParticipants: chapterRoomMaxParticipants,
        activeRecording: false,
        numParticipants: 0,
        ...overrides,
      });
      vi.mocked(sdk.rooms.listRooms)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            name: ROOM_NAME,
            sid: ROOM_SID,
            maxParticipants: chapterRoomMaxParticipants,
            activeRecording: false,
            numParticipants: 0,
            ...overrides,
          },
        ]);

      await expectFailure(code, sdk.provider.prepareRoom(binding({ roomSid: undefined })));
      expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
    },
  );

  it("rejects a departed supervisor identity in the chapter room", async () => {
    const sdk = setup();
    vi.mocked(sdk.rooms.listParticipants).mockResolvedValueOnce([
      { identity: REMOTE_IDENTITY },
      { identity: SUPERVISOR_IDENTITY },
    ]);

    await expectFailure("conflict", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects an unexpected participant during preparation", async () => {
    const sdk = setup();
    vi.mocked(sdk.rooms.listParticipants).mockResolvedValueOnce([
      { identity: REMOTE_IDENTITY },
      { identity: "chapter-child-unexpected" },
    ]);

    await expectFailure("conflict", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.createRoom).toHaveBeenCalledTimes(1);
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("bounds each provider call and normalizes timeouts without leaking detail", async () => {
    vi.useFakeTimers();
    const sdk = setup({ deadlineMs: 20 });
    vi.mocked(sdk.rooms.listRooms).mockImplementation(
      () => new Promise(() => undefined) as Promise<never>,
    );

    const pending = expectFailure(
      "unavailable",
      sdk.provider.prepareRoom(binding({ roomSid: undefined })),
    );
    await vi.advanceTimersByTimeAsync(21);
    await pending;
    vi.useRealTimers();
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
  });

  it("normalizes raw provider listing failures instead of exposing provider text", async () => {
    const sdk = setup();
    vi.mocked(sdk.rooms.listRooms).mockRejectedValueOnce(new Error(PRIVATE_MARKER));

    await expectFailure("unavailable", sdk.provider.prepareRoom(binding({ roomSid: undefined })));
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
  });
});

describe("chapter room verification", () => {
  it("verifies the exact persisted SID before any participant joins", async () => {
    const sdk = setup();
    seedRoom(sdk);

    const verified = await sdk.provider.verifyRoom(verifiedBinding());

    expect(verified).toEqual({
      chapterRoomName: ROOM_NAME,
      roomSid: ROOM_SID,
      participantIdentities: [],
    });
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("accepts only the server-prepared remote and child identities, up to two", async () => {
    const sdk = setup();
    seedRoom(sdk, { participants: [REMOTE_IDENTITY] });
    await expect(sdk.provider.verifyRoom(verifiedBinding())).resolves.toMatchObject({
      participantIdentities: [REMOTE_IDENTITY],
    });
    sdk.stored.get(ROOM_NAME)!.participants = [REMOTE_IDENTITY, CHILD_IDENTITY];
    await expect(sdk.provider.verifyRoom(verifiedBinding())).resolves.toMatchObject({
      participantIdentities: [REMOTE_IDENTITY, CHILD_IDENTITY],
    });
  });

  const rejectedParticipants: Array<[string, string[]]> = [
    ["an unexpected second participant", [REMOTE_IDENTITY, "chapter-child-unexpected"]],
    ["a departed supervisor participant", [REMOTE_IDENTITY, SUPERVISOR_IDENTITY]],
    ["a third participant", [REMOTE_IDENTITY, CHILD_IDENTITY, "third"]],
  ];

  it.each(rejectedParticipants)("rejects %s", async (_label, participants) => {
    const sdk = setup();
    seedRoom(sdk, { participants });

    await expectFailure("conflict", sdk.provider.verifyRoom(verifiedBinding()));
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects duplicate or malformed participant identities", async () => {
    const sdk = setup();
    seedRoom(sdk);
    vi.mocked(sdk.rooms.listParticipants).mockResolvedValueOnce([
      { identity: REMOTE_IDENTITY },
      { identity: REMOTE_IDENTITY },
    ]);
    await expectFailure("conflict", sdk.provider.verifyRoom(verifiedBinding()));

    vi.mocked(sdk.rooms.listParticipants).mockResolvedValueOnce([{ identity: undefined }]);
    await expectFailure("unavailable", sdk.provider.verifyRoom(verifiedBinding()));
  });

  it("requires an existing room and an exact persisted SID without creating anything", async () => {
    const sdk = setup();
    await expectFailure("conflict", sdk.provider.verifyRoom(verifiedBinding()));
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();

    seedRoom(sdk);
    await expectFailure(
      "conflict",
      sdk.provider.verifyRoom(verifiedBinding({ roomSid: "RM_different" })),
    );
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
  });

  it("rejects verification without a persisted SID", async () => {
    const sdk = setup();
    seedRoom(sdk);
    await expectFailure(
      "invalid",
      sdk.provider.verifyRoom(
        binding({ roomSid: undefined }) as ChapterRoomBinding & {
          roomSid: string;
        },
      ),
    );
    expect(sdk.rooms.listRooms).not.toHaveBeenCalled();
  });

  it("rejects an auto-recording room or any active egress", async () => {
    const sdk = setup();
    const room = seedRoom(sdk, { activeRecording: true });
    await expectFailure("conflict", sdk.provider.verifyRoom(verifiedBinding()));

    room.activeRecording = false;
    vi.mocked(sdk.egress.listActive).mockResolvedValueOnce([{ egressId: "EG_synthetic" }]);
    await expectFailure("conflict", sdk.provider.verifyRoom(verifiedBinding()));
    expect(sdk.rooms.createRoom).not.toHaveBeenCalled();
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("fails closed when participant or egress evidence is unavailable", async () => {
    const sdk = setup();
    seedRoom(sdk);
    vi.mocked(sdk.rooms.listParticipants).mockRejectedValueOnce(new Error(PRIVATE_MARKER));
    await expectFailure("unavailable", sdk.provider.verifyRoom(verifiedBinding()));

    vi.mocked(sdk.egress.listActive).mockRejectedValueOnce(new Error(PRIVATE_MARKER));
    await expectFailure("unavailable", sdk.provider.verifyRoom(verifiedBinding()));
  });
});

describe("guarded chapter room discard", () => {
  it("removes only the exact bound room and confirms absence", async () => {
    const sdk = setup();
    seedRoom(sdk);
    const unrelated = seedRoom(sdk, {
      name: `st-chapter-test-${"d".repeat(40)}`,
      sid: "RM_synthetic_unrelated",
    });

    await expect(sdk.provider.discardRoom(verifiedBinding())).resolves.toEqual({ removed: true });

    expect(sdk.rooms.deleteRoom).toHaveBeenCalledTimes(1);
    expect(sdk.rooms.deleteRoom).toHaveBeenCalledWith(ROOM_NAME);
    expect(sdk.stored.has(ROOM_NAME)).toBe(false);
    expect(sdk.stored.get(unrelated.name)).toEqual(unrelated);
  });

  it("treats an already-absent room as an idempotent no-op", async () => {
    const sdk = setup();
    await expect(sdk.provider.discardRoom(verifiedBinding())).resolves.toEqual({ removed: false });
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  const refusedDiscards: Array<[string, "conflict", (sdk: SyntheticSdk) => void]> = [
    [
      "a changed provider SID",
      "conflict",
      (sdk: SyntheticSdk) => seedRoom(sdk, { sid: "RM_replacement" }),
    ],
    [
      "an occupied room",
      "conflict",
      (sdk: SyntheticSdk) => seedRoom(sdk, { participants: [REMOTE_IDENTITY] }),
    ],
  ];

  it.each(refusedDiscards)("refuses to delete %s", async (_label, code, prepare) => {
    const sdk = setup();
    prepare(sdk);
    await expectFailure(code, sdk.provider.discardRoom(verifiedBinding()));
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("refuses to delete a room with automatic recording or active egress", async () => {
    const sdk = setup();
    const room = seedRoom(sdk, { activeRecording: true });
    await expectFailure("conflict", sdk.provider.discardRoom(verifiedBinding()));

    room.activeRecording = false;
    vi.mocked(sdk.egress.listActive).mockResolvedValueOnce([{ egressId: "EG_synthetic" }]);
    await expectFailure("conflict", sdk.provider.discardRoom(verifiedBinding()));
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects a lobby room without touching the provider", async () => {
    const sdk = setup();
    await expectFailure(
      "invalid",
      sdk.provider.discardRoom(
        verifiedBinding({ chapterRoomName: `st-lobby-test-${CHAPTER_ROOM_TOKEN}` }),
      ),
    );
    expect(sdk.rooms.listRooms).not.toHaveBeenCalled();
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });

  it("rejects discard without an explicit persisted SID", async () => {
    const sdk = setup();
    seedRoom(sdk);
    await expectFailure(
      "invalid",
      sdk.provider.discardRoom(
        binding({ roomSid: undefined }) as ChapterRoomBinding & {
          roomSid: string;
        },
      ),
    );
    expect(sdk.rooms.deleteRoom).not.toHaveBeenCalled();
  });
});

describe("server-only bounded provider surface", () => {
  it("exposes only preparation, verification and guarded discard", () => {
    const { provider } = setup();
    expect(Object.keys(provider).sort()).toEqual(["discardRoom", "prepareRoom", "verifyRoom"]);
  });

  it("constructs no live SDK client when synthetic dependencies are injected", () => {
    expect(() => setup()).not.toThrow();
  });

  it("ships no public chapter route, token grant or egress start path", () => {
    const directory = new URL("../app/api/livekit/chapter/", import.meta.url);
    expect(readdirSync(directory)).toEqual(["provider.ts"]);

    const source = readFileSync(new URL("provider.ts", directory), "utf8");
    for (const forbidden of [
      "AccessToken",
      "addGrant",
      "startRoomCompositeEgress",
      "startTrackEgress",
      "startParticipantEgress",
      "export async function POST",
    ]) {
      expect(source).not.toContain(forbidden);
    }
  });
});
