import { expect, it, vi } from "vitest";
import { chapterVaultTables } from "../../../convex/lib/chapterVaultTables";
import {
  createInvitationFixture,
  INVITED_ID,
  ISSUED_AT,
  OTHER_ID,
  type Row,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const convex = await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: convex.internalMutationGeneric,
    mutation: convex.mutationGeneric,
    query: convex.queryGeneric,
  };
});

const { expirePlaybackGrant } = await vi.importActual<{
  expirePlaybackGrant: {
    _handler: (ctx: TestContext, args: { grantId: string }) => Promise<void>;
  };
}>("../../../convex/chapterVault");

const { accountPlaybackBatchSize, removeAccountPlaybackPage } = await vi.importActual<{
  accountPlaybackBatchSize: number;
  removeAccountPlaybackPage: (
    ctx: TestContext,
    job: { userId: string; environment: "test" },
    timestamp: number,
    cursor: string | null,
  ) => Promise<{ state: "pending"; cursor: string } | { state: "verified" } | { state: "blocked" }>;
}>("../../../convex/lib/accountPlaybackCleanup");

const job = { userId: INVITED_ID, environment: "test" } as const;

function grant(id: string, overrides: Partial<Row> = {}): Row {
  return {
    _id: id,
    schemaVersion: 1,
    adultUserId: INVITED_ID,
    environment: "test",
    deviceId: "historical-device",
    memberId: "historical-member",
    memberUpdatedAt: ISSUED_AT - 100,
    chapterId: "shared-chapter",
    chapterVersion: 2,
    publicationId: "shared-publication",
    audience: "web",
    issuedAt: ISSUED_AT - 100,
    expiresAt: ISSUED_AT + 100,
    ...overrides,
  };
}

const revokedDevice = {
  _id: "historical-device",
  adultUserId: INVITED_ID,
  environment: "test",
  platform: "web",
  status: "revoked",
};
const revokedMember = { _id: "historical-member", adultUserId: INVITED_ID, status: "revoked" };

function setup(grants: Row[]) {
  const fixture = createInvitationFixture({
    chapterPlaybackGrants: grants,
    trustedDevices: [revokedDevice],
    familyMembers: [revokedMember],
    chapters: [{ _id: "shared-chapter", version: 3 }],
    chapterReplayPublications: [{ _id: "shared-publication", chapterId: "shared-chapter" }],
    assets: [{ _id: "shared-media" }],
  });
  const ctx = fixture.asAdult(null);
  return {
    ...fixture,
    remove: (cursor: string | null = null, timestamp = ISSUED_AT) =>
      fixture.runMutation(() => removeAccountPlaybackPage(ctx, job, timestamp, cursor)),
    expire: (grantId: string, timestamp: number) =>
      fixture.runMutation(async () => {
        const clock = vi.spyOn(Date, "now").mockReturnValue(timestamp);
        try {
          await expirePlaybackGrant._handler(ctx, { grantId });
        } finally {
          clock.mockRestore();
        }
      }),
  };
}

it("drains overflow including expired and orphaned grants while preserving other scopes and history", async () => {
  const target = Array.from({ length: accountPlaybackBatchSize + 3 }, (_, index) =>
    grant(`target-${index}`, {
      _creationTime: index,
      ...(index === 0 && { expiresAt: ISSUED_AT - 1 }),
      ...(index === 1 && { deviceId: "erased-device", memberId: "erased-member" }),
    }),
  );
  const otherAdult = grant("other-adult", {
    adultUserId: OTHER_ID,
    deviceId: "other-device",
    memberId: "other-member",
  });
  const otherEnvironment = grant("other-environment", {
    environment: "development",
    deviceId: "development-device",
  });
  const fixture = setup([otherAdult, ...target, otherEnvironment]);
  const before = fixture.snapshot();

  expect(await fixture.remove()).toEqual({ state: "pending", cursor: "" });
  expect(fixture.db.calls.delete).toEqual(
    target.slice(0, accountPlaybackBatchSize).map((row) => row._id),
  );

  const expiring = target[accountPlaybackBatchSize];
  await fixture.expire(expiring._id, ISSUED_AT);
  expect(await fixture.db.get(expiring._id)).toEqual(expiring);
  await fixture.expire(expiring._id, ISSUED_AT + 100);
  expect(await fixture.db.get(expiring._id)).toBeNull();
  await fixture.expire(target[0]._id, ISSUED_AT + 100);

  expect(await fixture.remove("", ISSUED_AT + 100)).toEqual({ state: "verified" });
  const deletes = target.map((row) => row._id);
  expect(fixture.db.calls.delete).toEqual(deletes);
  expect(await fixture.remove("", ISSUED_AT + 100)).toEqual({ state: "verified" });
  expect(await fixture.remove(null, ISSUED_AT + 100)).toEqual({ state: "verified" });
  expect(fixture.db.calls.delete).toEqual(deletes);
  expect(fixture.snapshot()).toEqual({
    ...before,
    chapterPlaybackGrants: [otherAdult, otherEnvironment],
  });
});

it("declares an adult-and-environment index alongside device-and-chapter lookup", () => {
  expect(chapterVaultTables.chapterPlaybackGrants).toHaveProperty(
    "indexes",
    expect.arrayContaining([
      { indexDescriptor: "by_adult_environment", fields: ["adultUserId", "environment"] },
      { indexDescriptor: "by_device_chapter", fields: ["deviceId", "chapterId"] },
    ]),
  );
});

it.each([
  ["device owner", { ...revokedDevice, adultUserId: OTHER_ID }],
  ["device environment", { ...revokedDevice, environment: "development" }],
  ["device audience", { ...revokedDevice, platform: "ios" }],
  ["membership owner", { ...revokedMember, adultUserId: OTHER_ID }],
])("blocks inconsistent %s before deleting any row in the page", async (_field, binding) => {
  const fixture = setup([
    grant("valid-earlier", { deviceId: "erased-device", memberId: "erased-member" }),
    grant("inconsistent"),
  ]);
  await fixture.db.patch(binding._id, binding);
  const before = fixture.snapshot();

  expect(await fixture.remove()).toEqual({ state: "blocked" });
  expect(fixture.snapshot()).toEqual(before);
  expect(fixture.db.calls.delete).toEqual([]);
});

it("blocks an unexpected continuation without deleting grants", async () => {
  const fixture = setup([grant("target")]);
  expect(await fixture.remove("unexpected-cursor")).toEqual({ state: "blocked" });
  expect(fixture.db.calls.delete).toEqual([]);
});
