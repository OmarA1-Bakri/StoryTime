import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chapterIllustrationKey,
  type chapterIllustrationRequests,
} from "../../../packages/validators/src/chapterIllustration";
import { chapterTurnStages } from "../../../packages/validators/src/chapterTurnProcessing";
import { createCallFixture, GRANT_ID } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type TestContext,
} from "./fixtures/invitationDb";

type ConfirmedImage = ReturnType<typeof chapterIllustrationRequests.confirm.shape.image.parse>;
type ReplaySceneIllustration =
  | { kind: "catalogue" }
  | { kind: "invalid" }
  | { kind: "approved"; image: ConfirmedImage; localStoreId?: string };

const { readReplaySceneIllustration } = await vi.importActual<{
  readReplaySceneIllustration: (
    ctx: TestContext,
    boundaryId: string,
    sceneId: string,
    now: number,
  ) => Promise<ReplaySceneIllustration>;
}>("../../../convex/lib/chapterReplayIllustration");

const callId = "closed-call";
const chapterId = "closed-chapter";
const recordingId = "stopped-recording";
const boundaryId = "closed-boundary";
const sceneId = "first-scene";
const turnId = "first-turn";
const jobId = "first-image-job";
const localStoreId = "00000000-0000-4000-8000-000000000001";
const otherStoreId = "00000000-0000-4000-8000-000000000002";
const caption = "The stars are gone, but one little sparkle is waiting by the path.";
const fallbackCaption = "A soft light glows while the story takes a breath.";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("VPC_PROVIDER", "mock");
  vi.stubEnv("STORYTIME_CONSENT_NOTICE_VERSION", "notice-call");
  vi.stubEnv("STORYTIME_CONSENT_TERMS_VERSION", "terms-call");
  vi.stubEnv("STORYTIME_CONSENT_PRIVACY_VERSION", "privacy-call");
  vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", undefined);
});
afterEach(() => vi.unstubAllEnvs());

