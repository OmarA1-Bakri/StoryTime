import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  auditRows,
  createInvitationFixture,
  DISABLED_ID,
  FAMILY_ID,
  GUARDIAN_ID,
  GUARDIAN_MEMBERSHIP_ID,
  identityFor,
  INVITATION_EXPIRES_AT,
  INVITED_ID,
  invitationRows,
  ISSUED_AT,
  OWNER_ID,
  PROFILE_ID,
  SECOND_PROFILE_ID,
  STRANGER_ID,
  type Fixture,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Payload = Record<string, unknown>;
type Handler<Result> = {
  _handler: (ctx: TestContext, args: Payload) => Promise<Result>;
  exportArgs: () => string;
};
type Receipt = {
  action: RecentAuthAction;
  invitationId: string;
  requestId: string;
  status: "pending" | "revoked";
  version: number;
  expiresAt?: number;
  replacedInvitationId?: string;
};
type Mutation = Handler<Receipt & { token?: string }>;

const {
  createInvitation,
  createInvite,
  revokeInvitation,
  revokeInvite,
  resendInvitation,
  resendInvite,
  commandStatus,
} = await vi.importActual<{
  createInvitation: Mutation;
  createInvite: Mutation;
  revokeInvitation: Mutation;
  revokeInvite: Mutation;
  resendInvitation: Mutation;
  resendInvite: Mutation;
  commandStatus: Handler<Receipt | null>;
}>("../../../convex/invitations");
const legacy = await vi.importActual<{ createInvite: Mutation }>("../../../convex/profileInvites");

const createAction = "invitations:createInvitation";
const revokeAction = "invitations:revokeInvitation";
const resendAction = "invitations:resendInvitation";
const issuer = "https://invitation-proof.example";
const secret = "synthetic-invitation-proof-secret-at-least-32-bytes";
const sid = "sess_invitation";
const claims = { issuer, sid, storytime_reauthenticated_at: ISSUED_AT };
const createPayload = {
  profileId: PROFILE_ID,
  invitedUserId: INVITED_ID,
  requestId: "ac904cbb-6fba-490f-8a55-a63f2e5ec25d",
};
const manageRequest = "20fc9cc0-3d86-4771-a12b-a664c538bab1";

async function sign(action: RecentAuthAction, payload: Payload, actor = OWNER_ID) {
  const issuedAt = Math.floor(Date.now() / 1000);
  const proof = await issueRecentAuthProof({
    key: secret,
    identity: { issuer, sid, subject: identityFor(actor).subject },
    environment: "test",
    action,
    payload,
    claims: { fva: [0, -1], iat: issuedAt - 1, exp: issuedAt + 120 },
    nowMs: Date.now(),
  });
  if (!proof) throw new Error("Expected a synthetic proof");
  return proof;
}

function commit(fixture: Fixture, handler: Mutation, args: Payload, actor = OWNER_ID) {
  return fixture.runMutation(() => handler._handler(fixture.asAdult(actor, claims), args));
}

async function issue(fixture: Fixture, actor = OWNER_ID) {
  const recentAuthProof = await sign(createAction, createPayload, actor);
  return commit(fixture, createInvitation, { ...createPayload, recentAuthProof }, actor);
}

