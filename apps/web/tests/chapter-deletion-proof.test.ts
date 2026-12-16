import { verifyToken } from "@clerk/nextjs/server";
import { recentAuthActionSchema, verifyRecentAuthProof } from "@storytime/validators";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { issueMobileReverificationProof } from "../app/api/adult/reverification/issuer";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";

vi.mock("@clerk/nextjs/server", () => ({ auth: vi.fn(), verifyToken: vi.fn() }));

const action = "chapterDeletion:requestChapterDeletion";
const payload = { chapterId: "chapter_synthetic", requestId: "request_synthetic" };
const command = { action, payload };
const nowMs = 1_800_000_000_000;
const key = "synthetic-chapter-deletion-reverification-key";
const identity = {
  issuer: "https://test-clerk.example",
  subject: "user_synthetic",
  sid: "sess_synthetic",
};
const issuerInput = {
  bearerToken: "session.jwt.synthetic",
  nowMs,
  env: {
    APP_ENV: "test",
    STORYTIME_REAUTH_SECRET: key,
    CLERK_SECRET_KEY: "sk_test_synthetic_backend_secret",
    CLERK_JWT_ISSUER_DOMAIN: identity.issuer,
  },
};
const verifyTokenMock = vi.mocked(verifyToken);

describe("chapter deletion recent authentication", () => {
  beforeEach(() => {
    verifyTokenMock.mockReset();
    resetReverificationRateLimitForTests();
  });

  it("issues a proof bound to the exact deletion action, chapter and request", async () => {
    expect(recentAuthActionSchema.parse(action)).toBe(action);
    verifyTokenMock.mockResolvedValue({
      __raw: issuerInput.bearerToken,
      iss: identity.issuer,
      sub: identity.subject,
      sid: identity.sid,
      iat: nowMs / 1000 - 10,
      nbf: nowMs / 1000 - 10,
      exp: nowMs / 1000 + 120,
      fva: [0, -1],
    });

    const result = await issueMobileReverificationProof({ ...issuerInput, command });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const binding = { key, identity, environment: "test", nowMs, proof: result.recentAuthProof };
    await expect(
      verifyRecentAuthProof({
        ...binding,
        action,
        payload: { requestId: payload.requestId, chapterId: payload.chapterId },
      }),
    ).resolves.toBe(true);
    await expect(
      verifyRecentAuthProof({
        ...binding,
        action,
        payload: { ...payload, chapterId: "chapter_other" },
      }),
    ).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({
        ...binding,
        action,
        payload: { ...payload, requestId: "request_other" },
      }),
    ).resolves.toBe(false);
    await expect(
      verifyRecentAuthProof({
        ...binding,
        action: "adultLobby:verify",
        payload: {
          callId: "call_synthetic",
          requestId: payload.requestId,
          expectedCallVersion: 1,
          expectedAuthorityRevision: 1,
          callerConfirmed: true,
        },
      }),
    ).resolves.toBe(false);
  });

  it.each([
    { label: "unknown action", command: { ...command, action: "chapterDeletion:deleteChapter" } },
    { label: "wrong action for the payload", command: { ...command, action: "adultLobby:verify" } },
    {
      label: "call ID in place of chapter ID",
      command: { action, payload: { callId: "call_synthetic", requestId: payload.requestId } },
    },
    {
      label: "extra proof",
      command: { action, payload: { ...payload, recentAuthProof: "untrusted_proof" } },
    },
    {
      label: "malformed chapter ID",
      command: { action, payload: { ...payload, chapterId: "chapter/invalid" } },
    },
    {
      label: "empty request ID",
      command: { action, payload: { ...payload, requestId: "" } },
    },
  ])("rejects $label before verifying the session", async ({ command }) => {
    await expect(issueMobileReverificationProof({ ...issuerInput, command })).resolves.toEqual({
      ok: false,
      code: "invalid_request",
    });
    expect(verifyTokenMock).not.toHaveBeenCalled();
  });
});