function closedChapter() {
  const fixture = createCallFixture();
  const startedAt = ISSUED_AT + 1000;
  const stoppedAt = startedAt + 6000;
  const publishedAt = startedAt + 2000;
  const now = stoppedAt + 1;
  const call = {
    _id: callId,
    schemaVersion: 1,
    chapterId,
    profileId: PROFILE_ID,
    familyId: FAMILY_ID,
    environment: "test",
    open: false,
    status: "ENDED",
    version: 8,
    authorityRevision: 4,
    consentGrantId: GRANT_ID,
    consentGrantVersion: 2,
    callerAdultId: OWNER_ID,
    recipientAdultId: GUARDIAN_ID,
  };
  const chapter = {
    _id: chapterId,
    schemaVersion: 1,
    profileId: PROFILE_ID,
    familyId: FAMILY_ID,
    status: "STOPPED",
    version: 9,
  };
  const recording = {
    _id: recordingId,
    schemaVersion: 1,
    callId,
    chapterId,
    binding: { environment: "test" },
    phase: "stopped",
    version: 6,
    finalizationDueAt: null,
    startAuthorityRevision: 3,
    startedAt,
    stoppedAt,
  };
  const scene = {
    _id: sceneId,
    schemaVersion: 1,
    source: "reviewed_sample",
    sampleVersion: 1,
    chapterId,
    turnId,
    illustrationJobId: jobId as string | undefined,
    version: 1,
    publishedAt,
    art: "stars",
    caption,
    fallback: false,
  };
  const turn = {
    _id: turnId,
    schemaVersion: 1,
    chapterId,
    callId,
    recordingId,
    role: "child",
    batonId: "closed-baton",
    openedBatonVersion: 10,
    state: {
      kind: "published",
      sceneId,
      publishedAt,
      interval: {
        authorityRevision: 3,
        startedAt: startedAt + 500,
        startOffsetMs: 500,
        endedAt: startedAt + 1500,
        endOffsetMs: 1500,
      },
    },
  };
  const image = {
    key: chapterIllustrationKey(digest(["test", chapterId, turnId])),
    version: "immutable-v1" as string | null,
    sha256: "a".repeat(64),
    byteLength: 6123,
    width: 128,
    height: 96,
    contentType: "image/webp",
  };
  const finished = {
    attempt: 2,
    outcome: "finished",
    sceneDigest: digest([scene.art, scene.caption, scene.fallback, [image.sha256, image.version]]),
    usage: chapterTurnStages.map((stage) => ({
      stage,
      provider: "fixture",
      model: "synthetic-v1",
      status: "succeeded",
      unit: stage === "stt" ? "audio_ms" : "request",
      units: stage === "stt" ? 1000 : 1,
      costMicros: 0,
    })),
  };
  const job = {
    _id: jobId,
    schemaVersion: 1,
    environment: "test",
    processingMode: "synthetic",
    chapterId,
    callId,
    turnId,
    batonVersion: 12,
    status: "published",
    attempt: 2,
    terminalAt: publishedAt,
    illustration: image,
    illustrationLocalStoreId: undefined as string | undefined,
    settlements: [finished],
    get "illustration.key"() {
      // The shared database fixture indexes flat fields.
      return this.illustration.key;
    },
  };
  const event = (
    sequence: number,
    kind: string,
    batonVersion: number,
    recordingOffsetMs: number,
  ) => ({
    schemaVersion: 1,
    setupId: "closed-setup",
    callId,
    chapterId,
    role: "child",
    sequence,
    kind,
    batonVersion,
    authorityRevision: 3,
    recordingOffsetMs,
    occurredAt: startedAt + recordingOffsetMs,
    turnId,
  });
  const started = event(1, "turn_started", 11, 500);
  const submitted = event(2, "turn_submitted", 12, 1500);
  const cue = {
    ...event(3, "scene_published", 13, 2000),
    sceneVersion: 1,
    turnId: turnId as string | undefined,
  };
  const endingCue = {
    ...event(4, "scene_published", 25, 4000),
    sceneVersion: 2,
    turnId: undefined,
    role: "remote",
  };
  const boundary = {
    _id: boundaryId,
    schemaVersion: 1,
    environment: "test",
    familyId: FAMILY_ID,
    profileId: PROFILE_ID,
    callId,
    chapterId,
    recordingId,
    callVersion: call.version,
    chapterVersion: chapter.version,
    recordingVersion: recording.version,
    authorityRevision: 4,
    startedAt,
    stoppedAt,
    ledger: {
      setupId: "closed-setup",
      authorityRevision: 3,
      closedSequence: 4,
      events: [started, submitted, cue, endingCue],
    },
  };
  Object.assign(fixture.tables, {
    callSessions: [call],
    chapters: [chapter],
    chapterRecordings: [recording],
    chapterReplayBoundaries: [boundary],
    chapterTurns: [turn],
    chapterTurnJobs: [job],
    chapterTurnScenes: [
      scene,
      {
        _id: "ending-scene",
        schemaVersion: 1,
        sampleVersion: 1,
        chapterId,
        version: 2,
        source: "reviewed_ending",
        art: "stars",
        caption: "The last star finds its place, and the sky shines again.",
        publishedAt: endingCue.occurredAt,
        fallback: false,
      },
    ],
    chapterBatons: [{ _id: turn.batonId, sceneId: "ending-scene", version: 25, status: "LOCKED" }],
  });
  fixture.tables.consentGrants[0].scopes = ["child_session", "chapter_capture", "private_replay"];
  const read = (id = sceneId) => readReplaySceneIllustration(fixture.caller, boundaryId, id, now);
  return {
    ...fixture,
    read,
    boundary,
    scene,
    call,
    chapter,
    recording,
    turn,
    cue,
    submitted,
    job,
    image,
    finished,
  };
}

it("resolves the earlier sealed cue independently of the final baton", async () => {
  const f = closedChapter();
  await expect(f.read()).resolves.toEqual({ kind: "approved", image: f.image });
  expect(f.db.calls.get).not.toContain(f.turn.batonId);
  expect(f.db.calls.patch).toEqual([]);
  expect(f.db.calls.insert).toEqual([]);
});

