import { createHash } from "node:crypto";
import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInvitationFixture,
  FAMILY_ID,
  GUARDIAN_ID,
  identityFor,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  type Fixture,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return { mutation: mutationGeneric, query: queryGeneric };
});

type Payload = { profileId: string; requestId: string };
type Receipt = { status: "quarantined" | "partial"; updatedAt: number };
type Handler<Args, Result> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Result>;
  exportArgs: () => string;
  isPublic?: boolean;
};

const { request, status } = await vi.importActual<{
  request: Handler<Payload & { recentAuthProof: string }, Receipt>;
  status: Handler<{ profileId: string }, Receipt | null>;
}>("../../../convex/profileDeletion");

const issuer = "https://profile-deletion.test.example";
const secret = "synthetic-profile-removal-proof-key";
const actors = [OWNER_ID, GUARDIAN_ID, OTHER_ID];
const payload = { profileId: PROFILE_ID, requestId: "2768df68-c3ee-4db0-923f-f7dca9c0eb66" };
const changedRequestId = "2768df68-c3ee-4db0-923f-f7dca9c0eb67";
const quarantined = { status: "quarantined", updatedAt: ISSUED_AT };

function sessionId(adultId: string) {
  return `sess_${adultId.replaceAll("-", "")}`;
}

function setup() {
  const fixture = createInvitationFixture({
    trustedDevices: actors.map((adultUserId) => ({
      _id: `device-${adultUserId}`,
      adultUserId,
      environment: "test",
      sessionBindingHash: createHash("sha256")
        .update(JSON.stringify([issuer, sessionId(adultUserId)]))
        .digest("hex"),
      status: "active",
    })),
  });
  fixture.tables.familyMembers[1].canInviteApprovedAdults = false;
  return fixture;
}

function adult(fixture: Fixture, adultId: string) {
  return fixture.asAdult(adultId, { issuer, sid: sessionId(adultId) });
}

async function proofFor(adultId: string, command: Payload = payload) {
  const proof = await issueRecentAuthProof({
    key: secret,
    identity: { issuer, subject: identityFor(adultId).subject, sid: sessionId(adultId) },
    environment: "test",
    action: "profileDeletion:request",
    payload: command,
    claims: { fva: [0, -1], iat: ISSUED_AT / 1000 - 10, exp: ISSUED_AT / 1000 + 120 },
    nowMs: ISSUED_AT,
  });
  if (!proof) throw new Error("Synthetic profile removal proof was not issued");
  return proof;
}

function submit(fixture: Fixture, actorId: string, recentAuthProof: string, command = payload) {
  return fixture.runMutation(() =>
    request._handler(adult(fixture, actorId), {
      ...command,
      recentAuthProof,
    }),
  );
}

function read(fixture: Fixture, actorId = OWNER_ID, profileId = PROFILE_ID) {
  return status._handler(adult(fixture, actorId), { profileId });
}

