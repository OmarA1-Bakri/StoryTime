import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  ISSUED_AT,
  OTHER_ID,
  OWNER_ID,
  OWNER_MEMBERSHIP_ID,
  identityFor,
  membership,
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

type Handler<Args> = { _handler: (ctx: TestContext, args: Args) => Promise<unknown> };
type Target = { familyId: string; requestId: string };
type Command = Target & { recentAuthProof?: string };
type JobFence = { jobId: string; version: number };
const { request } = await vi.importActual<{ request: Handler<Command> }>(
  "../../../convex/privacyExport",
);
const { download } = await vi.importActual<{
  download: Handler<Command> & {
    isPublic: boolean;
    isMutation: boolean;
    exportArgs: () => string;
    exportReturns: () => string;
  };
}>("../../../convex/privacyExportDelivery");
const jobs = await vi.importActual<
  Record<"claim" | "heartbeat" | "publish", Handler<JobFence>> & {
    expire: Handler<{ exportRequestId: string }>;
  }
>("../../../convex/privacyExportJobs");

const issuer = "https://synthetic.example";
const key = "synthetic-privacy-export-delivery-test-key";
const action = "privacyExportDelivery:download";
const target = { familyId: FAMILY_ID, requestId: "413698de-5e71-4342-8df1-8a38a01ffe98" };
const otherFamily = "other-family";
const otherOwnerSession = "sess_OtherOwner";
const auditAction = "privacy.export.access_authorized";
const denied = { data: { code: "privacy_export_denied" } };
const unavailable = { data: { code: "privacy_export_unavailable" } };
const authRequired = { data: { code: "recent_authentication_required" } };

let fixture: ReturnType<typeof createCallFixture>;

async function issue(
  payload = target,
  proofAction: RecentAuthAction = action,
  adultId = OWNER_ID,
  sid = CALLER_SESSION,
) {
  const nowMs = Date.now();
  const nowSeconds = Math.floor(nowMs / 1000);
  const proof = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: identityFor(adultId).subject, sid },
    environment: "test",
    action: proofAction,
    payload,
    claims: { iat: nowSeconds - 1, exp: nowSeconds + 120, fva: [0, -1] },
    nowMs,
  });
  if (!proof) throw new Error("Could not issue synthetic export proof");
  return proof;
}