it("resolves a marked object with the matching configured store", async () => {
  const f = closedChapter();
  f.job.illustrationLocalStoreId = localStoreId;
  vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", localStoreId);
  await expect(f.read()).resolves.toEqual({ kind: "approved", image: f.image, localStoreId });
});

it.each([
  ["COMPOSING", 1],
  ["READY", 2],
] as const)(
  "keeps the sealed image bound in %s at the exact chapter version",
  async (status, advance) => {
    const f = closedChapter();
    f.job.illustrationLocalStoreId = localStoreId;
    vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", localStoreId);
    f.chapter.status = status;
    f.chapter.version += advance;
    await expect(f.read()).resolves.toEqual({ kind: "approved", image: f.image, localStoreId });
    f.chapter.version++;
    await expect(f.read()).resolves.toEqual({ kind: "invalid" });
  },
);

it("preserves an unmarked linked version when a local store is configured", async () => {
  const f = closedChapter();
  vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", localStoreId);
  await expect(f.read()).resolves.toEqual({ kind: "approved", image: f.image });
});

it.each(["legacy sample", "fallback", "ending"])(
  "keeps authored art for a %s cue without a link",
  async (kind) => {
    const f = closedChapter();
    delete f.scene.illustrationJobId;
    f.tables.chapterTurnJobs = [];
    if (kind === "fallback") {
      f.scene.fallback = true;
      f.scene.caption = fallbackCaption;
      f.cue.kind = "scene_fallback";
    }
    await expect(f.read(kind === "ending" ? "ending-scene" : sceneId)).resolves.toEqual({
      kind: "catalogue",
    });
  },
);

