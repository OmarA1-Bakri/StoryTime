import { issueRecentAuthProof } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import type { privacyExportStatusSchema } from "../../../packages/validators/src/privacyExport";
import { CALLER_SESSION, createCallFixture } from "./fixtures/callDb";
import {
  FAMILY_ID,
  GUARDIAN_ID,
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

type Target = { familyId: string; requestId: string };
type Command = Target & { recentAuthProof?: string };
type Status = z.infer<typeof privacyExportStatusSchema>;
type Handler<Args, Result> = { _handler: (ctx: TestContext, args: Args) => Promise<Result> };
const { request, status, latest } = await vi.importActual<{
  request: Handler<Command, Status>;
  status: Handler<Target, Status | null>;
  latest: Handler<{ familyId: string }, Status | null>;
}>("../../../convex/privacyExport");
const { syntheticPrivacyExportPolicy } = await vi.importActual<{
  syntheticPrivacyExportPolicy: { lifetimeMs: number; rateWindowMs: number };
}>("../../../convex/lib/privacyExportJobs");
const { recoverDue } = await vi.importActual<{
  recoverDue: Handler<Record<string, never>, null>;
}>("../../../convex/privacyExportRecovery");

const issuer = "https://synthetic.example";
const key = "synthetic-privacy-export-reverification-secret";
const action = "privacyExport:request";
const otherFamilyId = "other-family";
const otherSession = "sess_Other";
const freshSession = "sess_Fresh";
const target = { familyId: FAMILY_ID, requestId: "413698de-5e71-4342-8df1-8a38a01ffe98" };
const nextTarget = { ...target, requestId: "345e65a4-a53f-4857-b12a-eb22d27635c2" };
const queued: Status = { requestId: target.requestId, status: "queued", updatedAt: ISSUED_AT };
const denied = { data: { code: "privacy_export_denied" } };
const unavailable = { data: { code: "privacy_export_unavailable" } };
const conflict = { data: { code: "privacy_export_request_conflict" } };
const proofRequired = { data: { code: "recent_authentication_required" } };
const invalid = { data: { code: "privacy_export_request_invalid" } };

let fixture: ReturnType<typeof createCallFixture>;

async function issue(payload = target, adultId = OWNER_ID, sid = CALLER_SESSION) {
  const now = Date.now();
  const proof = await issueRecentAuthProof({
    key,
    identity: { issuer, subject: identityFor(adultId).subject, sid },
    environment: "test",
    action,
    payload,
    claims: { iat: Math.floor(now / 1_000) - 1, exp: Math.floor(now / 1_000) + 120, fva: [0, -1] },
    nowMs: now,
  });
  if (!proof) throw new Error("Could not issue synthetic export proof");
  return proof;
}

async function bindDevice(adultId: string, sid: string) {
  const binding = new TextEncoder().encode(JSON.stringify([issuer, sid]));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", binding));
  const sessionBindingHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  const deviceId = await fixture.db.insert("trustedDevices", {
    adultUserId: adultId,
    sessionBindingHash,
    environment: "test",
    status: "active",
    platform: "web",
    schemaVersion: 1,
    version: 1,
    lastSeenVersion: 1,
    createdAt: ISSUED_AT,
    lastSeenAt: ISSUED_AT,
  });
  return { deviceId, sessionBindingHash };
}

function submit(args: Command, ctx: TestContext = fixture.caller) {
  return fixture.runMutation(() => request._handler(ctx, args));
}

function read(args = target, ctx: TestContext = fixture.caller) {
  return status._handler(ctx, args);
}

async function expectDenied(command: Command, ctx = fixture.caller, failure = denied) {
  const before = fixture.snapshot();
  await expect(submit(command, ctx)).rejects.toMatchObject(failure);
  await expect(
    read({ familyId: command.familyId, requestId: command.requestId }, ctx),
  ).resolves.toBe(null);
  await expect(latest._handler(ctx, { familyId: command.familyId })).resolves.toBe(null);
  expect(fixture.snapshot()).toEqual(before);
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
  await bindDevice(GUARDIAN_ID, "sess_Phone");
  await bindDevice(OTHER_ID, otherSession);
  fixture.tables.families.push({ ...fixture.tables.families[0], _id: otherFamilyId });
  fixture.tables.familyMembers.push({
    ...membership({ id: "other-family-owner", adultUserId: OWNER_ID, role: "owner" }),
    familyId: otherFamilyId,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("authorized free privacy export ingress", () => {
  it("atomically queues a request, job and content-free audit for an owner without a paid plan", async () => {
    const proof = await issue();
    const queries = vi.spyOn(fixture.db, "query");
    await expect(read()).resolves.toBeNull();
    await expect(submit({ ...target, recentAuthProof: proof })).resolves.toEqual(queued);
    await expect(read()).resolves.toEqual(queued);

    expect(fixture.tables.privacyExportRequests).toEqual([
      {
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        ...target,
        requestKey: target.requestId,
        requestedByUserId: OWNER_ID,
        ownerMembershipId: OWNER_MEMBERSHIP_ID,
        expiresAt: ISSUED_AT + syntheticPrivacyExportPolicy.lifetimeMs,
        environment: "test",
        status: "queued",
        schemaVersion: 1,
        version: 1,
        createdAt: ISSUED_AT,
        updatedAt: ISSUED_AT,
      },
    ]);
    const persistedId = fixture.tables.privacyExportRequests[0]._id;
    expect(fixture.tables.jobs).toEqual([
      expect.objectContaining({
        kind: "PRIVACY_EXPORT",
        payload: { requestId: persistedId },
        payloadVersion: 1,
        environment: "test",
        idempotencyKey: `privacy-export:${persistedId}`,
        status: "QUEUED",
        version: 1,
        attempt: 0,
        maxAttempts: expect.any(Number),
        notBefore: ISSUED_AT,
      }),
    ]);
    expect(fixture.tables.auditLogs).toEqual([
      {
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        actorUserId: OWNER_ID,
        action: "privacy.export.queued",
        targetType: "privacyExportRequest",
        targetId: persistedId,
        createdAt: ISSUED_AT,
      },
    ]);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
    expect(fixture.storedJson()).not.toContain(proof);
    expect(queries).not.toHaveBeenCalledWith("entitlements");
    expect(fixture.tables.scheduledCallJobs).toEqual([
      expect.objectContaining({
        functionName: "privacyExportJobs:expire",
        args: { exportRequestId: persistedId },
        timestamp: ISSUED_AT + syntheticPrivacyExportPolicy.lifetimeMs,
      }),
      expect.objectContaining({
        functionName: "privacyExportJobs:claim",
        args: { jobId: fixture.tables.jobs[0]._id, version: 1 },
        timestamp: ISSUED_AT,
      }),
    ]);
  });

  it("collapses concurrent duplicate submissions and recovers from an unlocked replacement session", async () => {
    const command = { ...target, recentAuthProof: await issue() };
    await expect(Promise.all([submit(command), submit(command)])).resolves.toEqual([
      queued,
      queued,
    ]);
    const persisted = fixture.snapshot();
    vi.setSystemTime(ISSUED_AT + 61_000);
    await bindDevice(OWNER_ID, freshSession);
    const replacement = fixture.bind(OWNER_ID, freshSession);
    await expect(submit(command, replacement)).resolves.toEqual(queued);
    await expect(read(target, replacement)).resolves.toEqual(queued);
    for (const table of ["privacyExportRequests", "jobs", "auditLogs", "recentAuthReceipts"]) {
      expect(fixture.tables[table]).toEqual(persisted[table]);
      expect(fixture.tables[table]).toHaveLength(1);
    }
    expect(fixture.tables.scheduledCallJobs).toEqual(persisted.scheduledCallJobs);
  });

  describe.each(["duplicate", "cron"] as const)("legacy recovery with %s first", (first) => {
    async function seedLegacyRequest(bound = false) {
      const proof = await issue();
      await submit({ ...target, recentAuthProof: proof });
      const row = fixture.tables.privacyExportRequests[0];
      await fixture.db.patch(row._id, {
        ownerMembershipId: bound ? OWNER_MEMBERSHIP_ID : undefined,
        expiresAt: undefined,
      });
      fixture.tables.scheduledCallJobs.length = 0;
      return row._id;
    }

    async function recoverInOrder(expectDuplicate: () => Promise<unknown>) {
      const cron = () => fixture.runMutation(() => recoverDue._handler(fixture.asAdult(null), {}));
      if (first === "duplicate") {
        await expectDuplicate();
        await cron();
      } else {
        await cron();
        await expectDuplicate();
      }
    }

    async function expectReceipt(receipt: Status | null) {
      await expect(read()).resolves.toEqual(receipt);
      await expect(latest._handler(fixture.caller, { familyId: FAMILY_ID })).resolves.toEqual(
        receipt,
      );
    }

    it("recovers the unchanged owner with one job and the original deadline", async () => {
      const id = await seedLegacyRequest();
      vi.setSystemTime(ISSUED_AT + 61_000);
      const expiresAt = ISSUED_AT + syntheticPrivacyExportPolicy.lifetimeMs;
      const duplicate = () => expect(submit(target)).resolves.toEqual(queued);
      await expectReceipt(queued);
      await recoverInOrder(duplicate);
      const recovered = fixture.snapshot();
      await duplicate();
      await expectReceipt(queued);
      expect(fixture.snapshot()).toEqual(recovered);
      expect(recovered.privacyExportRequests).toEqual([
        expect.objectContaining({ ownerMembershipId: OWNER_MEMBERSHIP_ID, expiresAt, version: 2 }),
      ]);
      expect(recovered.jobs).toEqual([expect.objectContaining({ status: "QUEUED", version: 1 })]);
      expect(recovered.recentAuthReceipts).toHaveLength(1);
      expect(recovered.scheduledCallJobs).toEqual([
        expect.objectContaining({
          functionName: "privacyExportJobs:expire",
          args: { exportRequestId: id },
          timestamp: expiresAt,
        }),
        expect.objectContaining({
          functionName: "privacyExportJobs:claim",
          args: { jobId: recovered.jobs[0]._id, version: 1 },
          timestamp: Date.now(),
        }),
      ]);
    });

    it("expires at the original deadline without scheduling or consuming another proof", async () => {
      await seedLegacyRequest();
      const deadline = ISSUED_AT + syntheticPrivacyExportPolicy.lifetimeMs;
      vi.setSystemTime(deadline);
      const expired: Status = { ...queued, status: "expired", updatedAt: deadline };
      await recoverInOrder(() => expect(submit(target)).resolves.toEqual(expired));
      await expectReceipt(expired);
      expect(fixture.tables.privacyExportRequests).toEqual([
        expect.objectContaining({ status: "expired", version: 2 }),
      ]);
      expect(fixture.tables.jobs).toEqual([
        expect.objectContaining({ status: "CANCELLED", version: 2 }),
      ]);
      expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
      expect(fixture.tables.scheduledCallJobs).toEqual([]);
    });

    it.each([
      { authority: "a newer replacement", bound: false, createdAt: ISSUED_AT + 1 },
      { authority: "an equal-time replacement", bound: false, createdAt: ISSUED_AT },
      { authority: "a different bound membership", bound: true, createdAt: ISSUED_AT - 1 },
      { authority: "ambiguous owner memberships", bound: false, createdAt: ISSUED_AT - 1 },
    ])("hides the receipt with $authority", async ({ bound, createdAt, authority }) => {
      await seedLegacyRequest(bound);
      vi.setSystemTime(ISSUED_AT + 61_000);
      const ambiguous = authority === "ambiguous owner memberships";
      if (!ambiguous) await fixture.db.delete(OWNER_MEMBERSHIP_ID);
      fixture.tables.familyMembers.push({
        ...membership({ id: "replacement-owner", adultUserId: OWNER_ID, role: "owner" }),
        createdAt,
      });

      const duplicate = () => expectDenied(target, fixture.caller, ambiguous ? denied : conflict);
      await expectReceipt(null);
      await recoverInOrder(duplicate);
      await duplicate();
      expect(fixture.tables.privacyExportRequests).toEqual([
        expect.objectContaining({ status: "failed", version: 2 }),
      ]);
      expect(fixture.tables.privacyExportRequests[0].ownerMembershipId).toBe(
        bound ? OWNER_MEMBERSHIP_ID : undefined,
      );
      expect(fixture.tables.jobs).toEqual([
        expect.objectContaining({ status: "CANCELLED", version: 2 }),
      ]);
      expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
      expect(fixture.tables.scheduledCallJobs).toEqual([]);
    });
  });

  it("rate-limits distinct requests across owned families and preserves duplicate recovery", async () => {
    const third = {
      familyId: otherFamilyId,
      requestId: "345e65a4-a53f-4857-b12a-eb22d27635c3",
    };
    const fourth = { ...target, requestId: "345e65a4-a53f-4857-b12a-eb22d27635c4" };
    for (const [index, args] of [target, nextTarget, third].entries()) {
      vi.setSystemTime(ISSUED_AT + index);
      await submit({ ...args, recentAuthProof: await issue(args) });
    }
    const before = fixture.snapshot();
    await expect(submit({ ...fourth, recentAuthProof: await issue(fourth) })).rejects.toMatchObject(
      {
        data: { code: "privacy_export_rate_limited" },
      },
    );
    await expect(submit(target)).resolves.toEqual(queued);
    expect(fixture.snapshot()).toEqual(before);
    await expect(latest._handler(fixture.caller, { familyId: target.familyId })).resolves.toEqual({
      requestId: nextTarget.requestId,
      status: "queued",
      updatedAt: ISSUED_AT + 1,
    });
    await expect(latest._handler(fixture.caller, { familyId: otherFamilyId })).resolves.toEqual({
      requestId: third.requestId,
      status: "queued",
      updatedAt: ISSUED_AT + 2,
    });
    vi.setSystemTime(ISSUED_AT + syntheticPrivacyExportPolicy.rateWindowMs);
    await expect(submit({ ...fourth, recentAuthProof: await issue(fourth) })).resolves.toEqual({
      requestId: fourth.requestId,
      status: "queued",
      updatedAt: Date.now(),
    });
  });

  it("rejects reuse of a UUID for a different owned family and hides its status", async () => {
    await submit({ ...target, recentAuthProof: await issue() });
    const changed = { ...target, familyId: otherFamilyId };
    const before = fixture.snapshot();
    await expect(
      submit({ ...changed, recentAuthProof: await issue(changed) }),
    ).rejects.toMatchObject(conflict);
    await expect(read(changed)).resolves.toBeNull();
    expect(fixture.snapshot()).toEqual(before);
  });

  it("treats UUID case variants as the same request after exact proof binding", async () => {
    const uppercase = { ...target, requestId: target.requestId.toUpperCase() };
    const proof = await issue(uppercase);
    await expect(submit({ ...target, recentAuthProof: proof })).rejects.toMatchObject(
      proofRequired,
    );
    const receipt = { ...queued, requestId: uppercase.requestId };
    await expect(submit({ ...uppercase, recentAuthProof: proof })).resolves.toEqual(receipt);
    const before = fixture.snapshot();
    await expect(submit({ ...target, recentAuthProof: await issue() })).resolves.toEqual(receipt);
    await expect(read()).resolves.toEqual(receipt);
    expect(fixture.snapshot()).toEqual(before);
  });

  it("requires a nonempty, unexpired proof bound to the exact target and verified session", async () => {
    const correctProof = await issue();
    const wrongFamily = await issue({ ...target, familyId: otherFamilyId });
    const wrongSession = await issue(target, OWNER_ID, freshSession);
    const claimsOnly = fixture.asAdult(OWNER_ID, {
      issuer,
      sid: CALLER_SESSION,
      storytime_reauthenticated_at: ISSUED_AT,
    });
    const before = fixture.snapshot();
    await expect(submit(target, claimsOnly)).rejects.toMatchObject(proofRequired);
    for (const recentAuthProof of ["", "invalid", wrongFamily, wrongSession]) {
      await expect(submit({ ...target, recentAuthProof }, claimsOnly)).rejects.toMatchObject(
        proofRequired,
      );
    }
    await expect(submit({ ...nextTarget, recentAuthProof: correctProof })).rejects.toMatchObject(
      proofRequired,
    );
    vi.setSystemTime(ISSUED_AT + 61_000);
    await expect(submit({ ...target, recentAuthProof: correctProof })).rejects.toMatchObject(
      proofRequired,
    );
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rejects a malformed request ID and hides malformed lookups", async () => {
    const before = fixture.snapshot();
    const malformed = { ...target, requestId: "not-a-uuid" };
    await expect(submit({ ...malformed, recentAuthProof: await issue() })).rejects.toMatchObject(
      invalid,
    );
    await expect(read(malformed)).resolves.toBeNull();
    expect(fixture.snapshot()).toEqual(before);
  });

  it("denies a guardian, a different family owner, an unbound session and a signed-out caller", async () => {
    const proof = await issue();
    await submit({ ...target, recentAuthProof: proof });
    const ownerOfAnother = fixture.bind(OTHER_ID, otherSession);
    await fixture.db.patch(otherFamilyId, { ownerUserId: OTHER_ID });
    await fixture.db.patch("other-family-owner", { adultUserId: OTHER_ID });
    for (const ctx of [
      fixture.recipient,
      ownerOfAnother,
      fixture.bind(OWNER_ID, "sess_Unbound"),
      fixture.asAdult(null),
    ]) {
      await expectDenied({ ...target, recentAuthProof: proof }, ctx);
    }
  });

  it.each(["family deletion", "account deletion", "membership revocation", "child-mode lock"])(
    "denies new requests and recovery after %s",
    async (authorityLoss) => {
      const command = { ...target, recentAuthProof: await issue() };
      await submit(command);
      if (authorityLoss === "family deletion") {
        await fixture.db.patch(FAMILY_ID, { status: "deleting" });
      } else if (authorityLoss === "account deletion") {
        await fixture.db.insert("dataRemovalRequests", {
          requestedByUserId: OWNER_ID,
          scope: "account",
          status: "requested",
          requestedAt: ISSUED_AT,
        });
      } else if (authorityLoss === "membership revocation") {
        await fixture.db.patch(OWNER_MEMBERSHIP_ID, { status: "revoked" });
      } else {
        const device = fixture.tables.trustedDevices[0];
        await fixture.db.insert("childModeLocks", {
          sessionHash: device.sessionBindingHash,
          userId: OWNER_ID,
          deviceId: device._id,
          callId: "call-synthetic",
          requestId: target.requestId,
          handedOffAt: ISSUED_AT,
          revision: 1,
        });
      }
      await expectDenied(command);
      await expectDenied({ ...nextTarget, recentAuthProof: await issue(nextTarget) });
    },
  );

  it("fails closed before accessing stored requests in production", async () => {
    const command = { ...target, recentAuthProof: await issue() };
    await submit(command);
    const queries = vi.spyOn(fixture.db, "query");
    vi.stubEnv("APP_ENV", "production");
    await expectDenied(command, fixture.caller, unavailable);
    await expectDenied(
      { ...nextTarget, recentAuthProof: command.recentAuthProof },
      fixture.caller,
      unavailable,
    );
    expect(queries).not.toHaveBeenCalled();
  });

  it("requires explicit synthetic policy before accessing authority or request data", async () => {
    const command = { ...target, recentAuthProof: await issue() };
    await submit(command);
    const queries = vi.spyOn(fixture.db, "query");
    vi.stubEnv("STORYTIME_PRIVACY_EXPORT_POLICY", "");
    await expectDenied(command, fixture.caller, unavailable);
    expect(queries).not.toHaveBeenCalled();
  });

  it.each(["jobs", "auditLogs", "scheduledCallJobs"])(
    "rolls back request and proof when %s fails",
    async (table) => {
      const command = { ...target, recentAuthProof: await issue() };
      const before = fixture.snapshot();
      const insert = fixture.db.insert;
      const failure = vi.spyOn(fixture.db, "insert").mockImplementation((name, value) => {
        if (name === table) throw new Error("synthetic write failure");
        return insert(name, value);
      });
      await expect(submit(command)).rejects.toThrow("synthetic write failure");
      expect(fixture.snapshot()).toEqual(before);
      await expect(read()).resolves.toBeNull();
      failure.mockRestore();
      await expect(submit(command)).resolves.toEqual(queued);
      await expect(read()).resolves.toEqual(queued);
    },
  );
});
