import { auth, verifyToken } from "@clerk/nextjs/server";
import { issueRecentAuthProof, type RecentAuthCommand } from "@storytime/validators";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";
import { POST } from "../app/api/adult/reverification/route";
import {
  createInvitationFixture,
  ISSUED_AT,
  OWNER_ID,
  type TestContext,
} from "./fixtures/invitationDb";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), verifyToken: vi.fn() }));

const { requireRecentAuthentication } = await vi.importActual<{
  requireRecentAuthentication: (
    ctx: TestContext,
    nowMs: number,
    command: RecentAuthCommand & { proof: string | undefined },
  ) => Promise<void>;
}>("../../../convex/lib/recentAuth");

const nowMs = ISSUED_AT;
const key = "synthetic-removal-proof-fixture-key";
const clerkKey = "synthetic-clerk-fixture-key";
const sessionToken = "synthetic.session.jwt";
const origin = "http://localhost:3000";
const identity = {
  issuer: "https://clerk.test.example",
  subject: "user_owner_synthetic",
  sid: "sess_synthetic",
};
const claims: Awaited<ReturnType<typeof verifyToken>> = {
  __raw: "synthetic",
  iss: identity.issuer,
  sub: identity.subject,
  sid: identity.sid,
  iat: nowMs / 1000 - 10,
  nbf: nowMs / 1000 - 10,
  exp: nowMs / 1000 + 120,
  fva: [0, -1],
};
const command = {
  action: "profileMembers:removeMember",
  payload: {
    profileId: "profile_synthetic",
    memberUserId: "user_approved",
    assignmentId: "assignment_synthetic",
    expectedUpdatedAt: nowMs - 10_000,
    requestId: "25bf9204-d48b-4baa-8b0f-3f5184906a71",
  },
} satisfies RecentAuthCommand;
const invitation = {
  action: "invitations:revokeInvitation",
  payload: {
    invitationId: "invitation_synthetic",
    expectedVersion: 2,
    requestId: command.payload.requestId,
  },
} satisfies RecentAuthCommand;
const denied = { code: "recent_authentication_required" };
const verifyTokenMock = vi.mocked(verifyToken);

function request(input: unknown) {
  return new Request(`${origin}/api/adult/reverification`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${sessionToken}` },
    body: JSON.stringify(input),
  });
}

async function issue() {
  const response = await POST(request(command));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("vary")).toBe("authorization");
  const body = (await response.json()) as { recentAuthProof: string };
  expect(body).toEqual({ recentAuthProof: expect.any(String) });
  expect(verifyTokenMock.mock.calls).toEqual([[sessionToken, { secretKey: clerkKey }]]);
  expect(auth).not.toHaveBeenCalled();
  return body.recentAuthProof;
}

function boundary() {
  const fixture = createInvitationFixture();
  return {
    receipts: () => fixture.snapshot().recentAuthReceipts ?? [],
    consume: (
      proof: string | undefined,
      input: RecentAuthCommand = command,
      timestamp = nowMs,
      session = identity.sid,
    ) =>
      fixture.runMutation(() =>
        requireRecentAuthentication(
          fixture.asAdult(OWNER_ID, {
            ...identity,
            sid: session,
            storytime_reauthenticated_at: timestamp,
          }),
          timestamp,
          { ...input, proof },
        ),
      ),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ now: nowMs });
  vi.stubEnv("APP_ENV", "test");
  vi.stubEnv("STORYTIME_REAUTH_SECRET", key);
  vi.stubEnv("CLERK_SECRET_KEY", clerkKey);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", identity.issuer);
  vi.stubEnv("STORYTIME_WEB_ORIGINS", origin);
  resetReverificationRateLimitForTests();
  verifyTokenMock.mockResolvedValue(claims);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("member removal proof issuance and consumption", () => {
  it("consumes the issuer proof once and persists only the receipt metadata", async () => {
    const { consume, receipts } = boundary();
    const proof = await issue();
    await expect(consume(proof)).resolves.toBeUndefined();
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof)),
    );
    expect(receipts()).toEqual([
      {
        _id: expect.any(String),
        _creationTime: expect.any(Number),
        digest: Buffer.from(digest).toString("hex"),
        expiresAt: nowMs + 300_000,
        createdAt: nowMs,
      },
    ]);
    await expect(consume(proof)).rejects.toMatchObject(denied);
    expect(receipts()).toHaveLength(1);
  });

  it.each([
    ["profileId", "profile_other"],
    ["memberUserId", "user_other"],
    ["assignmentId", "assignment_other"],
    ["expectedUpdatedAt", nowMs - 9_999],
    ["requestId", "d2a74547-ffd5-4fe2-9b24-5c25520e7679"],
    ["familyId", "family_injected"],
  ] as const)("denies a changed or added %s without consuming the proof", async (field, value) => {
    const { consume, receipts } = boundary();
    const proof = await issue();
    const payload = { ...command.payload, [field]: value };
    await expect(consume(proof, { ...command, payload })).rejects.toMatchObject(denied);
    expect(receipts()).toEqual([]);
    await expect(consume(proof)).resolves.toBeUndefined();
  });

  it("denies a missing, expired or cross-session proof even with a fresh trusted claim", async () => {
    const { consume, receipts } = boundary();
    const proof = await issue();
    await expect(consume(undefined)).rejects.toMatchObject(denied);
    await expect(consume(proof, command, nowMs + 60_000)).rejects.toMatchObject(denied);
    await expect(consume(proof, command, nowMs, "sess_other")).rejects.toMatchObject(denied);
    expect(receipts()).toEqual([]);
    await expect(consume(proof)).resolves.toBeUndefined();
  });

  it("denies invitation and removal proofs used across actions", async () => {
    const { consume, receipts } = boundary();
    const proof = await issue();
    const invitationProof = await issueRecentAuthProof({
      key,
      identity,
      environment: "test",
      nowMs,
      claims,
      ...invitation,
    });
    expect(invitationProof).toBeTypeOf("string");
    await expect(consume(proof, invitation)).rejects.toMatchObject(denied);
    await expect(consume(invitationProof ?? undefined)).rejects.toMatchObject(denied);
    expect(receipts()).toEqual([]);
  });

  it("denies extra issuer input before verifying Clerk claims", async () => {
    const response = await POST(
      request({ ...command, payload: { ...command.payload, recentAuthProof: "injected" } }),
    );
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });

  it("denies stale verified factor claims at issuance", async () => {
    verifyTokenMock.mockResolvedValue({ ...claims, fva: [4, -1] });
    const response = await POST(request(command));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: "recent_authentication_required" });
  });
});