type Fixture = ReturnType<typeof closedChapter>;
const invalidCases: [string, (f: Fixture) => void][] = [
  [
    "closed boundary missing",
    (f) => {
      f.tables.chapterReplayBoundaries = [];
    },
  ],
  [
    "duplicate boundary",
    (f) => {
      f.tables.chapterReplayBoundaries.push({ ...f.boundary, _id: "duplicate-boundary" });
    },
  ],
  [
    "chapter quarantined",
    (f) => {
      f.chapter.status = "DELETING";
    },
  ],
  [
    "chapter version stale",
    (f) => {
      f.chapter.version++;
    },
  ],
  [
    "call revision stale",
    (f) => {
      f.call.authorityRevision++;
    },
  ],
  [
    "recording version stale",
    (f) => {
      f.recording.version++;
    },
  ],
  [
    "revoked consent",
    (f) => {
      f.tables.consentGrants[0].status = "REVOKED";
    },
  ],
  [
    "consent grant version changed",
    (f) => {
      f.tables.consentGrants[0].version = 3;
    },
  ],
  [
    "chapter deletion",
    (f) => {
      f.tables.chapterDeletionRequests = [{ _id: "chapter-delete", chapterId }];
    },
  ],
  [
    "profile deletion",
    (f) => {
      f.tables.dataRemovalRequests = [
        { _id: "profile-delete", profileId: PROFILE_ID, scope: "profile" },
      ];
    },
  ],
  [
    "open ledger",
    (f) => {
      f.boundary.ledger.closedSequence--;
    },
  ],
  [
    "scene offset stale",
    (f) => {
      f.cue.recordingOffsetMs++;
    },
  ],
  [
    "cue in another chapter",
    (f) => {
      f.cue.chapterId = "other-chapter";
    },
  ],
  [
    "duplicate closed cue",
    (f) => {
      f.boundary.ledger.events.push({ ...f.cue, sequence: 5 });
      f.boundary.ledger.closedSequence++;
    },
  ],
  [
    "duplicate scene version",
    (f) => {
      f.tables.chapterTurnScenes.push({ ...f.scene, _id: "duplicate-scene" });
    },
  ],
  [
    "fallback with a private link",
    (f) => {
      f.scene.fallback = true;
      f.scene.caption = fallbackCaption;
      f.cue.kind = "scene_fallback";
    },
  ],
  [
    "unreviewed caption",
    (f) => {
      f.scene.caption = "An unreviewed caption.";
    },
  ],
  [
    "turn belongs to a different recording",
    (f) => {
      f.turn.recordingId = "other-recording";
    },
  ],
  [
    "turn points at a different scene",
    (f) => {
      f.turn.state.sceneId = "other-scene";
    },
  ],
  [
    "turn interval differs from the ledger",
    (f) => {
      f.turn.state.interval.endedAt++;
    },
  ],
  [
    "published baton version differs",
    (f) => {
      f.cue.batonVersion++;
    },
  ],
  [
    "submitted baton version differs",
    (f) => {
      f.submitted.batonVersion--;
    },
  ],
  [
    "linked job missing",
    (f) => {
      f.tables.chapterTurnJobs = [];
    },
  ],
  [
    "job belongs to another chapter",
    (f) => {
      f.job.chapterId = "other-chapter";
    },
  ],
  [
    "job belongs to another call",
    (f) => {
      f.job.callId = "other-call";
    },
  ],
  [
    "job belongs to another turn",
    (f) => {
      f.job.turnId = "other-turn";
    },
  ],
  [
    "job belongs to another environment",
    (f) => {
      f.job.environment = "development";
    },
  ],
  [
    "job still running",
    (f) => {
      f.job.status = "running";
    },
  ],
  [
    "job terminal timestamp stale",
    (f) => {
      f.job.terminalAt++;
    },
  ],
  [
    "duplicate owner under another chapter",
    (f) => {
      f.tables.chapterTurnJobs.push({ ...f.job, _id: "second-owner", chapterId: "other-chapter" });
    },
  ],
  [
    "settlement belongs to an older attempt",
    (f) => {
      f.finished.attempt--;
    },
  ],
  [
    "duplicate current settlement",
    (f) => {
      f.job.settlements.push({ ...f.finished });
    },
  ],
  [
    "non-finished settlement",
    (f) => {
      f.finished.outcome = "blocked";
    },
  ],
  [
    "invalid settlement digest",
    (f) => {
      f.finished.sceneDigest = "b".repeat(64);
    },
  ],
  [
    "image review failed",
    (f) => {
      f.finished.usage[5].status = "blocked";
    },
  ],
  [
    "computed key differs",
    (f) => {
      f.image.key = chapterIllustrationKey("b".repeat(64));
    },
  ],
  [
    "byte digest differs from the finish",
    (f) => {
      f.image.sha256 = "b".repeat(64);
    },
  ],
  [
    "version differs from the finish",
    (f) => {
      f.image.version = "another-version";
    },
  ],
  [
    "version unconfirmed",
    (f) => {
      f.image.version = null;
    },
  ],
  [
    "malformed version",
    (f) => {
      f.image.version = "../version";
    },
  ],
  [
    "incorrect content type",
    (f) => {
      f.image.contentType = "image/png";
    },
  ],
  [
    "invalid byte length",
    (f) => {
      f.image.byteLength = 0;
    },
  ],
  [
    "invalid dimensions",
    (f) => {
      f.image.width = 2049;
    },
  ],
  [
    "marked store disabled",
    (f) => {
      f.job.illustrationLocalStoreId = localStoreId;
    },
  ],
  [
    "marked store drifted",
    (f) => {
      f.job.illustrationLocalStoreId = localStoreId;
      vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", otherStoreId);
    },
  ],
  [
    "malformed matching store IDs",
    (f) => {
      f.job.illustrationLocalStoreId = "malformed";
      vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", "malformed");
    },
  ],
  [
    "null persisted store marker with invalid configuration",
    (f) => {
      Object.assign(f.job, { illustrationLocalStoreId: null });
      vi.stubEnv("STORYTIME_SYNTHETIC_LOCAL_ILLUSTRATION_STORE", "malformed");
    },
  ],
  [
    "production environment",
    () => {
      vi.stubEnv("APP_ENV", "production");
    },
  ],
];

describe("closed illustration authority", () => {
  it.each(invalidCases)("rejects %s", async (_case, change) => {
    const f = closedChapter();
    change(f);
    await expect(f.read()).resolves.toEqual({ kind: "invalid" });
  });
});
