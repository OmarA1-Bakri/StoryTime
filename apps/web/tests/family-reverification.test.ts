import { readFileSync } from "node:fs";
import { ClerkRuntimeError } from "@clerk/nextjs/errors";
import { auth, verifyToken } from "@clerk/nextjs/server";
import { verifyRecentAuthProof } from "@storytime/validators";
import { headers } from "next/headers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { preflightSetupActivation, submitSetup } from "../app/app/family/actions";
import { protectedEndpoints } from "../app/app/family/model";
import type { Grant, ProtectedEndpoint, Result } from "../app/app/family/model";
import { completeFamilySetup, familySetupAttempt } from "../app/app/family/submit-family-setup";
import { resetReverificationRateLimitForTests } from "../app/api/adult/reverification/rate-limit";

vi.mock("@clerk/nextjs/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@clerk/nextjs/server")>()),
  auth: vi.fn(),
  verifyToken: vi.fn(),
}));
vi.mock("next/headers", () => ({ headers: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

/**
 * Server-action integration for ADR-031: the real issuer verifies synthetic Clerk tokens, the
 * action binds the proof to the exact command it sends, and an independent synthetic Convex
 * surface verifies that proof against the received mutation arguments before it writes.
 */

const nowMs = 1_800_000_000_000;
const nowSeconds = Math.floor(nowMs / 1000);
const issuer = "https://test-clerk.example";
const webOrigin = "http://localhost:3000";
const secret = "synthetic-reverification-secret-at-least-32-bytes";
const clerkSecretKey = "sk_test_synthetic_backend_secret";
const subject = "user_synthetic";
const sessionId = "sess_synthetic";
const sessionToken = "session.jwt.synthetic";
const convexToken = "convex.jwt.synthetic";
const familyId = "family_synthetic";
const profileId = "profile_synthetic";
const grantId = "grant_synthetic";
const attemptId = "attempt_activation";

const noticeVersion = "2026-07-10";
const versions = {
  noticeVersion,
  termsVersion: noticeVersion,
  privacyPolicyVersion: noticeVersion,
};
const receipt = { status: "pending" as const, acceptedAt: nowMs - 1_000 };
const slot = { expiresAt: nowMs + 1_000_000 };
const verifiedGrant: Grant = {
  grantId,
  version: 2,
  status: "VERIFIED",
  scopes: ["child_session"],
  expiresAt: nowMs + 500_000,
  authority: { allowed: true, grantId, grantVersion: 2 },
};
const notStarted: Grant = {
  grantId: null,
  version: null,
  status: "NOT_STARTED",
  scopes: [],
  expiresAt: null,
  authority: { allowed: false, reason: "not_verified" },
};
const pendingGrant: Grant = {
  ...verifiedGrant,
  grantId: "grant_successor",
  version: 1,
  status: "PENDING",
  scopes: ["child_session", "chapter_capture", "private_replay"],
  expiresAt: null,
  attemptExpiresAt: nowMs + 900_000,
  authority: { allowed: false, reason: "not_verified" },
};
const revokedGrant: Grant = {
  ...verifiedGrant,
  status: "REVOKED",
  authority: { allowed: false, reason: "not_verified" },
};

const configEnv = {
  APP_ENV: "test",
  STORYTIME_REAUTH_SECRET: secret,
  CLERK_SECRET_KEY: clerkSecretKey,
  CLERK_JWT_ISSUER_DOMAIN: issuer,
  STORYTIME_WEB_ORIGINS: webOrigin,
  NEXT_PUBLIC_CONVEX_URL: "https://fixture.convex.cloud",
};
const originalEnvironment = { ...process.env };

const authMock = vi.mocked(auth, { partial: true });
const verifyTokenMock = vi.mocked(verifyToken);
const headersMock = vi.mocked(headers);
const getTokenMock = vi.fn<NonNullable<Awaited<ReturnType<typeof auth>>["getToken"]>>();

type VerifiedToken = Awaited<ReturnType<typeof verifyToken>>;
type ClaimOverrides = Partial<Pick<VerifiedToken, "sub" | "sid" | "iat" | "fva" | "azp">> & {
  aud?: string;
};

function claims(token: string, overrides: ClaimOverrides): VerifiedToken {
  const { azp, ...remainingClaims } = { azp: webOrigin, ...overrides };
  return {
    __raw: token,
    iss: issuer,
    sub: subject,
    sid: sessionId,
    iat: nowSeconds - 10,
    nbf: nowSeconds - 10,
    exp: nowSeconds + 120,
    fva: [0, -1],
    ...(azp === undefined ? {} : { azp }),
    ...remainingClaims,
  };
}

function authenticate(
  options: {
    sessionSid?: string;
    sessionClaims?: ClaimOverrides;
    convexClaims?: ClaimOverrides;
    sessionTokenValue?: string | null;
    defaultConvexAudience?: boolean;
  } = {},
) {
  const sessionClaims = claims(options.defaultConvexAudience ? convexToken : sessionToken, {
    sid: options.sessionSid ?? sessionId,
    ...(options.defaultConvexAudience ? { aud: "convex" } : {}),
    ...options.sessionClaims,
  });
  const convexClaims = claims(convexToken, {
    sid: options.sessionSid ?? sessionId,
    aud: "convex",
    ...options.convexClaims,
  });
  getTokenMock.mockImplementation(async (tokenOptions) =>
    tokenOptions?.template === "convex"
      ? convexToken
      : options.sessionTokenValue === undefined
        ? options.defaultConvexAudience
          ? convexToken
          : sessionToken
        : options.sessionTokenValue,
  );
  authMock.mockResolvedValue({
    userId: subject,
    sessionId: options.sessionSid ?? sessionId,
    sessionClaims,
    getToken: getTokenMock,
  });
  verifyTokenMock.mockImplementation(async (token, tokenOptions) => {
    if (token === sessionClaims.__raw && tokenOptions.audience === undefined) {
      return sessionClaims;
    }
    if (
      token === convexToken &&
      tokenOptions.audience === "convex" &&
      convexClaims.aud === "convex"
    ) {
      return convexClaims;
    }
    throw new Error("synthetic token rejection");
  });
}

function configureEnv(overrides: Record<string, string | undefined> = {}) {
  process.env = { ...originalEnvironment, ...configEnv };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function success(value: unknown) {
  return new Response(JSON.stringify({ status: "success", value }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function denial(code: string) {
  return new Response(JSON.stringify({ status: "error", errorData: { code } }), {
    status: 560,
    headers: { "content-type": "application/json" },
  });
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type Captured = {
  path: string;
  payload: Record<string, unknown>;
  proof: string | null;
  authorization: string | null;
};

type HarnessOptions = {
  loss?: "after-commit" | "before-commit";
  statusFailsOnce?: boolean;
  rejectProof?: boolean;
  slot?: { expiresAt: number } | null;
  familyGrant?: Grant;
};

function harness(options: HarnessOptions = {}) {
  const consumed = new Set<string>();
  const activations = new Map<string, { profileId: string }>();
  const calls: Captured[] = [];
  const stats = { activationWrites: 0, audits: 0, nameWrites: 0 };
  let loss = options.loss ?? null;
  let statusReads = 0;
  let activated = false;
  let familyGrant = options.familyGrant ?? verifiedGrant;
  const slotValue = options.slot === undefined ? slot : options.slot;

  const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const request = JSON.parse(String(init?.body)) as {
      path: string;
      args: [Record<string, unknown>];
    };
    const path = request.path;
    const args = request.args[0] ?? {};
    const authorization = new Headers(init?.headers).get("authorization");
    const { recentAuthProof, ...payload } = args;
    const proof = typeof recentAuthProof === "string" ? recentAuthProof : null;
    calls.push({ path, payload, proof, authorization });

    if ((protectedEndpoints as readonly string[]).includes(path)) {
      if (authorization !== `Bearer ${convexToken}`) return denial("authentication_required");
      const verified =
        proof !== null &&
        (await verifyRecentAuthProof({
          key: secret,
          identity: { issuer, subject, sid: sessionId },
          environment: "test",
          action: path as ProtectedEndpoint,
          payload,
          proof,
          nowMs: Date.now(),
        }));
      const digest = proof === null ? null : await sha256(proof);
      if (!verified || digest === null || consumed.has(digest) || options.rejectProof) {
        return denial("recent_authentication_required");
      }
      consumed.add(digest);
    }

    switch (path) {
      case "users:getCurrent":
        return success({ _id: subject });
      case "users:ensureCurrentAdult":
        return success(subject);
      case "families:listMine":
        return success([{ _id: familyId, createdAt: nowMs - 10_000 }]);
      case "families:createMine":
        return success(familyId);
      case "consentOps:noticeVersions":
        return success(versions);
      case "consentOps:getCurrent":
        return success(receipt);
      case "consentOps:acceptCurrentNotices":
        return success("receipt_synthetic");
      case "childSlots:current":
        return success(activated ? null : slotValue);
      case "childSlots:begin":
        return success(slot);
      case "consentOps:current":
        return success(args.profileId ? verifiedGrant : familyGrant);
      case "consentOps:begin":
        // The synthetic provider outcome lands before the activation step.
        familyGrant = verifiedGrant;
        return success(pendingGrant);
      case "consentOps:renew":
        return success(pendingGrant);
      case "consentOps:withdraw":
        return success(revokedGrant);
      case "profiles:listMine":
        return success([{ _id: profileId, familyId, displayName: "Synthetic" }]);
      case "profiles:activateFirst": {
        if (loss === "before-commit") {
          loss = null;
          throw new Error("synthetic network failure before commit");
        }
        if (!activations.has(String(args.requestId))) {
          activations.set(String(args.requestId), { profileId });
          stats.activationWrites += 1;
          stats.audits += 1;
          stats.nameWrites += 1;
          activated = true;
          familyGrant = notStarted;
        }
        if (loss === "after-commit") {
          loss = null;
          throw new Error("synthetic lost activation response");
        }
        return success(activations.get(String(args.requestId)) ?? null);
      }
      case "profiles:activationStatus": {
        statusReads += 1;
        if (options.statusFailsOnce && statusReads === 1) {
          throw new Error("synthetic status unavailable");
        }
        return success(activations.get(String(args.requestId)) ?? null);
      }
      default:
        return denial("unexpected_path");
    }
  });

  vi.stubGlobal("fetch", fetchMock);
  return {
    calls,
    fetchMock,
    stats,
    changeGrant: (grant: Grant) => {
      familyGrant = grant;
    },
  };
}

function form(fields: Record<string, string | undefined>) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) data.set(key, value);
  }
  return data;
}

function verifyForm() {
  return form({ operation: "verify", notice: noticeVersion, guardian: "on" });
}

function renewalForm() {
  return form({
    operation: "profile_permissions",
    profileId,
    grantId,
    expectedVersion: String(verifiedGrant.version),
    notice: noticeVersion,
    guardian: "on",
    chapter_capture: "on",
    private_replay: "on",
    confirm: "on",
  });
}

function withdrawalForm() {
  return form({
    operation: "withdraw",
    grantId,
    expectedVersion: String(verifiedGrant.version),
    confirm: "on",
  });
}

function activationForm(attempt = attemptId, displayName = " Synthetic Sprout ") {
  return form({
    operation: "activate",
    requestId: attempt,
    grantId,
    expectedVersion: String(verifiedGrant.version),
    displayName,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: nowMs });
  configureEnv();
  resetReverificationRateLimitForTests();
  authMock.mockReset();
  verifyTokenMock.mockReset();
  headersMock.mockReset();
  headersMock.mockResolvedValue(
    new Headers({ origin: webOrigin, "sec-fetch-site": "same-origin" }),
  );
  getTokenMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...originalEnvironment };
});

describe("web family actions and ADR-031 issuance", () => {
  it("binds a fresh server-only proof to each of the four protected commands", async () => {
    const synthetic = harness({ familyGrant: notStarted });
    authenticate();

    const results = [
      await submitSetup(sessionId, familyId, "request_begin", null, verifyForm()),
      await submitSetup(sessionId, familyId, "request_renew", null, renewalForm()),
      await submitSetup(sessionId, familyId, "request_withdraw", null, withdrawalForm()),
      await submitSetup(sessionId, familyId, "request_activation", null, activationForm()),
    ];

    expect(results).toEqual([{ ok: true }, { ok: true }, { ok: true }, { ok: true }]);
    const protectedCalls = synthetic.calls.filter((call) => call.proof !== null);
    expect(protectedCalls.map((call) => call.path)).toEqual([
      "consentOps:begin",
      "consentOps:renew",
      "consentOps:withdraw",
      "profiles:activateFirst",
    ]);

    const proofs = protectedCalls.map((call) => call.proof);
    expect(new Set(proofs).size).toBe(proofs.length);
    for (const call of protectedCalls) {
      expect(call.authorization).toBe(`Bearer ${convexToken}`);
      await expect(
        verifyRecentAuthProof({
          key: secret,
          identity: { issuer, subject, sid: sessionId },
          environment: "test",
          action: call.path as ProtectedEndpoint,
          payload: call.payload,
          proof: call.proof,
          nowMs,
        }),
      ).resolves.toBe(true);
      await expect(
        verifyRecentAuthProof({
          key: secret,
          identity: { issuer, subject, sid: sessionId },
          environment: "test",
          action: call.path as ProtectedEndpoint,
          payload: { ...call.payload, requestId: "tampered_request" },
          proof: call.proof,
          nowMs,
        }),
      ).resolves.toBe(false);
    }

    const serialized = JSON.stringify(results);
    expect(serialized).not.toContain("recentAuthProof");
    expect(serialized).not.toContain(proofs[0] as string);
    expect(serialized).not.toMatch(/v1\.\d+\.\d+\./);

    const convexVerifications = verifyTokenMock.mock.calls.filter(
      ([, options]) => options?.audience === "convex",
    );
    expect(convexVerifications).toHaveLength(4);
    expect(getTokenMock).toHaveBeenCalledWith();
    expect(getTokenMock).toHaveBeenCalledWith({ template: "convex" });
  });

  it.each<[string, ClaimOverrides]>([
    ["a cancelled prompt leaves a stale first factor", { fva: [5, 0] }],
    ["the first-factor freshness boundary is exclusive", { fva: [3, 0], iat: nowSeconds - 60 }],
  ])("denies issuance when %s", async (_label, overrides) => {
    const synthetic = harness();
    authenticate({ sessionClaims: overrides });
    await expect(
      submitSetup(sessionId, familyId, "request_withdraw", null, withdrawalForm()),
    ).resolves.toEqual({ ok: false, reason: "recent_auth" });
    expect(synthetic.fetchMock).not.toHaveBeenCalled();
  });

  it("denies issuance without a same-origin browser request", async () => {
    const synthetic = harness();
    authenticate();
    headersMock.mockResolvedValueOnce(
      new Headers({
        origin: "https://cross-site.example",
        "sec-fetch-site": "cross-site",
      }),
    );
    await expect(
      submitSetup(sessionId, familyId, "request_cross_site", null, withdrawalForm()),
    ).resolves.toEqual({ ok: false, reason: "recent_auth" });
    headersMock.mockResolvedValueOnce(new Headers());
    await expect(
      submitSetup(sessionId, familyId, "request_no_origin", null, withdrawalForm()),
    ).resolves.toEqual({ ok: false, reason: "recent_auth" });
    expect(synthetic.fetchMock).not.toHaveBeenCalled();
  });

  it("does not issue or write when the adult session is missing or changed", async () => {
    const synthetic = harness();

    authMock.mockResolvedValueOnce({
      userId: null,
      sessionId: null,
      getToken: getTokenMock,
    });
    await expect(
      submitSetup(sessionId, familyId, "request_missing", null, withdrawalForm()),
    ).resolves.toEqual({ ok: false, reason: "account_changed" });

    authMock.mockResolvedValueOnce({
      userId: subject,
      sessionId: "sess_other",
      getToken: getTokenMock,
    });
    await expect(
      submitSetup(sessionId, familyId, "request_changed", null, withdrawalForm()),
    ).resolves.toEqual({ ok: false, reason: "account_changed" });

    expect(verifyTokenMock).not.toHaveBeenCalled();
    expect(synthetic.fetchMock).not.toHaveBeenCalled();
  });

  it("does not trust a session token whose subject, session or Convex audience differs", async () => {
    for (const options of [
      { sessionClaims: { sub: "user_other" } },
      { sessionClaims: { sid: "sess_other" } },
      { convexClaims: { sid: "sess_other" } },
      { convexClaims: { aud: "other" } },
      { sessionTokenValue: null },
    ]) {
      const synthetic = harness();
      authenticate(options);
      await expect(
        submitSetup(sessionId, familyId, "request_mismatch", null, withdrawalForm()),
      ).resolves.toEqual({ ok: false, reason: "recent_auth" });
      expect(synthetic.fetchMock).not.toHaveBeenCalled();
    }
  });

  it("accepts a server-minted session token without an azp claim", async () => {
    const synthetic = harness();
    authenticate({
      sessionClaims: { azp: undefined },
      convexClaims: { azp: undefined },
    });
    await expect(
      submitSetup(sessionId, familyId, "request_azp", null, withdrawalForm()),
    ).resolves.toEqual({ ok: true });
    expect(synthetic.calls.map((call) => call.path)).toEqual(["consentOps:withdraw"]);
  });

  it("uses the issuer-selected session token for the mutation without a template lookup", async () => {
    const synthetic = harness();
    authenticate({ defaultConvexAudience: true });
    await expect(
      submitSetup(sessionId, familyId, "request_default_audience", null, withdrawalForm()),
    ).resolves.toEqual({ ok: true });
    expect(synthetic.calls[0].authorization).toBe(`Bearer ${convexToken}`);
    expect(getTokenMock.mock.calls).toEqual([[]]);
  });

  it("maps disabled or incomplete reverification configuration to unavailable", async () => {
    const synthetic = harness();
    authenticate();
    for (const overrides of [
      { APP_ENV: "production" },
      { STORYTIME_REAUTH_SECRET: undefined },
      { STORYTIME_WEB_ORIGINS: undefined },
    ]) {
      configureEnv(overrides);
      await expect(
        submitSetup(sessionId, familyId, "request_config", null, withdrawalForm()),
      ).resolves.toEqual({ ok: false, reason: "unavailable" });
    }
    expect(synthetic.fetchMock).not.toHaveBeenCalled();
  });

  it("rate limits repeated issuance and returns a bounded retry", async () => {
    const synthetic = harness();
    authenticate();
    for (let index = 0; index < 10; index += 1) {
      await expect(
        submitSetup(sessionId, familyId, `request_${index}`, null, withdrawalForm()),
      ).resolves.toEqual({ ok: true });
    }
    await expect(
      submitSetup(sessionId, familyId, "request_limited", null, withdrawalForm()),
    ).resolves.toEqual({ ok: false, reason: "rate_limited", retryAfterSeconds: 60 });
    expect(synthetic.fetchMock).toHaveBeenCalledTimes(10);
  });

  it("rejects authority changes and expired slots before any proof or name transmission", async () => {
    for (const options of [
      {
        familyGrant: {
          ...verifiedGrant,
          version: 3,
          authority: { allowed: true, grantId, grantVersion: 3 },
        },
      },
      { slot: { expiresAt: nowMs } },
    ] satisfies HarnessOptions[]) {
      const synthetic = harness(options);
      authenticate();
      await expect(
        submitSetup(sessionId, familyId, "request_activation", null, activationForm()),
      ).resolves.toEqual({ ok: false, reason: "stale" });
      expect(synthetic.calls.map((call) => call.path)).toEqual([
        "childSlots:current",
        "consentOps:current",
      ]);
      expect(JSON.stringify(synthetic.calls)).not.toContain("Synthetic Sprout");
      expect(verifyTokenMock).not.toHaveBeenCalled();
      expect(synthetic.stats.activationWrites).toBe(0);
    }
  });

  it("recovers a committed activation after a lost response without retransmitting the name", async () => {
    const synthetic = harness({ loss: "after-commit" });
    authenticate();

    await expect(
      submitSetup(sessionId, familyId, "request_activation", null, activationForm()),
    ).resolves.toEqual({ ok: true });
    await expect(
      submitSetup(sessionId, familyId, "request_activation", { ok: true }, activationForm()),
    ).resolves.toEqual({ ok: true });

    expect(synthetic.stats).toEqual({ activationWrites: 1, audits: 1, nameWrites: 1 });
    expect(synthetic.calls.filter((call) => call.path === "profiles:activateFirst")).toHaveLength(
      1,
    );
    expect(
      synthetic.calls.filter((call) => JSON.stringify(call.payload).includes("Synthetic Sprout")),
    ).toHaveLength(1);
  });

  it("recovers through the original request receipt when the immediate status read is unavailable", async () => {
    const synthetic = harness({ loss: "after-commit", statusFailsOnce: true });
    authenticate();

    await expect(
      submitSetup(sessionId, familyId, "request_activation", null, activationForm()),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
    const firstAttemptPaths = synthetic.calls.map((call) => call.path);
    expect(firstAttemptPaths).toEqual([
      "childSlots:current",
      "consentOps:current",
      "profiles:activateFirst",
      "profiles:activationStatus",
    ]);

    await expect(
      submitSetup(
        sessionId,
        familyId,
        "request_activation",
        { ok: false, reason: "unavailable" },
        activationForm(),
      ),
    ).resolves.toEqual({ ok: true });

    expect(synthetic.calls.map((call) => call.path)).toEqual([
      ...firstAttemptPaths,
      "profiles:activationStatus",
    ]);
    expect(synthetic.stats).toEqual({ activationWrites: 1, audits: 1, nameWrites: 1 });
    expect(
      synthetic.calls.filter((call) => JSON.stringify(call.payload).includes("Synthetic Sprout")),
    ).toHaveLength(1);
  });

  it("retries a failed-before-commit activation with a fresh proof and the same request ID", async () => {
    const synthetic = harness({ loss: "before-commit" });
    authenticate();

    await expect(
      submitSetup(sessionId, familyId, "request_activation", null, activationForm()),
    ).resolves.toEqual({ ok: false, reason: "unavailable" });
    await expect(
      submitSetup(
        sessionId,
        familyId,
        "request_activation",
        { ok: false, reason: "unavailable" },
        activationForm(),
      ),
    ).resolves.toEqual({ ok: true });

    const attempts = synthetic.calls.filter((call) => call.path === "profiles:activateFirst");
    expect(attempts).toHaveLength(2);
    expect(attempts[0].payload.requestId).toBe(attemptId);
    expect(attempts[1].payload.requestId).toBe(attemptId);
    expect(attempts[0].proof).not.toBe(attempts[1].proof);
    expect(synthetic.stats).toEqual({ activationWrites: 1, audits: 1, nameWrites: 1 });
  });

  it("collapses concurrent duplicate activation attempts into one committed profile", async () => {
    const synthetic = harness();
    authenticate();
    const [first, second] = await Promise.all([
      submitSetup(sessionId, familyId, "request_activation", null, activationForm()),
      submitSetup(sessionId, familyId, "request_activation", null, activationForm()),
    ]);

    expect(first).toEqual({ ok: true });
    expect(second).toEqual({ ok: true });
    expect(synthetic.stats.activationWrites).toBe(1);
    expect(synthetic.stats.audits).toBe(1);
    const proofs = synthetic.calls
      .filter((call) => call.path === "profiles:activateFirst")
      .map((call) => call.proof);
    expect(proofs.length).toBeGreaterThan(0);
    expect(new Set(proofs).size).toBe(proofs.length);
  });

  it("maps a redacted Convex reauthentication denial instead of treating it as success", async () => {
    const synthetic = harness({ rejectProof: true });
    authenticate();
    await expect(
      submitSetup(sessionId, familyId, "request_withdraw", null, withdrawalForm()),
    ).resolves.toEqual({ ok: false, reason: "recent_auth" });
    expect(synthetic.calls.map((call) => call.path)).toEqual(["consentOps:withdraw"]);
    expect(synthetic.stats.activationWrites).toBe(0);
  });

  it("keeps the proof out of the browser component source", () => {
    const client = readFileSync(
      new URL("../app/app/family/family-setup.tsx", import.meta.url),
      "utf8",
    );
    expect(client).not.toMatch(/recentAuthProof|issueWebActionProof|api\/adult\/reverification/);

    const actions = readFileSync(new URL("../app/app/family/actions.ts", import.meta.url), "utf8");
    expect(actions).toContain("issueWebActionAuthorization");
    expect(actions).toContain("recentAuthPayloadSchema");
  });
});

function clientAttempt(payload: FormData) {
  let accountIsCurrent = true;
  let formIsCurrent = true;
  const requestId = String(payload.get("requestId") ?? "client_attempt");
  payload.set("requestId", requestId);
  const preflight = vi.fn(
    (id: string, reference: Parameters<typeof preflightSetupActivation>[3], canPrompt: boolean) =>
      preflightSetupActivation(sessionId, familyId, id, reference, canPrompt),
  );
  const submit = vi.fn((command: FormData, canPrompt: boolean) =>
    submitSetup(sessionId, familyId, requestId, null, command, canPrompt),
  );
  const refreshSession = vi.fn(async () => true);
  const attempt = familySetupAttempt({
    form: payload,
    requestId,
    accountIsCurrent: () => accountIsCurrent,
    formIsCurrent: () => formIsCurrent,
    refreshSession,
    preflight,
    submit,
  });
  const prompt = vi.fn<(first: Result) => void>();
  const clerkRetry = async (run: () => Promise<Result>) => {
    const first = await run();
    if (!("clerk_error" in first)) return first;
    prompt(first);
    return run();
  };

  return {
    run: () => completeFamilySetup(clerkRetry, attempt),
    prompt,
    preflight,
    submit,
    refreshSession,
    switchAccount: () => {
      accountIsCurrent = false;
    },
    replaceForm: () => {
      formIsCurrent = false;
    },
  };
}

describe("adult family verification prompt", () => {
  it.each([
    [verifyForm, "consentOps:begin"],
    [renewalForm, "consentOps:renew"],
    [withdrawalForm, "consentOps:withdraw"],
  ] as const)(
    "retries %s once with a fresh signed session and the original request ID",
    async (formFactory, path) => {
      const synthetic = harness({ familyGrant: notStarted });
      authenticate({ sessionClaims: { fva: [5, 0] } });
      const flow = clientAttempt(formFactory());
      flow.prompt.mockImplementation(() => authenticate());

      await expect(flow.run()).resolves.toEqual({ ok: true });
      expect(flow.prompt).toHaveBeenCalledTimes(1);
      expect(flow.prompt).toHaveBeenCalledWith(
        expect.objectContaining({
          clerk_error: expect.objectContaining({
            metadata: { reverification: { level: "first_factor", afterMinutes: 5 } },
          }),
        }),
      );
      expect(flow.refreshSession).toHaveBeenCalledTimes(1);
      expect(
        flow.submit.mock.calls.map(([payload, canPrompt]) => [payload.get("requestId"), canPrompt]),
      ).toEqual([
        ["client_attempt", true],
        ["client_attempt", false],
      ]);
      expect(
        synthetic.calls.filter((call) => call.proof !== null).map((call) => call.path),
      ).toEqual([path]);
    },
  );

  it("sends the name only after a successful content-free preflight", async () => {
    const synthetic = harness();
    authenticate({ sessionClaims: { fva: [5, 0] } });
    const flow = clientAttempt(activationForm());
    flow.prompt.mockImplementation(() => {
      expect(flow.submit).not.toHaveBeenCalled();
      expect(JSON.stringify(synthetic.calls)).not.toContain("Synthetic Sprout");
      authenticate();
    });

    await expect(flow.run()).resolves.toEqual({ ok: true });
    const reference = { grantId, expectedVersion: String(verifiedGrant.version) };
    expect(flow.preflight.mock.calls).toEqual([
      [attemptId, reference, true],
      [attemptId, reference, false],
    ]);
    expect(flow.submit).toHaveBeenCalledTimes(1);
    expect(synthetic.stats).toEqual({ activationWrites: 1, audits: 1, nameWrites: 1 });
  });

  it.each([
    ["cancel", "verification_cancelled"],
    ["stale token", "recent_auth"],
    ["expired grant", "stale"],
    ["removed form", "stale"],
    ["account switch", "account_changed"],
    ["server session switch", "account_changed"],
  ] as const)("stops activation on %s before sending a name", async (scenario, reason) => {
    const synthetic = harness();
    authenticate({ sessionClaims: { fva: [5, 0] } });
    const flow = clientAttempt(activationForm());
    flow.prompt.mockImplementation(() => {
      switch (scenario) {
        case "cancel":
          throw new ClerkRuntimeError("synthetic cancellation", {
            code: "reverification_cancelled",
          });
        case "stale token":
          return;
        case "expired grant":
          synthetic.changeGrant({ ...verifiedGrant, expiresAt: nowMs });
          authenticate();
          return;
        case "removed form":
          flow.replaceForm();
          return;
        case "account switch":
          flow.switchAccount();
          return;
        case "server session switch":
          authenticate({ sessionSid: "session_other" });
      }
    });

    await expect(flow.run()).resolves.toEqual({ ok: false, reason });
    expect(flow.prompt).toHaveBeenCalledTimes(1);
    expect(flow.submit).not.toHaveBeenCalled();
    expect(JSON.stringify(synthetic.calls)).not.toContain("Synthetic Sprout");
  });

  it("keeps a verified command denied after the server rejects its proof twice", async () => {
    const synthetic = harness({ rejectProof: true });
    authenticate();
    const flow = clientAttempt(withdrawalForm());

    await expect(flow.run()).resolves.toEqual({ ok: false, reason: "recent_auth" });
    expect(flow.prompt).toHaveBeenCalledTimes(1);
    const writes = synthetic.calls.filter((call) => call.path === "consentOps:withdraw");
    expect(writes).toHaveLength(2);
    expect(writes[0].payload).toEqual(writes[1].payload);
    expect(writes[0].proof).not.toBe(writes[1].proof);
  });

  it("blocks a server session change between preflight and the activation action", async () => {
    const synthetic = harness();
    authenticate();
    const flow = clientAttempt(activationForm());
    flow.preflight.mockImplementationOnce(async (...args) => {
      const preflight = await preflightSetupActivation(sessionId, familyId, ...args);
      authenticate({ sessionSid: "session_other" });
      return preflight;
    });

    await expect(flow.run()).resolves.toEqual({ ok: false, reason: "account_changed" });
    expect(flow.prompt).not.toHaveBeenCalled();
    expect(synthetic.stats.nameWrites).toBe(0);
    expect(synthetic.calls.map((call) => call.path)).toEqual([
      "profiles:activationStatus",
      "childSlots:current",
      "consentOps:current",
    ]);
  });

  it("recovers an ambiguous activation through the receipt with no second name submission", async () => {
    const synthetic = harness({ loss: "after-commit" });
    authenticate();
    const first = clientAttempt(activationForm());
    const next = clientAttempt(activationForm());

    await expect(first.run()).resolves.toEqual({ ok: true });
    await expect(next.run()).resolves.toEqual({ ok: true });
    expect(next.submit).not.toHaveBeenCalled();
    expect(synthetic.stats).toEqual({ activationWrites: 1, audits: 1, nameWrites: 1 });
    expect(synthetic.calls.filter((call) => "displayName" in call.payload)).toHaveLength(1);
  });
});
