import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

const emptyUsage = {
  tickets: 0,
  providerAccepted: 0,
  providerRejected: 0,
  unregistered: 0,
  unavailable: 0,
  foregroundAcks: 0,
  videoBytes: 0,
  captionsBytes: 0,
  thumbnailBytes: 0,
};
type Counter = keyof typeof emptyUsage;

const { incrementDeliveryUsage } = await vi.importActual<{
  incrementDeliveryUsage: (
    ctx: TestContext,
    call: Row,
    key: Counter,
    amount: number,
  ) => Promise<boolean>;
}>("../../../convex/lib/deliveryUsage");

const chapter = {
  _id: "chapter-fixture",
  schemaVersion: 1,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  status: "READY",
  version: 7,
  createdAt: ISSUED_AT,
  updatedAt: ISSUED_AT + 1,
};
const call = {
  _id: "call-fixture",
  schemaVersion: 1,
  chapterId: chapter._id,
  familyId: FAMILY_ID,
  profileId: PROFILE_ID,
  environment: "test",
  callerAdultId: OWNER_ID,
  recipientAdultId: GUARDIAN_ID,
};

function setup() {
  const fixture = createInvitationFixture({
    chapters: [{ ...chapter }, { ...chapter, _id: "other-chapter", familyId: "other-family" }],
    callSessions: [{ ...call }],
    chapterDeletionRequests: [],
    dataRemovalRequests: [],
    callNotificationReceipts: [],
  });
  const ctx = fixture.asAdult(null);
  return {
    ...fixture,
    increment: (key: Counter, amount: number, snapshot: Row = call) =>
      incrementDeliveryUsage(ctx, snapshot, key, amount),
  };
}

beforeEach(() => vi.stubEnv("APP_ENV", "test"));
afterEach(() => vi.unstubAllEnvs());

describe("durable chapter delivery usage", () => {
  it("accumulates each counter and writes only aggregate numbers for the linked chapter", async () => {
    const f = setup();
    const unrelated = structuredClone(f.tables.chapters[1]);
    const keys = Object.keys(emptyUsage) as Counter[];
    expect(f.tables.chapters[0]).not.toHaveProperty("deliveryUsage");

    await f.runMutation(async () => {
      for (const key of keys) expect(await f.increment(key, 2)).toBe(true);
      expect(await f.increment("tickets", 3)).toBe(true);
    });

    const deliveryUsage = Object.fromEntries(keys.map((key) => [key, key === "tickets" ? 5 : 2]));
    expect(f.tables.chapters).toEqual([{ ...chapter, deliveryUsage }, unrelated]);
    expect(f.db.calls.patch.at(-1)).toEqual({ id: chapter._id, value: { deliveryUsage } });
  });

  it.each([
    ["missing call", []],
    ["stale chapter binding", [{ ...call, chapterId: "missing-chapter" }]],
    ["ambiguous chapter binding", [call, { ...call, _id: "duplicate-call" }]],
    ["wrong environment", [{ ...call, environment: "development" }]],
    ["wrong family", [{ ...call, familyId: "other-family" }]],
    ["wrong profile", [{ ...call, profileId: "other-profile" }]],
  ] as const)("leaves counters unknown for %s", async (_case, calls) => {
    const f = setup();
    f.tables.callSessions.splice(0, Infinity, ...calls);
    expect(await f.increment("tickets", 1)).toBe(false);
    expect(f.tables.chapters[0]).toEqual(chapter);
    expect(f.db.calls.patch).toEqual([]);
  });

  it("checks the deployment environment even when the supplied and stored call match", async () => {
    const f = setup();
    vi.stubEnv("APP_ENV", "development");
    expect(await f.increment("videoBytes", 20)).toBe(false);
    expect(f.tables.chapters[0]).toEqual(chapter);
  });

  it.each(["missing-chapter", "other-chapter"])(
    "denies an authoritative call targeting %s",
    async (chapterId) => {
      const f = setup();
      const mismatched = { ...call, chapterId };
      f.tables.callSessions[0] = mismatched;
      expect(await f.increment("tickets", 1, mismatched)).toBe(false);
      expect(f.db.calls.patch).toEqual([]);
    },
  );

  it("blocks increments after family or profile quarantine", async () => {
    const f = setup();
    await f.db.patch(FAMILY_ID, { status: "deleting" });
    expect(await f.increment("tickets", 1)).toBe(false);
    await f.db.patch(FAMILY_ID, { status: "active" });
    await f.db.patch(PROFILE_ID, { status: "deleted" });
    expect(await f.increment("tickets", 1)).toBe(false);
    expect(f.tables.chapters[0]).toEqual(chapter);
  });

  it.each(["DELETING", "DELETED"])("blocks updates to a chapter in %s", async (status) => {
    const f = setup();
    const quarantined = { ...chapter, status, deliveryUsage: { ...emptyUsage, videoBytes: 9 } };
    f.tables.chapters[0] = quarantined;
    expect(await f.increment("videoBytes", 30)).toBe(false);
    expect(f.tables.chapters[0]).toEqual(quarantined);
    expect(f.db.calls.patch).toEqual([]);
  });

  it.each([
    ["chapter", "chapterDeletionRequests", { chapterId: chapter._id }],
    ["profile", "dataRemovalRequests", { scope: "profile", profileId: PROFILE_ID }],
    ["account", "dataRemovalRequests", { scope: "account", requestedByUserId: GUARDIAN_ID }],
  ] as const)("blocks a delayed write after %s quarantine", async (_case, table, request) => {
    const f = setup();
    await f.db.insert(table, request);
    expect(await f.increment("foregroundAcks", 1)).toBe(false);
    expect(f.tables.chapters[0]).toEqual(chapter);
  });

  it("keeps missing usage unknown for a zero-byte checkpoint", async () => {
    const f = setup();
    expect(await f.increment("videoBytes", 0)).toBe(false);
    expect(f.tables.chapters[0]).toEqual(chapter);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid increments of %s",
    async (amount) => {
      const f = setup();
      await expect(f.increment("videoBytes", amount)).rejects.toThrow("delivery_usage_invalid");
      expect(f.db.calls.patch).toEqual([]);
    },
  );

  it("rolls back a counter and its paired write when a later increment would overflow", async () => {
    const f = setup();
    expect(await f.increment("videoBytes", Number.MAX_SAFE_INTEGER)).toBe(true);
    const before = f.snapshot();

    await expect(
      f.runMutation(async () => {
        await f.db.insert("callNotificationReceipts", { callId: call._id });
        expect(await f.increment("tickets", 1)).toBe(true);
        await f.increment("videoBytes", 1);
      }),
    ).rejects.toThrow("delivery_usage_overflow");

    expect(f.snapshot()).toEqual(before);
  });
});
