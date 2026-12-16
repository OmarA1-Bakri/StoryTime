import { describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  family,
  FAMILY_ID,
  ISSUED_AT,
  PROFILE_ID,
  type Database,
  type Row,
} from "./fixtures/invitationDb";

type Context = {
  db: Database & { normalizeId: (table: string, id: string) => string | null };
};
type BetaChapter = { createdAt: number; completedAt?: number; firstReplayReportedAt?: number };

const { loadBetaCohort } = await vi.importActual<{
  loadBetaCohort: (
    context: Context,
    ids: readonly string[],
    environment: string,
  ) => Promise<BetaChapter[][] | null>;
}>("../../../convex/lib/betaCohort");

const createdAt = ISSUED_AT;
const completedAt = createdAt + 10;
const replayedAt = completedAt + 20;

function seed() {
  const fixture = createInvitationFixture({
    chapters: [],
    callSessions: [],
    chapterReplayPublications: [],
  });
  const ctx: Context = {
    db: Object.assign(fixture.db, {
      normalizeId: (table: string, id: string) =>
        table === "families" && /^family(?:-[\w-]+)?$/.test(id) ? id : null,
    }),
  };
  const indexedReads: Array<[table: string, index: string, limit: number]> = [];
  const queryTable = ctx.db.query;
  const query = vi.spyOn(ctx.db, "query").mockImplementation((table) => {
    const base = queryTable(table);
    return {
      ...base,
      withIndex(index, build) {
        const indexed = base.withIndex(index, build);
        return {
          ...indexed,
          take(limit) {
            indexedReads.push([table, index, limit]);
            return indexed.take(limit);
          },
        };
      },
    };
  });

  function addChapter(
    id: string,
    options?: { familyId?: string; status?: string; environment?: string },
  ) {
    const familyId = options?.familyId ?? FAMILY_ID;
    const environment = options?.environment ?? "test";
    const status = options?.status ?? "READY";
    const ready = status === "READY";
    const chapter: Row = {
      _id: id,
      familyId,
      profileId: PROFILE_ID,
      status,
      version: 3,
      createdAt,
      updatedAt: replayedAt + 100,
    };
    const call: Row = {
      _id: `call-${id}`,
      chapterId: id,
      familyId,
      profileId: PROFILE_ID,
      environment,
      status: ready ? "ENDED" : "RINGING",
      open: !ready,
    };
    const publication: Row = {
      _id: `publication-${id}`,
      chapterId: id,
      familyId,
      profileId: PROFILE_ID,
      environment,
      callId: call._id,
      chapterVersion: chapter.version,
      createdAt: completedAt,
    };
    fixture.tables.chapters.push(chapter);
    fixture.tables.callSessions.push(call);
    if (ready) fixture.tables.chapterReplayPublications.push(publication);
    return { chapter, call, publication };
  }

  return {
    ...fixture,
    addChapter,
    indexedReads,
    query,
    load: (ids: readonly string[] = [FAMILY_ID], environment = "test") =>
      loadBetaCohort(ctx, ids, environment),
  };
}