beforeEach(() => {
  vi.useFakeTimers({ now: ISSUED_AT });
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("profile deletion authority and quarantine", () => {
  it("registers only the profile, request and proof arguments for the mutation", () => {
    expect(request.isPublic).toBe(true);
    expect(status.isPublic).toBe(true);
    expect(Object.keys(JSON.parse(request.exportArgs()).value).sort()).toEqual([
      "profileId",
      "recentAuthProof",
      "requestId",
    ]);
    expect(Object.keys(JSON.parse(status.exportArgs()).value)).toEqual(["profileId"]);
  });

  it("rejects a proof for another payload and a stale proof without writing", async () => {
    const fixture = setup();
    const before = fixture.snapshot();
    const proof = await proofFor(OWNER_ID);
    await expect(
      submit(fixture, OWNER_ID, proof, { ...payload, requestId: changedRequestId }),
    ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    vi.setSystemTime(ISSUED_AT + 61_000);
    await expect(submit(fixture, OWNER_ID, proof)).rejects.toMatchObject({
      data: { code: "recent_authentication_required" },
    });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("denies an unassigned guardian and a legacy-only adult with valid proofs", async () => {
    const fixture = setup();
    const before = fixture.snapshot();
    const sibling = { ...payload, profileId: SECOND_PROFILE_ID };
    await expect(
      submit(fixture, GUARDIAN_ID, await proofFor(GUARDIAN_ID, sibling), sibling),
    ).rejects.toMatchObject({ data: { code: "profile_deletion_denied" } });
    await expect(submit(fixture, OTHER_ID, await proofFor(OTHER_ID))).rejects.toMatchObject({
      data: { code: "profile_deletion_denied" },
    });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rejects a malformed command and an unsupported deployment without writing", async () => {
    const fixture = setup();
    const before = fixture.snapshot();
    const proof = await proofFor(OWNER_ID);
    await expect(
      submit(fixture, OWNER_ID, proof, { ...payload, requestId: "invalid" }),
    ).rejects.toMatchObject({ data: { code: "profile_deletion_denied" } });
    vi.stubEnv("APP_ENV", "production");
    await expect(submit(fixture, OWNER_ID, proof)).rejects.toMatchObject({
      data: { code: "profile_deletion_unavailable" },
    });
    await expect(read(fixture)).resolves.toBeNull();
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([OWNER_ID, GUARDIAN_ID])("quarantines only the target for %s", async (actorId) => {
    const fixture = setup();
    const before = fixture.snapshot();
    const proof = await proofFor(actorId);
    await expect(submit(fixture, actorId, proof)).resolves.toEqual(quarantined);
    expect(fixture.tables.profiles).toEqual([
      { ...before.profiles[0], status: "archived", updatedAt: ISSUED_AT },
      before.profiles[1],
    ]);
    for (const table of ["families", "familyMembers", "familyProfileAssignments", "accessGrants"]) {
      expect(fixture.tables[table]).toEqual(before[table]);
    }
    expect(fixture.tables.dataRemovalRequests).toEqual([
      expect.objectContaining({
        scope: "profile",
        profileId: PROFILE_ID,
        requestedByUserId: actorId,
        status: "requested",
        requestedAt: ISSUED_AT,
      }),
    ]);
    expect(fixture.tables.profileDeletionJobs).toEqual([
      expect.objectContaining({
        schemaVersion: 1,
        environment: "test",
        familyId: FAMILY_ID,
        profileId: PROFILE_ID,
        requestedByUserId: actorId,
        deviceId: `device-${actorId}`,
        requestId: payload.requestId,
        removalRequestId: fixture.tables.dataRemovalRequests[0]._id,
        status: "queued",
        attempt: 0,
        version: 1,
        notBefore: ISSUED_AT,
        createdAt: ISSUED_AT,
        updatedAt: ISSUED_AT,
      }),
    ]);
    expect(fixture.tables.auditLogs).toEqual([
      {
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        actorUserId: actorId,
        action: "profile.deletion.quarantined",
        targetType: "profile",
        targetId: PROFILE_ID,
        createdAt: ISSUED_AT,
      },
    ]);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
    expect(fixture.storedJson()).not.toContain(proof);
    await expect(read(fixture, actorId)).resolves.toEqual(quarantined);
    await expect(read(fixture, actorId, SECOND_PROFILE_ID)).resolves.toBeNull();
  });

  it("rolls back proof consumption, archival, and job writes if quarantine cannot commit", async () => {
    const fixture = setup();
    const before = fixture.snapshot();
    const proof = await proofFor(OWNER_ID);
    const insert = fixture.db.insert;
    fixture.db.insert = async (table, value) => {
      if (table === "auditLogs") throw new Error("synthetic audit failure");
      return insert(table, value);
    };
    await expect(submit(fixture, OWNER_ID, proof)).rejects.toMatchObject({
      data: { code: "profile_deletion_unavailable" },
    });
    expect(fixture.db.calls.insert.map(({ table }) => table)).toEqual([
      "recentAuthReceipts",
      "dataRemovalRequests",
      "profileDeletionJobs",
    ]);
    expect(fixture.snapshot()).toEqual(before);
    fixture.db.insert = insert;
    await expect(submit(fixture, OWNER_ID, proof)).resolves.toEqual(quarantined);
  });

  it("rolls back quarantine if the real shutdown helper finds conflicting open calls", async () => {
    const fixture = setup();
    fixture.tables.callSessions = ["call1", "call2"].map((_id) => ({
      _id,
      environment: "test",
      familyId: FAMILY_ID,
      profileId: PROFILE_ID,
      open: true,
    }));
    const before = fixture.snapshot();
    const proof = await proofFor(OWNER_ID);
    await expect(submit(fixture, OWNER_ID, proof)).rejects.toMatchObject({
      data: { code: "profile_deletion_unavailable" },
    });
    expect(fixture.db.calls.take).toContainEqual(
      expect.objectContaining({
        table: "callSessions",
        index: "by_family_profile_open",
        limit: 2,
      }),
    );
    expect(fixture.snapshot()).toEqual(before);
  });

  it("fails closed on an existing profile removal without a matching job", async () => {
    const fixture = setup();
    fixture.tables.dataRemovalRequests = [
      {
        _id: "unbound-removal",
        profileId: PROFILE_ID,
        requestedByUserId: OWNER_ID,
        scope: "profile",
        status: "requested",
        requestedAt: ISSUED_AT,
      },
    ];
    const before = fixture.snapshot();
    await expect(submit(fixture, OWNER_ID, await proofFor(OWNER_ID))).rejects.toMatchObject({
      data: { code: "profile_deletion_unavailable" },
    });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("recovers a lost response after proof expiry and rejects sibling or changed request reuse", async () => {
    const fixture = setup();
    const proof = await proofFor(OWNER_ID);
    const sibling = { ...payload, profileId: SECOND_PROFILE_ID };
    const siblingProof = await proofFor(OWNER_ID, sibling);
    await submit(fixture, OWNER_ID, proof);
    const committed = fixture.snapshot();
    await expect(submit(fixture, OWNER_ID, siblingProof, sibling)).rejects.toMatchObject({
      data: { code: "profile_deletion_denied" },
    });
    await expect(
      submit(fixture, OWNER_ID, proof, { ...payload, requestId: changedRequestId }),
    ).rejects.toMatchObject({ data: { code: "profile_deletion_denied" } });
    vi.setSystemTime(ISSUED_AT + 61_000);
    await expect(submit(fixture, OWNER_ID, proof)).resolves.toEqual(quarantined);
    expect(fixture.snapshot()).toEqual(committed);
  });

  it("uses current receipt authority and never exposes a different actor's request key", async () => {
    const fixture = setup();
    const proof = await proofFor(GUARDIAN_ID);
    await submit(fixture, GUARDIAN_ID, proof);
    await expect(submit(fixture, OWNER_ID, await proofFor(OWNER_ID))).rejects.toMatchObject({
      data: { code: "profile_deletion_denied" },
    });
    fixture.tables.familyProfileAssignments[0].status = "revoked";
    await expect(submit(fixture, GUARDIAN_ID, proof)).rejects.toMatchObject({
      data: { code: "profile_deletion_denied" },
    });
    await expect(read(fixture, GUARDIAN_ID)).resolves.toBeNull();
    await expect(read(fixture, OWNER_ID)).resolves.toEqual(quarantined);
  });

  it("projects partial progress and rejects a receipt with a mismatched removal record", async () => {
    const fixture = setup();
    const proof = await proofFor(OWNER_ID);
    await submit(fixture, OWNER_ID, proof);
    const job = fixture.tables.profileDeletionJobs[0];
    Object.assign(job, { status: "partial", updatedAt: ISSUED_AT + 5, version: 2 });
    vi.setSystemTime(ISSUED_AT + 5);
    const partial = { status: "partial", updatedAt: ISSUED_AT + 5 };
    await expect(read(fixture)).resolves.toEqual(partial);
    await expect(submit(fixture, OWNER_ID, proof)).resolves.toEqual(partial);
    fixture.tables.dataRemovalRequests.push({
      ...fixture.tables.dataRemovalRequests[0],
      _id: "duplicate-removal",
    });
    await expect(read(fixture)).resolves.toBeNull();
    fixture.tables.dataRemovalRequests.pop();
    fixture.tables.dataRemovalRequests[0].profileId = SECOND_PROFILE_ID;
    await expect(read(fixture)).resolves.toBeNull();
    await expect(submit(fixture, OWNER_ID, proof)).rejects.toMatchObject({
      data: { code: "profile_deletion_denied" },
    });
  });
});
