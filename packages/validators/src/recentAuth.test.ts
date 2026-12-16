import { describe, expect, it } from "vitest";
import { childModeStateSchema } from "./childMode";
import {
  issueRecentAuthProof,
  memberRemovalPayloadSchema,
  profileDeletionRequestPayloadSchema,
  recentAuthActionSchema,
  recentAuthPayloadSchema,
  verifyRecentAuthProof,
  type RecentAuthPayload,
} from "./recentAuth";

const issuedSeconds = 1_800_000_000;
const nowMs = issuedSeconds * 1000;
const key = "synthetic-reverification-key-for-validation";
const target = { familyId: "family_synthetic", requestId: "request_synthetic" };
const grant = { grantId: "grant_synthetic", expectedVersion: 2 };
const notice = {
  noticeVersion: "test-notice",
  privacyPolicyVersion: "test-privacy",
  termsVersion: "test-terms",
  scopes: ["child_session", "chapter_capture"],
};
const activation = { ...target, ...grant, displayName: "Synthetic Child" };
const withdrawal = { ...target, ...grant };
const renewal = {
  ...withdrawal,
  ...notice,
  profileId: "profile_synthetic",
  confirmSupersession: true,
};
const begin = { ...target, ...notice };
const lobbyCommand = {
  callId: "callSessions-synthetic",
  expectedCallVersion: 4,
  expectedAuthorityRevision: 2,
  requestId: "request_lobby",
  callerConfirmed: true,
};
const handoffCommand = { ...lobbyCommand, requestId: "request_handoff" };
const accountDeletion = {
  action: "accountDeletion:request",
  payload: { requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a71" },
} as const;

const binding = {
  key,
  nowMs,
  identity: {
    issuer: "https://test-clerk.example",
    subject: "user_synthetic",
    sid: "sess_synthetic",
  },
  environment: "test",
  action: "profiles:activateFirst" as const,
  payload: activation,
};
const claims = { fva: [0, -1], iat: issuedSeconds, exp: issuedSeconds + 120 };
const adultReturn = {
  ...binding,
  action: "childMode:returnToAdult" as const,
  payload: { lockId: "lock_synthetic", expectedRevision: 2, requestId: "return_synthetic" },
};

async function issue(overrides: Partial<Parameters<typeof issueRecentAuthProof>[0]> = {}) {
  const proof = await issueRecentAuthProof({ ...binding, claims, ...overrides });
  expect(proof).toBeTypeOf("string");
  return proof!;
}

describe("recent adult authentication payloads", () => {
  it("accepts only a lock, revision, and operation ID for adult return", () => {
    const { action, payload } = adultReturn;
    expect(recentAuthPayloadSchema.safeParse({ action, payload }).success).toBe(true);
    for (const invalid of [
      { ...payload, sid: "sess_synthetic" },
      { ...payload, factorVerifiedAfterMs: nowMs },
      { ...payload, recentAuthProof: "client_proof" },
      { ...payload, expectedRevision: 0 },
      { ...payload, requestId: "" },
    ]) {
      expect(recentAuthPayloadSchema.safeParse({ action, payload: invalid }).success).toBe(false);
    }
  });
  it.each([
    { action: "consentOps:begin", payload: begin },
    { action: "consentOps:renew", payload: renewal },
    { action: "consentOps:withdraw", payload: withdrawal },
    { action: "profiles:activateFirst", payload: activation },
    { action: "adultLobby:verify", payload: lobbyCommand },
    { action: "recordingOps:confirmHandoff", payload: handoffCommand },
    accountDeletion,
  ] as const)("accepts and verifies $action", async ({ action, payload }) => {
    expect(recentAuthPayloadSchema.safeParse({ action, payload }).success).toBe(true);
    const proof = await issue({ action, payload });
    await expect(verifyRecentAuthProof({ ...binding, action, payload, proof })).resolves.toBe(true);
  });

  it.each([
    {},
    { requestId: "request_synthetic" },
    { requestId: accountDeletion.payload.requestId.toUpperCase() },
    { requestId: `${accountDeletion.payload.requestId}\n` },
    { requestId: "25bf9204-d48b-7baa-8b0f-3f5184906a71" },
    { requestId: "25bf9204-d48b-4baa-7b0f-3f5184906a71" },
    { ...accountDeletion.payload, adultUserId: "other_adult" },
    { ...accountDeletion.payload, subject: "other_subject" },
    { ...accountDeletion.payload, sid: "other_session" },
    { ...accountDeletion.payload, familyId: "other_family" },
    { ...accountDeletion.payload, role: "owner" },
  ])("rejects noncanonical or client-targeted account deletion payload %#", (payload) => {
    expect(recentAuthActionSchema.safeParse(accountDeletion.action).success).toBe(true);
    expect(recentAuthPayloadSchema.safeParse({ ...accountDeletion, payload }).success).toBe(false);
  });

  it.each([
    { action: "consentOps:reconcile", payload: withdrawal },
    {
      action: "consentOps:begin",
      payload: { ...begin, scopes: ["child_session", "child_session"] },
    },
    { action: "consentOps:begin", payload: { ...begin, scopes: ["unknown_scope"] } },
    { action: "consentOps:withdraw", payload: { ...withdrawal, requestId: "" } },
    { action: "consentOps:withdraw", payload: { ...withdrawal, expectedVersion: 0 } },
    { action: "consentOps:renew", payload: { ...renewal, profileId: undefined } },
    { action: "consentOps:renew", payload: { ...renewal, confirmSupersession: "true" } },
    { action: "profiles:activateFirst", payload: { ...activation, displayName: "A\u0000B" } },
    { action: "profiles:activateFirst", payload: { ...activation, recentAuthProof: "unexpected" } },
    { action: "profiles:activateFirst", payload: { ...activation, fva: [0, 0] } },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, callerConfirmed: false } },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, callerConfirmed: "true" } },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, callerConfirmed: undefined } },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, callId: "" } },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, expectedCallVersion: 0 } },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, expectedAuthorityRevision: 1.5 } },
    {
      action: "adultLobby:verify",
      payload: { ...lobbyCommand, expectedCallVersion: Number.MAX_SAFE_INTEGER },
    },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, recentAuthProof: "unexpected" } },
    { action: "adultLobby:verify", payload: { ...lobbyCommand, noticeVersion: "unexpected" } },
    { action: "recordingOps:confirmHandoff", payload: { ...handoffCommand, requestId: "" } },
    {
      action: "recordingOps:confirmHandoff",
      payload: { ...handoffCommand, callerConfirmed: false },
    },
  ])("rejects invalid argument set %#", (command) => {
    expect(recentAuthPayloadSchema.safeParse(command).success).toBe(false);
  });

  it("keeps adult verification and recording handoff distinct actions", async () => {
    const proof = await issue({ action: "adultLobby:verify", payload: lobbyCommand });
    await expect(
      verifyRecentAuthProof({
        ...binding,
        action: "recordingOps:confirmHandoff",
        payload: lobbyCommand,
        proof,
      }),
    ).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({
        ...binding,
        action: "adultLobby:verify",
        payload: handoffCommand,
        proof,
      }),
    ).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({
        ...binding,
        action: "adultLobby:verify",
        payload: lobbyCommand,
        proof,
      }),
    ).resolves.toBe(true);
  });

  it("canonicalizes object order and omitted optional arguments", async () => {
    const proof = await issue({ action: "consentOps:withdraw", payload: withdrawal });
    const payload = {
      expectedVersion: 2,
      profileId: undefined,
      grantId: grant.grantId,
      requestId: target.requestId,
      familyId: target.familyId,
    };
    await expect(
      verifyRecentAuthProof({ ...binding, action: "consentOps:withdraw", payload, proof }),
    ).resolves.toBe(true);
  });
});