describe("loadBetaCohort", () => {
  it("returns only timestamps, preserves tied chapter times, and uses publication time for completion", async () => {
    const db = seed();
    const played = db.addChapter("played");
    played.chapter.firstReplayReportedAt = replayedAt;
    db.addChapter("same-time");
    db.addChapter("attempted", { status: "COMPOSITION_FAILED" });
    const before = db.snapshot();

    expect(await db.load()).toEqual([
      [
        { createdAt, completedAt, firstReplayReportedAt: replayedAt },
        { createdAt, completedAt },
        { createdAt },
      ],
    ]);
    expect(db.snapshot()).toEqual(before);
  });

  it("isolates environments and omits families outside the nominated cohort", async () => {
    const db = seed();
    db.tables.families.push({ ...family(), _id: "family-outside" });
    db.addChapter("test-chapter");
    const dev = db.addChapter("dev-chapter", { environment: "development" });
    dev.chapter.firstReplayReportedAt = replayedAt;
    db.addChapter("outside", { familyId: "family-outside" });

    expect(await db.load()).toEqual([[{ createdAt, completedAt }]]);
    expect(await db.load([FAMILY_ID], "development")).toEqual([
      [{ createdAt, completedAt, firstReplayReportedAt: replayedAt }],
    ]);
  });

  it("excludes chapter tombstones and quarantined families even while publication remnants exist", async () => {
    const db = seed();
    db.addChapter("deleting").chapter.status = "DELETING";
    const deleted = db.addChapter("deleted").chapter;
    deleted.status = "DELETED";
    deleted.continuation = { lineageKey: "synthetic", chapterNumber: 2 };
    db.tables.callSessions.length = 0;
    db.tables.families.push({ ...family(), _id: "family-quarantine", status: "ownership_pending" });
    db.addChapter("quarantined", { familyId: "family-quarantine" });

    expect(await db.load([FAMILY_ID, "family-quarantine"])).toEqual([[]]);
    expect(db.indexedReads).toEqual([
      ["chapters", "by_family_created", 401],
      ["chapterReplayPublications", "by_family_environment", 401],
    ]);
  });

  it("excludes an active family when owner identity quarantine precedes family reconciliation", async () => {
    const db = seed();
    db.tables.users[0].identityStatus = "deleted";
    db.addChapter("quarantined");

    expect(await db.load()).toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("accepts an eligible family with zero matching chapters", async () => {
    const db = seed();
    db.addChapter("dev-only", { environment: "development" });

    expect(await db.load()).toEqual([[]]);
  });

  it("rejects invalid nominations before indexed reads and accepts the exact family cap", async () => {
    const db = seed();
    const ids = Array.from({ length: 21 }, (_, index) => `family-${index}`);
    db.tables.families.push(...ids.map((_id) => ({ ...family(), _id })));

    await expect(db.load([])).resolves.toBeNull();
    await expect(db.load([FAMILY_ID, FAMILY_ID])).resolves.toBeNull();
    await expect(db.load([PROFILE_ID])).resolves.toBeNull();
    await expect(db.load(ids)).resolves.toBeNull();
    await expect(db.load([FAMILY_ID], "production")).resolves.toBeNull();
    await expect(db.load(["family-missing"])).resolves.toBeNull();
    expect(db.query).not.toHaveBeenCalled();
    await expect(db.load(ids.slice(0, 20))).resolves.toEqual(Array.from({ length: 20 }, () => []));
  });

  it("rejects an incomplete owner reference", async () => {
    const db = seed();
    db.tables.families[0].ownerUserId = "missing-owner";
    expect(await db.load()).toBeNull();
  });

  it.each([
    "missing call",
    "duplicate call",
    "foreign call family",
    "foreign call profile",
    "foreign call environment",
    "open call",
    "missing publication",
    "duplicate publication",
    "orphaned publication",
    "foreign publication family",
    "foreign publication environment",
    "foreign publication profile",
    "foreign publication call",
    "stale publication version",
    "publication on attempt",
    "malformed chapter timestamp",
    "publication before chapter creation",
    "replay before publication",
    "replay without publication",
  ])("rejects the entire cohort for %s", async (failure) => {
    const db = seed();
    db.tables.families.push({ ...family(), _id: "family-valid" });
    db.addChapter("valid", { familyId: "family-valid" });
    const { chapter, call, publication } = db.addChapter("invalid");

    switch (failure) {
      case "missing call":
        db.tables.callSessions.pop();
        break;
      case "duplicate call":
        db.tables.callSessions.push({ ...call, _id: "other-call" });
        break;
      case "foreign call family":
        call.familyId = "family-other";
        break;
      case "foreign call profile":
        call.profileId = "other-profile";
        break;
      case "foreign call environment":
        call.environment = "development";
        break;
      case "open call":
        call.open = true;
        break;
      case "missing publication":
        db.tables.chapterReplayPublications.pop();
        break;
      case "duplicate publication":
        db.tables.chapterReplayPublications.push({ ...publication, _id: "other-publication" });
        break;
      case "orphaned publication":
        publication.chapterId = "missing-chapter";
        break;
      case "foreign publication family":
        publication.familyId = "family-other";
        break;
      case "foreign publication environment":
        publication.environment = "development";
        break;
      case "foreign publication profile":
        publication.profileId = "other-profile";
        break;
      case "foreign publication call":
        publication.callId = "other-call";
        break;
      case "stale publication version":
        publication.chapterVersion = 2;
        break;
      case "publication on attempt":
        chapter.status = "DRAFT";
        break;
      case "malformed chapter timestamp":
        chapter.createdAt = Number.NaN;
        break;
      case "publication before chapter creation":
        publication.createdAt = createdAt - 1;
        break;
      case "replay before publication":
        chapter.firstReplayReportedAt = completedAt - 1;
        break;
      case "replay without publication":
        chapter.status = "DRAFT";
        chapter.firstReplayReportedAt = replayedAt;
        db.tables.chapterReplayPublications.pop();
        break;
    }

    expect(await db.load(["family-valid", FAMILY_ID])).toBeNull();
  });

  it("enforces the chapter budget across families and charges deleted chapter rows", async () => {
    const db = seed();
    db.tables.families.push({ ...family(), _id: "family-other" });
    for (let index = 0; index < 400; index++) {
      db.addChapter(`deleted-${index}`, { status: "DELETED" });
    }
    expect(await db.load([FAMILY_ID, "family-other"])).toEqual([[], []]);
    db.addChapter("over-limit", { familyId: "family-other" });
    expect(await db.load([FAMILY_ID, "family-other"])).toBeNull();
    expect(db.indexedReads.filter(([table]) => table === "chapters")).toEqual([
      ["chapters", "by_family_created", 401],
      ["chapters", "by_family_created", 1],
      ["chapters", "by_family_created", 401],
      ["chapters", "by_family_created", 1],
    ]);
  });

  it("returns null when the publication index crosses its limit sentinel", async () => {
    const db = seed();
    const { publication } = db.addChapter("one");
    for (let index = 0; index < 400; index++) {
      db.tables.chapterReplayPublications.push({ ...publication, _id: `duplicate-${index}` });
    }
    expect(await db.load()).toBeNull();
    expect(db.indexedReads).toEqual([
      ["chapters", "by_family_created", 401],
      ["chapterReplayPublications", "by_family_environment", 401],
    ]);
  });
});