async function bindDevice(adultUserId: string, sid: string) {
  const binding = new TextEncoder().encode(JSON.stringify([issuer, sid]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", binding));
  return fixture.db.insert("trustedDevices", {
    adultUserId,
    sessionBindingHash: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(""),
    environment: "test",
    status: "active",
    platform: "web",
    schemaVersion: 1,
    version: 1,
    lastSeenVersion: 1,
    createdAt: ISSUED_AT,
    lastSeenAt: ISSUED_AT,
  });
}

async function queue() {
  const recentAuthProof = await issue(target, "privacyExport:request");
  await fixture.runMutation(() => request._handler(fixture.caller, { ...target, recentAuthProof }));
}

async function publish() {
  for (const phase of ["claim", "heartbeat", "publish"] as const) {
    const delivery = fixture.tables.scheduledCallJobs.find(
      (row) => row.functionName === `privacyExportJobs:${phase}`,
    );
    if (!delivery) throw new Error(`Missing synthetic ${phase} delivery`);
    vi.setSystemTime(Number(delivery.timestamp));
    await fixture.runMutation(() =>
      jobs[phase]._handler(fixture.asAdult(null), delivery.args as JobFence),
    );
  }
  expect(fixture.tables.privacyExportRequests[0].status).toBe("ready");
}

function retrieve(command: Command, ctx = fixture.caller) {
  return fixture.runMutation(() => download._handler(ctx, command));
}

function accessAudits() {
  return fixture.tables.auditLogs.filter((row) => row.action === auditAction);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "synthetic_v1");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  fixture = createCallFixture();
  fixture.tables.entitlements = [];
  await bindDevice(OWNER_ID, CALLER_SESSION);
  await bindDevice(OTHER_ID, otherOwnerSession);
  await fixture.db.patch(FAMILY_ID, { name: "synthetic-private-family-canary" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("scoped privacy export delivery", () => {
  it("registers the public mutation with exact arguments and a strict snapshot return", () => {
    expect(download.isMutation).toBe(true);
    expect(download.isPublic).toBe(true);
    expect(JSON.parse(download.exportArgs())).toMatchObject({
      value: {
        familyId: { fieldType: { type: "id", tableName: "families" }, optional: false },
        requestId: { fieldType: { type: "string" }, optional: false },
        recentAuthProof: { fieldType: { type: "string" }, optional: false },
      },
    });
    expect(Object.keys(JSON.parse(download.exportArgs()).value).sort()).toEqual([
      "familyId",
      "recentAuthProof",
      "requestId",
    ]);
    const result = JSON.parse(download.exportReturns());
    expect(Object.keys(result.value).sort()).toEqual([
      "ownerMembership",
      "policy",
      "requestedAt",
      "schemaVersion",
    ]);
    expect(Object.keys(result.value.ownerMembership.fieldType.value).sort()).toEqual([
      "createdAt",
      "role",
    ]);
  });

  it("releases only the scheduled allowlist and authorizes concurrent reuse exactly once", async () => {
    await queue();
    await publish();
    const before = fixture.snapshot();
    const queries = vi.spyOn(fixture.db, "query");
    const recentAuthProof = await issue();
    const command = { ...target, recentAuthProof };
    const result = await Promise.allSettled([retrieve(command), retrieve(command)]);
    expect(result).toEqual([
      {
        status: "fulfilled",
        value: {
          schemaVersion: 1,
          policy: "synthetic_v1",
          requestedAt: ISSUED_AT,
          ownerMembership: {
            role: "owner",
            createdAt: fixture.tables.familyMembers[0].createdAt,
          },
        },
      },
      { status: "rejected", reason: expect.objectContaining(authRequired) },
    ]);
    expect(accessAudits()).toEqual([
      {
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        action: auditAction,
        actorUserId: OWNER_ID,
        targetType: "privacyExportArchive",
        targetId: fixture.tables.privacyExportArchives[0]._id,
        createdAt: ISSUED_AT,
      },
    ]);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(2);
    expect(fixture.storedJson()).not.toContain(recentAuthProof);
    expect(queries).not.toHaveBeenCalledWith("entitlements");
    for (const table of ["privacyExportRequests", "privacyExportArchives", "jobs"]) {
      expect(fixture.tables[table]).toEqual(before[table]);
    }
    await expect(retrieve({ ...target, recentAuthProof: await issue() })).resolves.toEqual(
      fixture.tables.privacyExportArchives[0].snapshot,
    );
  });

  it("rejects missing, expired and differently bound proofs even with a fresh legacy claim", async () => {
    await queue();
    await publish();
    const claimsOnly = fixture.asAdult(OWNER_ID, {
      issuer,
      sid: CALLER_SESSION,
      storytime_reauthenticated_at: ISSUED_AT,
    });
    const before = fixture.snapshot();
    const stale = await issue();
    const wrongAction = await issue(target, "privacyExport:request");
    const wrongTarget = await issue({ ...target, requestId: target.requestId.toUpperCase() });
    const wrongSession = await issue(target, action, OWNER_ID, "sess_Different");
    await expect(retrieve(target, claimsOnly)).rejects.toMatchObject(authRequired);
    for (const recentAuthProof of ["", wrongAction, wrongTarget, wrongSession]) {
      await expect(retrieve({ ...target, recentAuthProof }, claimsOnly)).rejects.toMatchObject(
        authRequired,
      );
    }
    vi.setSystemTime(ISSUED_AT + 61_000);
    await expect(retrieve({ ...target, recentAuthProof: stale }, claimsOnly)).rejects.toMatchObject(
      authRequired,
    );
    expect(fixture.snapshot()).toEqual(before);
  });

  it("denies cross-family lookup and limits delivery to the original requester", async () => {
    await queue();
    await publish();
    fixture.tables.families.push({ ...fixture.tables.families[0], _id: otherFamily });
    fixture.tables.familyMembers.push({
      ...membership({ id: "other-family-owner", adultUserId: OWNER_ID, role: "owner" }),
      familyId: otherFamily,
    });
    const crossFamily = { ...target, familyId: otherFamily };
    await expect(
      retrieve({ ...crossFamily, recentAuthProof: await issue(crossFamily) }),
    ).rejects.toMatchObject(denied);

    await fixture.db.patch(FAMILY_ID, { ownerUserId: OTHER_ID });
    await fixture.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
    await expect(retrieve({ ...target, recentAuthProof: await issue() })).rejects.toMatchObject(
      denied,
    );
    fixture.tables.familyMembers.push(
      membership({ id: "replacement-owner", adultUserId: OTHER_ID, role: "owner" }),
    );
    const replacementProof = await issue(target, action, OTHER_ID, otherOwnerSession);
    await expect(
      retrieve(
        { ...target, recentAuthProof: replacementProof },
        fixture.bind(OTHER_ID, otherOwnerSession),
      ),
    ).rejects.toMatchObject(denied);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
    expect(accessAudits()).toEqual([]);
  });

  it.each(["child lock", "owner revocation", "family deletion", "account deletion"])(
    "denies delivery after %s even with a previously issued proof",
    async (authorityLoss) => {
      await queue();
      await publish();
      const recentAuthProof = await issue();
      if (authorityLoss === "child lock") {
        const device = fixture.tables.trustedDevices[0];
        await fixture.db.insert("childModeLocks", {
          sessionHash: device.sessionBindingHash,
          userId: OWNER_ID,
          deviceId: device._id,
          callId: "synthetic-call",
          requestId: target.requestId,
          handedOffAt: ISSUED_AT,
          revision: 1,
        });
      } else if (authorityLoss === "owner revocation") {
        await fixture.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
      } else if (authorityLoss === "family deletion") {
        await fixture.db.patch(FAMILY_ID, { status: "deleting" });
      } else {
        await fixture.db.insert("dataRemovalRequests", {
          requestedByUserId: OWNER_ID,
          scope: "account",
          status: "requested",
          requestedAt: ISSUED_AT,
        });
      }
      const before = fixture.snapshot();
      const queries = vi.spyOn(fixture.db, "query");
      await expect(retrieve({ ...target, recentAuthProof })).rejects.toMatchObject(denied);
      expect(queries).not.toHaveBeenCalledWith("privacyExportArchives");
      expect(fixture.snapshot()).toEqual(before);
    },
  );

  it("denies a queued request and the exact expiry boundary before scheduled archive cleanup", async () => {
    await queue();
    const early = { ...target, recentAuthProof: await issue() };
    await expect(retrieve(early)).rejects.toMatchObject(unavailable);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
    await publish();
    const stored = fixture.tables.privacyExportRequests[0];
    const expiresAt = Number(stored.expiresAt);
    vi.setSystemTime(expiresAt - 1);
    await expect(retrieve({ ...target, recentAuthProof: await issue() })).resolves.toEqual(
      fixture.tables.privacyExportArchives[0].snapshot,
    );

    vi.setSystemTime(expiresAt);
    const atExpiry = { ...target, recentAuthProof: await issue() };
    const before = fixture.snapshot();
    await expect(retrieve(atExpiry)).rejects.toMatchObject(unavailable);
    expect(fixture.snapshot()).toEqual(before);
    expect(fixture.tables.privacyExportArchives).toHaveLength(1);
    await fixture.runMutation(() =>
      jobs.expire._handler(fixture.asAdult(null), { exportRequestId: stored._id }),
    );
    expect(fixture.tables.privacyExportArchives).toEqual([]);
    await expect(retrieve(atExpiry)).rejects.toMatchObject(unavailable);
    expect(accessAudits()).toHaveLength(1);
  });

  it("rejects archive corruption and keeps proof and access audit uncommitted", async () => {
    await queue();
    await publish();
    const archive = fixture.tables.privacyExportArchives[0];
    const snapshot = archive.snapshot as Record<string, unknown>;
    const command = { ...target, recentAuthProof: await issue() };
    await fixture.db.patch(archive._id, { expiresAt: Number(archive.expiresAt) + 1 });
    await expect(retrieve(command)).rejects.toMatchObject(unavailable);
    await fixture.db.patch(archive._id, {
      expiresAt: fixture.tables.privacyExportRequests[0].expiresAt,
      snapshot: { ...snapshot, internal: "synthetic-private-canary" },
    });
    await expect(retrieve(command)).rejects.toMatchObject(unavailable);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
    expect(accessAudits()).toEqual([]);
  });

  it("limits successful deliveries per archive and rolls back the denied proof", async () => {
    await queue();
    await publish();
    for (let access = 0; access < 3; access += 1) {
      await expect(retrieve({ ...target, recentAuthProof: await issue() })).resolves.toEqual(
        fixture.tables.privacyExportArchives[0].snapshot,
      );
    }
    const before = fixture.snapshot();
    await expect(retrieve({ ...target, recentAuthProof: await issue() })).rejects.toMatchObject({
      data: { code: "privacy_export_rate_limited" },
    });
    expect(accessAudits()).toHaveLength(3);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(4);
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rolls back both proof and audit if the audit write fails and permits the same proof to retry", async () => {
    await queue();
    await publish();
    const command = { ...target, recentAuthProof: await issue() };
    const before = fixture.snapshot();
    const insert = fixture.db.insert;
    const failure = vi.spyOn(fixture.db, "insert").mockImplementation(async (table, row) => {
      const id = await insert(table, row);
      if (table === "auditLogs" && row.action === auditAction) {
        throw new Error("synthetic internal audit failure");
      }
      return id;
    });
    await expect(retrieve(command)).rejects.toMatchObject(unavailable);
    expect(fixture.snapshot()).toEqual(before);
    expect(failure).toHaveBeenCalledWith("recentAuthReceipts", expect.any(Object));
    expect(failure).toHaveBeenCalledWith(
      "auditLogs",
      expect.objectContaining({ action: auditAction }),
    );
    failure.mockRestore();
    await expect(retrieve(command)).resolves.toEqual(
      fixture.tables.privacyExportArchives[0].snapshot,
    );
    expect(accessAudits()).toHaveLength(1);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(2);
  });

  it.each(["production", "missing policy"])(
    "fails closed in %s without database access",
    async (mode) => {
      await queue();
      await publish();
      const command = { ...target, recentAuthProof: await issue() };
      if (mode === "production") vi.stubEnv("APP_ENV", "production");
      else vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "");
      const queries = vi.spyOn(fixture.db, "query");
      await expect(retrieve(command)).rejects.toMatchObject(unavailable);
      expect(queries).not.toHaveBeenCalled();
      expect(accessAudits()).toEqual([]);
    },
  );
});