describe("invitation recent adult authentication proofs", () => {
  const requestId = accountDeletion.payload.requestId;
  const createPayload = {
    profileId: "profile_synthetic",
    invitedUserId: "user_invited",
    requestId,
  } satisfies RecentAuthPayload<"invitations:createInvitation">;
  const versionedPayload = {
    invitationId: "invitation_synthetic",
    expectedVersion: 1,
    requestId,
  } satisfies RecentAuthPayload<"invitations:revokeInvitation" | "invitations:resendInvitation">;
  const commands = [
    { action: "invitations:createInvitation", payload: createPayload },
    { action: "invitations:revokeInvitation", payload: versionedPayload },
    { action: "invitations:resendInvitation", payload: versionedPayload },
  ] as const;

  it.each(commands)(
    "binds the exact $action command, session, and environment",
    async (command) => {
      const { action, payload } = command;
      const reordered = Object.fromEntries(Object.entries(payload).reverse());
      expect(recentAuthActionSchema.parse(action)).toBe(action);
      expect(
        Object.keys(recentAuthPayloadSchema.parse({ action, payload: reordered }).payload),
      ).toEqual(Object.keys(payload));

      const proof = await issue({ action, payload: reordered });
      const input = { ...binding, ...command, proof };
      expect(proof.startsWith("v1.")).toBe(true);
      await expect(verifyRecentAuthProof(input)).resolves.toBe(true);

      const targetChanges =
        action === "invitations:createInvitation"
          ? [{ profileId: "profile_other" }, { invitedUserId: "user_other" }]
          : [
              { invitationId: "invitation_other" },
              { expectedVersion: payload.expectedVersion + 1 },
            ];
      for (const change of [
        ...targetChanges,
        { requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a72" },
      ]) {
        const altered = { action, payload: { ...payload, ...change } };
        expect(recentAuthPayloadSchema.safeParse(altered).success).toBe(true);
        await expect(verifyRecentAuthProof({ ...input, ...altered })).resolves.toBe(false);
      }

      for (const other of commands.filter((candidate) => candidate.action !== action)) {
        await expect(verifyRecentAuthProof({ ...input, ...other })).resolves.toBe(false);
      }
      await expect(
        verifyRecentAuthProof({ ...input, identity: { ...binding.identity, sid: "sess_other" } }),
      ).resolves.toBe(false);
      await expect(verifyRecentAuthProof({ ...input, environment: "development" })).resolves.toBe(
        false,
      );
    },
  );

  it.each(commands)("rejects invalid and extra $action arguments", async (command) => {
    const { action, payload } = command;
    const proof = await issue(command);
    const invalidTargets =
      action === "invitations:createInvitation"
        ? [{ profileId: undefined }, { profileId: "profile/other" }, { invitedUserId: "" }]
        : [
            { invitationId: "invitation_synthetic\n" },
            { invitationId: "a".repeat(129) },
            ...[undefined, -1, 0, 1.5, "1", NaN, Number.MAX_SAFE_INTEGER, 2 ** 53].map(
              (expectedVersion) => ({ expectedVersion }),
            ),
          ];
    for (const change of [
      ...invalidTargets,
      ...[
        undefined,
        "request_synthetic",
        requestId.toUpperCase(),
        `${requestId}\n`,
        "25bf9204-d48b-7baa-8b0f-3f5184906a71",
        "25bf9204-d48b-4baa-7b0f-3f5184906a71",
      ].map((requestId) => ({ requestId })),
      { familyId: "family_synthetic" },
      { recentAuthProof: "client_proof" },
    ]) {
      const invalid = { action, payload: { ...payload, ...change } };
      expect(recentAuthPayloadSchema.safeParse(invalid).success).toBe(false);
      await expect(issueRecentAuthProof({ ...binding, ...invalid, claims })).resolves.toBeNull();
      await expect(verifyRecentAuthProof({ ...binding, ...invalid, proof })).resolves.toBe(false);
    }
    expect(recentAuthPayloadSchema.safeParse({ ...command, recentAuthProof: proof }).success).toBe(
      false,
    );
  });

  it("accepts the upper opaque ID and version bounds and rejects alias action names", () => {
    expect(
      recentAuthPayloadSchema.safeParse({
        action: "invitations:resendInvitation",
        payload: {
          invitationId: "a".repeat(128),
          expectedVersion: Number.MAX_SAFE_INTEGER - 1,
          requestId,
        },
      }).success,
    ).toBe(true);
    for (const action of [
      "invitations:createInvite",
      "profileInvites:createInvite",
      "invitations:revokeInvite",
      "invitations:resendInvite",
    ]) {
      expect(recentAuthActionSchema.safeParse(action).success).toBe(false);
    }
  });
});

describe("profile deletion proof", () => {
  const action = "profileDeletion:request";
  const requestId = accountDeletion.payload.requestId;
  const payload = { profileId: "profile_synthetic", requestId } satisfies RecentAuthPayload<
    typeof action
  >;

  it("binds the exact action, profile, and request", async () => {
    expect(recentAuthActionSchema.parse(action)).toBe(action);
    expect(profileDeletionRequestPayloadSchema.parse(payload)).toEqual(payload);
    expect(
      recentAuthPayloadSchema.safeParse({ action, payload, recentAuthProof: "extra" }).success,
    ).toBe(false);
    const proof = await issue({ action, payload: { requestId, profileId: payload.profileId } });
    const input = { ...binding, action, payload, proof } as const;
    await expect(verifyRecentAuthProof(input)).resolves.toBe(true);

    for (const change of [
      { profileId: "profile_other" },
      { requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a72" },
    ]) {
      const altered = { action, payload: { ...payload, ...change } } as const;
      expect(recentAuthPayloadSchema.safeParse(altered).success).toBe(true);
      await expect(verifyRecentAuthProof({ ...input, ...altered })).resolves.toBe(false);
    }

    for (const sibling of [
      accountDeletion,
      {
        action: "chapterDeletion:requestChapterDeletion",
        payload: { chapterId: payload.profileId, requestId },
      },
    ] as const) {
      await expect(verifyRecentAuthProof({ ...input, ...sibling })).resolves.toBe(false);
      const siblingProof = await issue(sibling);
      await expect(verifyRecentAuthProof({ ...input, proof: siblingProof })).resolves.toBe(false);
    }
  });

  it.each([
    { profileId: undefined },
    { profileId: "" },
    { profileId: "profile/other" },
    { profileId: "profile_synthetic\n" },
    { profileId: "a".repeat(129) },
    { requestId: undefined },
    { requestId: "request_synthetic" },
    { requestId: requestId.toUpperCase() },
    { requestId: `${requestId}\n` },
    { requestId: "25bf9204-d48b-7baa-8b0f-3f5184906a71" },
    { requestId: "25bf9204-d48b-4baa-7b0f-3f5184906a71" },
    { familyId: target.familyId },
    { role: "owner" },
    { recentAuthProof: "client_proof" },
  ])("denies malformed or extra payload fields %#", async (change) => {
    const proof = await issue({ action, payload });
    const invalid = { action, payload: { ...payload, ...change } } as const;
    expect(profileDeletionRequestPayloadSchema.safeParse(invalid.payload).success).toBe(false);
    expect(recentAuthPayloadSchema.safeParse(invalid).success).toBe(false);
    await expect(issueRecentAuthProof({ ...binding, ...invalid, claims })).resolves.toBeNull();
    await expect(verifyRecentAuthProof({ ...binding, ...invalid, proof })).resolves.toBe(false);
  });
});

describe("member removal proof", () => {
  const action = "profileMembers:removeMember";
  const payload = {
    profileId: "profile_synthetic",
    memberUserId: "user_approved",
    assignmentId: "assignment_synthetic",
    expectedUpdatedAt: nowMs - 1,
    requestId: accountDeletion.payload.requestId,
  } satisfies RecentAuthPayload<typeof action>;
  const removal = { ...binding, action, payload } as const;

  it.each([0, Number.MAX_SAFE_INTEGER])("accepts revision %s", (expectedUpdatedAt) => {
    expect(memberRemovalPayloadSchema.parse({ ...payload, expectedUpdatedAt })).toEqual({
      ...payload,
      expectedUpdatedAt,
    });
  });

  it.each([
    { profileId: "" },
    { memberUserId: "user@example.test" },
    { assignmentId: "assignment/other" },
    { assignmentId: "a".repeat(129) },
    { assignmentId: undefined },
    { expectedUpdatedAt: -1 },
    { expectedUpdatedAt: 1.5 },
    { expectedUpdatedAt: "7" },
    { expectedUpdatedAt: Number.MAX_SAFE_INTEGER + 1 },
    { expectedUpdatedAt: Infinity },
    { requestId: payload.requestId.toUpperCase() },
    { requestId: "25bf9204-d48b-1baa-8b0f-3f5184906a71" },
    { requestId: `${payload.requestId}\n` },
    { familyId: target.familyId },
    { recentAuthProof: "injected" },
  ])("rejects malformed or extra input %o", async (change) => {
    const invalid = { ...payload, ...change };
    expect(memberRemovalPayloadSchema.safeParse(invalid).success).toBe(false);
    await expect(
      issueRecentAuthProof({ ...removal, claims, payload: invalid }),
    ).resolves.toBeNull();
  });

  it("signs canonical payload order and rejects another action", async () => {
    expect(recentAuthActionSchema.parse(action)).toBe(action);
    const proof = await issue({ action, payload });
    const { profileId, memberUserId, assignmentId, expectedUpdatedAt, requestId } = payload;
    await expect(
      verifyRecentAuthProof({
        ...removal,
        proof,
        payload: { requestId, expectedUpdatedAt, assignmentId, memberUserId, profileId },
      }),
    ).resolves.toBe(true);
    const invitation = {
      action: "invitations:revokeInvitation" as const,
      payload: { invitationId: assignmentId, expectedVersion: 1, requestId },
    };
    await expect(verifyRecentAuthProof({ ...removal, ...invitation, proof })).resolves.toBe(false);
    const invitationProof = await issue(invitation);
    await expect(verifyRecentAuthProof({ ...removal, proof: invitationProof })).resolves.toBe(
      false,
    );
  });
});

describe("child mode return proof", () => {
  it("uses an explicit server state and rejects session identity in the client response", () => {
    const state = {
      state: "child",
      lockId: adultReturn.payload.lockId,
      revision: adultReturn.payload.expectedRevision,
      callId: "call_synthetic",
      canReturn: false,
    };
    expect(childModeStateSchema.parse({ state: "adult" })).toEqual({ state: "adult" });
    expect(childModeStateSchema.parse(state)).toEqual(state);
    for (const invalid of [
      { ...state, sid: binding.identity.sid },
      { ...state, canReturn: undefined },
      { ...state, revision: 0 },
      { state: "unavailable" },
    ]) {
      expect(childModeStateSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it("requires trusted factor evidence strictly after the handoff, even for a newly minted proof", async () => {
    const proof = await issue(adultReturn);
    const input = { ...adultReturn, proof };
    const factorLowerBound = nowMs - 60_000;

    await expect(verifyRecentAuthProof(input)).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({ ...input, factorVerifiedAfterMs: factorLowerBound - 1 }),
    ).resolves.toBe(true);
    for (const handoff of [factorLowerBound, factorLowerBound + 1, nowMs - 1, NaN, -1]) {
      await expect(
        verifyRecentAuthProof({ ...input, factorVerifiedAfterMs: handoff }),
      ).resolves.toBe(false);
    }

    const priorFactor = await issue({ ...adultReturn, claims: { ...claims, fva: [1, -1] } });
    await expect(
      verifyRecentAuthProof({
        ...input,
        proof: priorFactor,
        factorVerifiedAfterMs: factorLowerBound - 1,
      }),
    ).resolves.toBe(false);
  });

  it("rejects another session, lock generation, operation, or altered factor evidence", async () => {
    const proof = await issue(adultReturn);
    const input = { ...adultReturn, proof, factorVerifiedAfterMs: nowMs - 90_000 };
    for (const overrides of [
      { identity: { ...binding.identity, sid: "sess_other" } },
      { payload: { ...adultReturn.payload, lockId: "lock_other" } },
      { payload: { ...adultReturn.payload, expectedRevision: 3 } },
      { payload: { ...adultReturn.payload, requestId: "request_other" } },
      { proof: proof.replace(`.${nowMs - 60_000}.`, `.${nowMs - 50_000}.`) },
      { proof: await issue() },
    ]) {
      await expect(verifyRecentAuthProof({ ...input, ...overrides })).resolves.toBe(false);
    }
    await expect(verifyRecentAuthProof({ ...binding, proof })).resolves.toBe(false);
  });
});

describe("recent adult authentication freshness", () => {
  it.each([
    undefined,
    { fva: [-1, 0] },
    { fva: [0, -2] },
    { fva: ["0", -1] },
    { fva: [0.5, -1] },
    { fva: [0] },
    { fva: [0, -1, 0] },
    { fva: [NaN, 0] },
    { fva: [Infinity, 0] },
    { fva: [5, 0] },
    { fva: [4, 0] },
    { iat: issuedSeconds + 1 },
    { iat: undefined },
    { exp: issuedSeconds },
    { exp: undefined },
  ])("denies invalid or stale token claims %#", async (overrides) => {
    await expect(
      issueRecentAuthProof({ ...binding, claims: overrides && { ...claims, ...overrides } }),
    ).resolves.toBeNull();
  });

  it.each([
    { reason: "proof lifetime", token: claims, at: nowMs, expiresAt: nowMs + 60_000 },
    {
      reason: "token expiry",
      token: { ...claims, exp: issuedSeconds + 15 },
      at: nowMs,
      expiresAt: nowMs + 15_000,
    },
    {
      reason: "factor expiry after token age and minute rounding",
      token: { ...claims, fva: [3, 0] },
      at: nowMs + 45_000,
      expiresAt: nowMs + 60_000,
    },
  ])("enforces the exact $reason boundary", async ({ token, at, expiresAt }) => {
    const proof = await issue({ claims: token, nowMs: at });
    await expect(verifyRecentAuthProof({ ...binding, proof, nowMs: at - 1 })).resolves.toBe(false);
    await expect(verifyRecentAuthProof({ ...binding, proof, nowMs: expiresAt - 1 })).resolves.toBe(
      true,
    );
    await expect(verifyRecentAuthProof({ ...binding, proof, nowMs: expiresAt })).resolves.toBe(
      false,
    );
  });

  it("denies issuance when a cached token reaches factor expiry", async () => {
    const input = { ...binding, claims: { ...claims, fva: [3, -1] } };
    await expect(issueRecentAuthProof({ ...input, nowMs: nowMs + 59_999 })).resolves.toBeTypeOf(
      "string",
    );
    await expect(issueRecentAuthProof({ ...input, nowMs: nowMs + 60_000 })).resolves.toBeNull();
  });
});

describe("recent adult authentication proof bindings", () => {
  it.each([
    ["privacyExport:request", "privacyExportDelivery:download"],
    ["privacyExportDelivery:download", "privacyExport:request"],
  ] as const)(
    "binds %s proofs to the action, family, and request ID",
    async (name, otherAction) => {
      const action = recentAuthActionSchema.parse(name);
      const payload = {
        familyId: target.familyId,
        requestId: "123e4567-e89b-42d3-a456-426614174000",
      };
      const proof = await issue({ action, payload });
      const input = { ...binding, action, payload, proof };

      await expect(
        verifyRecentAuthProof({
          ...input,
          payload: { requestId: payload.requestId, familyId: payload.familyId },
        }),
      ).resolves.toBe(true);

      for (const altered of [
        { ...payload, familyId: "family_other" },
        { ...payload, requestId: "123e4567-e89b-42d3-a456-426614174001" },
        { ...payload, requestId: "request_synthetic" },
        { ...payload, scope: "whole_family" },
      ]) {
        await expect(verifyRecentAuthProof({ ...input, payload: altered })).resolves.toBe(false);
      }
      await expect(verifyRecentAuthProof({ ...input, action: otherAction })).resolves.toBe(false);
      await expect(verifyRecentAuthProof({ ...binding, proof })).resolves.toBe(false);
      await expect(verifyRecentAuthProof({ ...input, proof: await issue() })).resolves.toBe(false);
      await expect(
        issueRecentAuthProof({ ...input, claims, payload: { ...payload, scope: "whole_family" } }),
      ).resolves.toBeNull();
    },
  );

  it.each([
    { identity: { ...binding.identity, issuer: "https://other-clerk.example" } },
    { identity: { ...binding.identity, subject: "user_other" } },
    { identity: { ...binding.identity, sid: "sess_other" } },
    { environment: "preview" },
    { action: "consentOps:withdraw", payload: withdrawal },
    { payload: { ...activation, familyId: "family_other" } },
    { payload: { ...activation, grantId: "grant_other" } },
    { payload: { ...activation, requestId: "request_other" } },
    { payload: { ...activation, expectedVersion: 3 } },
    { payload: { ...activation, displayName: ` ${activation.displayName}` } },
    { key: key + "_rotated" },
  ] satisfies Array<Partial<Parameters<typeof verifyRecentAuthProof>[0]>>)(
    "denies an altered binding %#",
    async (overrides) => {
      const proof = await issue();
      await expect(verifyRecentAuthProof({ ...binding, proof, ...overrides })).resolves.toBe(false);
    },
  );

  it("binds consent scope order and the notice version", async () => {
    const action = "consentOps:begin";
    const proof = await issue({ action, payload: begin });
    for (const payload of [
      { ...begin, scopes: [...notice.scopes].reverse() },
      { ...begin, noticeVersion: "test-notice-new" },
    ]) {
      await expect(verifyRecentAuthProof({ ...binding, action, payload, proof })).resolves.toBe(
        false,
      );
    }
  });

  it.each([
    ["adultLobby:verify", lobbyCommand],
    ["recordingOps:confirmHandoff", handoffCommand],
  ] as const)("binds the exact call command for $0", async (action, payload) => {
    const proof = await issue({ action, payload });
    for (const altered of [
      { ...payload, callId: "callSessions-other" },
      { ...payload, expectedCallVersion: payload.expectedCallVersion + 1 },
      { ...payload, expectedAuthorityRevision: payload.expectedAuthorityRevision + 1 },
      { ...payload, requestId: "request_other" },
    ]) {
      await expect(
        verifyRecentAuthProof({ ...binding, action, payload: altered, proof }),
      ).resolves.toBe(false);
    }
    const canonical = Object.fromEntries(Object.entries(payload).reverse());
    await expect(
      verifyRecentAuthProof({ ...binding, action, payload: canonical, proof }),
    ).resolves.toBe(true);
  });

  it("rejects missing server configuration and invalid identity", async () => {
    const proof = await issue();
    for (const overrides of [
      { key: undefined },
      { key: " ".repeat(40) },
      { key: "short" },
      { environment: undefined },
      { identity: { ...binding.identity, sid: "" } },
      { nowMs: NaN },
      { nowMs: -1 },
    ]) {
      await expect(issueRecentAuthProof({ ...binding, claims, ...overrides })).resolves.toBeNull();
      await expect(verifyRecentAuthProof({ ...binding, proof, ...overrides })).resolves.toBe(false);
    }
  });

  it("rejects malformed, noncanonical and tampered proofs", async () => {
    const proof = await issue();
    const [version, issued, expiry, nonce, mac] = proof.split(".");
    const flip = (value: string) => `${value[0] === "0" ? "1" : "0"}${value.slice(1)}`;
    const malformed = [
      undefined,
      null,
      1,
      {},
      "",
      `${proof}\n`,
      `${proof}.extra`,
      proof.replace(version, "v2"),
      proof.replace(issued, `0${issued}`),
      proof.replace(expiry, `+${expiry}`),
      proof.replace(nonce, nonce.slice(1)),
      proof.replace(nonce, flip(nonce)),
      proof.replace(mac, flip(mac)),
      proof.replace(mac, `A${mac.slice(1)}`),
      proof.replace(expiry, String(Number(expiry) - 1)),
      proof.replace(expiry, String(Number(expiry) + 1)),
    ];
    for (const value of malformed) {
      await expect(verifyRecentAuthProof({ ...binding, proof: value })).resolves.toBe(false);
    }
  });

  it("contains only canonical metadata, a nonce and a MAC", async () => {
    const proof = await issue();
    const parts = proof.split(".");
    expect(parts).toEqual([
      "v1",
      String(nowMs),
      String(nowMs + 60_000),
      expect.stringMatching(/^[0-9a-f]{32}$/),
      expect.stringMatching(/^[0-9a-f]{64}$/),
    ]);
    for (const value of [
      ...Object.values(binding.identity),
      ...Object.values(target),
      grant.grantId,
      activation.displayName,
      key,
      binding.action,
      binding.environment,
    ]) {
      expect(proof).not.toContain(value);
    }
  });
});
