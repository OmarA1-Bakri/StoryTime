import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { betaContext, GRANT_END, loadBetaHandlers } from "./fixtures/betaGrants";
import { createCallFixture } from "./fixtures/callDb";
import { FAMILY_ID, ISSUED_AT, OTHER_ID, OWNER_ID } from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => ({
  internalMutation: (await vi.importActual<typeof import("convex/server")>("convex/server"))
    .internalMutationGeneric,
}));

const handlers = await loadBetaHandlers();
const issueArgs = {
  operationId: "grant-issue-001",
  ownerUserId: OWNER_ID,
  familyId: FAMILY_ID,
  environment: "test",
  credits: 1,
  storageLimitBytes: 1_000_000,
  expiresAt: GRANT_END,
};

let fixture: ReturnType<typeof createCallFixture>;
beforeEach(() => {
  fixture = createCallFixture();
  vi.stubEnv("APP_ENV", "test");
  vi.spyOn(Date, "now").mockReturnValue(ISSUED_AT);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function command(handler: keyof typeof handlers, args: Record<string, unknown>) {
  return fixture.runMutation(() => handlers[handler]._handler(betaContext(fixture.db), args));
}

async function issued() {
  const result = await command("issue", issueArgs);
  expect(result).toMatchObject({ version: 1, status: "active" });
  return result!.grantId;
}

describe("household beta grant commands", () => {
  it("rolls back a grant, its receipt and scheduled expiry if the audit write fails", async () => {
    const before = fixture.snapshot();
    fixture.failNextAudit();
    await expect(command("issue", issueArgs)).rejects.toThrow("synthetic audit write failure");
    expect(fixture.snapshot()).toEqual(before);
    await issued();
    expect(fixture.tables.scheduledBetaJobs).toHaveLength(1);
    expect(fixture.tables.betaGrantOperations).toHaveLength(1);
  });

  it("replays a durable original response and refuses conflicting payloads", async () => {
    const [first, retry] = await Promise.all([
      command("issue", issueArgs),
      command("issue", issueArgs),
    ]);
    expect(first).toMatchObject({ version: 1, status: "active" });
    expect(retry).toEqual(first);
    expect(await command("issue", { ...issueArgs, credits: 2 })).toBeNull();
    expect(await command("issue", { ...issueArgs, operationId: "grant-issue-002" })).toBeNull();
    expect(fixture.tables.betaGrants).toHaveLength(1);
    expect(fixture.tables.betaGrantOperations).toHaveLength(1);
    expect(fixture.tables.scheduledBetaJobs).toHaveLength(1);
    expect(fixture.tables.auditLogs).toHaveLength(1);
  });

  it("extends the same grant and makes earlier expiry jobs stale", async () => {
    const grantId = await issued();
    const extend = {
      ...issueArgs,
      grantId,
      operationId: "grant-extend-001",
      expectedVersion: 1,
      expiresAt: GRANT_END + 60_000,
    };
    const result = await command("extend", extend);
    expect(result).toEqual({ grantId, version: 2, status: "active" });
    expect(await command("extend", { ...extend, operationId: "grant-extend-002" })).toBeNull();
    expect(
      await command("expire", fixture.tables.scheduledBetaJobs[1].args as Record<string, unknown>),
    ).toBeNull();
    vi.mocked(Date.now).mockReturnValue(GRANT_END);
    expect(
      await command("expire", fixture.tables.scheduledBetaJobs[0].args as Record<string, unknown>),
    ).toBeNull();
    vi.mocked(Date.now).mockReturnValue(extend.expiresAt);
    const expiry = fixture.tables.scheduledBetaJobs[1].args as Record<string, unknown>;
    const expired = await command("expire", expiry);
    expect(expired).toEqual({ grantId, version: 3, status: "expired" });
    expect(await command("expire", expiry)).toEqual(expired);
    expect(await command("extend", extend)).toEqual(result);
    expect(await command("extend", { ...extend, operationId: "grant-extend-003" })).toBeNull();
    expect(fixture.tables.betaGrants).toHaveLength(1);
    expect(fixture.tables.auditLogs).toHaveLength(3);
  });

  it("refuses owner, environment and malformed or stale commands without writing", async () => {
    expect(await command("issue", { ...issueArgs, ownerUserId: OTHER_ID })).toBeNull();
    expect(await command("issue", { ...issueArgs, environment: "development" })).toBeNull();
    expect(await command("issue", { ...issueArgs, credits: 1.5 })).toBeNull();
    expect(await command("issue", { ...issueArgs, expiresAt: ISSUED_AT })).toBeNull();
    vi.stubEnv("APP_ENV", "production");
    expect(await command("issue", issueArgs)).toBeNull();
    expect(fixture.tables.betaGrants ?? []).toHaveLength(0);
    expect(fixture.tables.auditLogs ?? []).toHaveLength(0);
  });

  it("revokes by exact scope and version and never affects a replacement", async () => {
    const grantId = await issued();
    const revoke = { ...issueArgs, grantId, expectedVersion: 1, operationId: "grant-revoke-001" };
    expect(await command("revoke", { ...revoke, expectedVersion: 2 })).toBeNull();
    expect(await command("revoke", { ...revoke, familyId: "other-family" })).toBeNull();
    const revoked = await command("revoke", revoke);
    expect(revoked).toEqual({ grantId, version: 2, status: "revoked" });
    const replacement = await command("issue", { ...issueArgs, operationId: "grant-issue-003" });
    expect(replacement?.grantId).not.toEqual(grantId);
    expect(await command("revoke", revoke)).toEqual(revoked);
    expect(await command("revoke", { ...revoke, operationId: "grant-revoke-002" })).toBeNull();
    expect(fixture.tables.betaGrants[1]).toMatchObject({ status: "active", version: 1 });
  });
});