function status(
  fixture: Fixture,
  requestId = createPayload.requestId,
  actor = OWNER_ID,
  familyId = FAMILY_ID,
) {
  return commandStatus._handler(fixture.asAdult(actor, claims), { familyId, requestId });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(ISSUED_AT);
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
  vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.reject(new Error("Network disabled"))),
  );
  let nonce = 0;
  vi.spyOn(crypto, "getRandomValues").mockImplementation((bytes) => {
    if (bytes instanceof Uint8Array) bytes.fill(++nonce);
    return bytes;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("invitation command authorization and recovery", () => {
  it("registers required proof, request ID, and management versions on every alias", () => {
    for (const handler of [createInvitation, createInvite, legacy.createInvite]) {
      expect(JSON.parse(handler.exportArgs())).toMatchObject({
        value: {
          recentAuthProof: { optional: false },
          requestId: { optional: false },
        },
      });
    }
    for (const handler of [revokeInvitation, revokeInvite, resendInvitation, resendInvite]) {
      expect(JSON.parse(handler.exportArgs())).toMatchObject({
        value: {
          expectedVersion: { optional: false },
          recentAuthProof: { optional: false },
          requestId: { optional: false },
        },
      });
    }
  });

  it("recovers a commit through status and legacy create without replaying delivery secrets", async () => {
    const fixture = createInvitationFixture();
    await expect(status(fixture)).resolves.toBeNull();
    const initialProof = await sign(createAction, createPayload);
    const issued = await commit(fixture, createInvite, {
      ...createPayload,
      recentAuthProof: initialProof,
    });
    const receipt = {
      requestId: createPayload.requestId,
      action: createAction,
      invitationId: issued.invitationId,
      status: "pending",
      version: 1,
      expiresAt: INVITATION_EXPIRES_AT,
    };
    expect(issued).toEqual({ ...receipt, token: expect.stringMatching(/^[0-9a-f]{64}$/) });
    await expect(status(fixture)).resolves.toEqual(receipt);
    await expect(status(fixture, createPayload.requestId, GUARDIAN_ID)).resolves.toBeNull();
    await expect(
      status(fixture, createPayload.requestId, OWNER_ID, "other-family"),
    ).resolves.toBeNull();
    await expect(
      commit(fixture, legacy.createInvite, { ...createPayload, recentAuthProof: initialProof }),
    ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    await expect(
      commit(fixture, legacy.createInvite, {
        ...createPayload,
        recentAuthProof: await sign(createAction, createPayload),
      }),
    ).resolves.toEqual(receipt);
    expect(invitationRows(fixture)).toHaveLength(1);
    expect(auditRows(fixture)).toHaveLength(1);
    expect(fixture.tables.invitationCommandReceipts).toHaveLength(1);
    expect(fixture.tables.recentAuthReceipts).toHaveLength(2);
    const storedReceipts = JSON.stringify(fixture.tables.invitationCommandReceipts);
    expect(storedReceipts).not.toContain(issued.token!);
    expect(storedReceipts).not.toContain(initialProof);
    expect(storedReceipts).not.toContain(invitationRows(fixture)[0].tokenHash);
  });

  it("serializes duplicate requests with distinct proofs and issues only one token", async () => {
    const fixture = createInvitationFixture();
    const proofOne = await sign(createAction, createPayload);
    const proofTwo = await sign(createAction, createPayload);
    const [issued, duplicate] = await Promise.all([
      commit(fixture, legacy.createInvite, { ...createPayload, recentAuthProof: proofOne }),
      commit(fixture, createInvitation, { ...createPayload, recentAuthProof: proofTwo }),
    ]);
    const { token, ...receipt } = issued;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(duplicate).toEqual(receipt);
    expect(invitationRows(fixture)).toHaveLength(1);
    expect(auditRows(fixture)).toHaveLength(1);
  });

  it.each([
    ["changed profile", { profileId: SECOND_PROFILE_ID }],
    ["changed recipient", { invitedUserId: STRANGER_ID }],
  ])("rejects a fresh proof for a request with %s", async (_name, change) => {
    const fixture = createInvitationFixture();
    await issue(fixture);
    const payload = { ...createPayload, ...change };
    const recentAuthProof = await sign(createAction, payload);
    const before = fixture.snapshot();
    await expect(
      commit(fixture, createInvite, { ...payload, recentAuthProof }),
    ).rejects.toMatchObject({ data: { code: "invitation_request_conflict" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([
    [revokeAction, revokeInvitation, revokeInvite, "revoked", 2, 2],
    [resendAction, resendInvitation, resendInvite, "pending", 1, 3],
  ] as const)(
    "commits and recovers %s with its original outcome and one transition",
    async (action, handler, alias, nextStatus, version, audits) => {
      const fixture = createInvitationFixture();
      const original = await issue(fixture, GUARDIAN_ID);
      const payload = {
        invitationId: original.invitationId,
        expectedVersion: 1,
        requestId: manageRequest,
      };
      const result = await commit(
        fixture,
        handler,
        { ...payload, recentAuthProof: await sign(action, payload, GUARDIAN_ID) },
        GUARDIAN_ID,
      );
      expect(result).toMatchObject({
        action,
        status: nextStatus,
        version,
        requestId: manageRequest,
      });
      if (action === resendAction) {
        expect(result).toMatchObject({
          replacedInvitationId: original.invitationId,
          expiresAt: INVITATION_EXPIRES_AT,
          token: expect.stringMatching(/^[0-9a-f]{64}$/),
        });
        expect(result.invitationId).not.toEqual(original.invitationId);
        expect(result.token).not.toEqual(original.token);
      } else {
        expect(result.invitationId).toEqual(original.invitationId);
        expect(result).not.toHaveProperty("token");
      }
      expect(invitationRows(fixture)[0]).toMatchObject({
        status: action === resendAction ? "superseded" : "revoked",
        version: 2,
      });
      const receipt = { ...result };
      delete receipt.token;
      await expect(status(fixture, manageRequest, GUARDIAN_ID)).resolves.toEqual(receipt);
      await expect(
        commit(
          fixture,
          alias,
          { ...payload, recentAuthProof: await sign(action, payload, GUARDIAN_ID) },
          GUARDIAN_ID,
        ),
      ).resolves.toEqual(receipt);
      expect(auditRows(fixture)).toHaveLength(audits);

      const changed = { ...payload, expectedVersion: 2 };
      const before = fixture.snapshot();
      await expect(
        commit(
          fixture,
          alias,
          { ...changed, recentAuthProof: await sign(action, changed, GUARDIAN_ID) },
          GUARDIAN_ID,
        ),
      ).rejects.toMatchObject({ data: { code: "invitation_request_conflict" } });
      expect(fixture.snapshot()).toEqual(before);
    },
  );

  it("rejects a fresh proof for a changed canonical action under the same request", async () => {
    const fixture = createInvitationFixture();
    const original = await issue(fixture);
    const payload = {
      invitationId: original.invitationId,
      expectedVersion: 1,
      requestId: manageRequest,
    };
    await commit(fixture, revokeInvite, {
      ...payload,
      recentAuthProof: await sign(revokeAction, payload),
    });
    const before = fixture.snapshot();
    await expect(
      commit(fixture, resendInvite, {
        ...payload,
        recentAuthProof: await sign(resendAction, payload),
      }),
    ).rejects.toMatchObject({ data: { code: "invitation_request_conflict" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rejects stale version and wrong-action proofs atomically", async () => {
    const fixture = createInvitationFixture();
    const original = await issue(fixture);
    const payload = {
      invitationId: original.invitationId,
      expectedVersion: 2,
      requestId: manageRequest,
    };
    const before = fixture.snapshot();
    await expect(
      commit(fixture, resendInvitation, {
        ...payload,
        recentAuthProof: await sign(revokeAction, payload),
      }),
    ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    await expect(
      commit(fixture, revokeInvitation, {
        ...payload,
        recentAuthProof: await sign(revokeAction, payload),
      }),
    ).rejects.toMatchObject({ data: { code: "invitation_version_invalid" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("denies a valid guardian proof for another issuer's invitation", async () => {
    const fixture = createInvitationFixture();
    const original = await issue(fixture);
    const payload = {
      invitationId: original.invitationId,
      expectedVersion: 1,
      requestId: manageRequest,
    };
    const recentAuthProof = await sign(revokeAction, payload, GUARDIAN_ID);
    const before = fixture.snapshot();
    await expect(
      commit(fixture, revokeInvite, { ...payload, recentAuthProof }, GUARDIAN_ID),
    ).rejects.toMatchObject({ data: { code: "invitation_denied" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([DISABLED_ID, "user-missing"])(
    "returns the same sanitized denial for unavailable create targets (%s)",
    async (invitedUserId) => {
      const fixture = createInvitationFixture();
      const payload = { ...createPayload, invitedUserId };
      const recentAuthProof = await sign(createAction, payload);
      const before = fixture.snapshot();
      await expect(
        commit(fixture, createInvitation, { ...payload, recentAuthProof }),
      ).rejects.toHaveProperty("data", { code: "invitation_unavailable" });
      expect(fixture.snapshot()).toEqual(before);
    },
  );

  it("reports an already pending invitation and rolls back the new command proof", async () => {
    const fixture = createInvitationFixture();
    await issue(fixture);
    const payload = { ...createPayload, requestId: manageRequest };
    const recentAuthProof = await sign(createAction, payload);
    const before = fixture.snapshot();

    await expect(
      commit(fixture, createInvitation, { ...payload, recentAuthProof }),
    ).rejects.toHaveProperty("data", { code: "invitation_already_pending" });
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([
    ["uppercase UUID", { requestId: createPayload.requestId.toUpperCase() }],
    ["nonopaque ID", { profileId: "profile with spaces" }],
    ["extra input", { origin: "another-family" }],
  ])("rejects %s before attempting a write", async (_name, change) => {
    const fixture = createInvitationFixture();
    const recentAuthProof = await sign(createAction, createPayload);
    await expect(
      commit(fixture, createInvitation, { ...createPayload, ...change, recentAuthProof }),
    ).rejects.toMatchObject({ data: { code: "invitation_denied" } });
    expect(fixture.db.calls.insert).toEqual([]);
  });

  it("rejects missing, expired, wrong-recipient, and production proofs despite a fresh claim", async () => {
    const fixture = createInvitationFixture();
    const recentAuthProof = await sign(createAction, createPayload);
    const before = fixture.snapshot();
    await expect(commit(fixture, createInvitation, createPayload)).rejects.toMatchObject({
      data: { code: "recent_authentication_required" },
    });
    await expect(
      commit(fixture, createInvitation, {
        ...createPayload,
        invitedUserId: STRANGER_ID,
        recentAuthProof,
      }),
    ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    vi.stubEnv("APP_ENV", "production");
    await expect(
      commit(fixture, createInvitation, { ...createPayload, recentAuthProof }),
    ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    vi.stubEnv("APP_ENV", "test");
    vi.setSystemTime(ISSUED_AT + 61_000);
    await expect(
      commit(fixture, createInvitation, { ...createPayload, recentAuthProof }),
    ).rejects.toMatchObject({ data: { code: "recent_authentication_required" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each([
    [
      "delegation",
      GUARDIAN_MEMBERSHIP_ID,
      { canInviteApprovedAdults: false },
      "invite_delegation_required",
    ],
    ["active identity", GUARDIAN_ID, { identityStatus: "disabled" }, "adult_not_registered"],
  ] as const)("rechecks %s on status and a fresh-proof retry", async (_name, id, change, code) => {
    const fixture = createInvitationFixture();
    await issue(fixture, GUARDIAN_ID);
    await fixture.db.patch(id, change);
    const before = fixture.snapshot();
    await expect(status(fixture, createPayload.requestId, GUARDIAN_ID)).rejects.toMatchObject({
      code,
    });
    await expect(
      commit(
        fixture,
        createInvite,
        { ...createPayload, recentAuthProof: await sign(createAction, createPayload, GUARDIAN_ID) },
        GUARDIAN_ID,
      ),
    ).rejects.toMatchObject({ data: { code: "invitation_denied" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it("rejects a committed recovery after the invitation's tenant binding changes", async () => {
    const fixture = createInvitationFixture();
    const issued = await issue(fixture);
    await fixture.db.patch(issued.invitationId, { familyId: "other-family" });
    const before = fixture.snapshot();
    await expect(status(fixture)).rejects.toMatchObject({ code: "invitation_tenancy_invalid" });
    await expect(
      commit(fixture, createInvite, {
        ...createPayload,
        recentAuthProof: await sign(createAction, createPayload),
      }),
    ).rejects.toMatchObject({ data: { code: "invitation_denied" } });
    expect(fixture.snapshot()).toEqual(before);
  });

  it.each(["auditLogs", "invitationCommandReceipts"])(
    "rolls back proof consumption and lifecycle when writing %s fails",
    async (failedTable) => {
      const fixture = createInvitationFixture();
      const recentAuthProof = await sign(createAction, createPayload);
      const before = fixture.snapshot();
      const insert = fixture.db.insert;
      const rejection = vi.spyOn(fixture.db, "insert").mockImplementation((table, value) => {
        if (table === failedTable) return Promise.reject(new Error("Synthetic write failure"));
        return insert(table, value);
      });
      const args = { ...createPayload, recentAuthProof };
      await expect(commit(fixture, createInvitation, args)).rejects.toThrow(
        "Synthetic write failure",
      );
      expect(fixture.snapshot()).toEqual(before);
      rejection.mockRestore();
      await expect(commit(fixture, createInvitation, args)).resolves.toMatchObject({
        token: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(auditRows(fixture)).toHaveLength(1);
      expect(fixture.tables.recentAuthReceipts).toHaveLength(1);
    },
  );
});
