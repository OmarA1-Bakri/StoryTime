import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { issueRecentAuthProof, type RecentAuthAction } from "@storytime/validators";
import { PHONE_SESSION } from "./fixtures/callDb";
import { GUARDIAN_ID, ISSUED_AT, identityFor, type TestContext } from "./fixtures/invitationDb";
import {
  lobby,
  lobbyCommand,
  presenceEvent,
  RECORDING_NOTICE_VERSION,
  request,
  setupRecordingTest,
  verificationArgs,
  type CallResult,
  type LobbyResult,
} from "./fixtures/recordingDb";

const { recentAuthReceiptRetentionMs } = await vi.importActual<{
  recentAuthReceiptRetentionMs: number;
}>("../../../convex/lib/recentAuth");

vi.mock("./_generated/server", async () => {
  const { internalMutationGeneric, mutationGeneric, queryGeneric } =
    await vi.importActual<typeof import("convex/server")>("convex/server");
  return {
    internalMutation: internalMutationGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  };
});

type Handler<Args, Output = unknown> = {
  _handler: (ctx: TestContext, args: Args) => Promise<Output>;
};
type RecordingAcceptArgs = Omit<ReturnType<typeof verificationArgs>, "callerConfirmed"> & {
  noticeVersion: string;
};
type ProofCommand = ReturnType<typeof verificationArgs> & { recentAuthProof?: string };
type RecordingHandoffArgs = ProofCommand;

const adultLobby = await vi.importActual<{
  verify: Handler<ProofCommand, LobbyResult>;
}>("../../../convex/adultLobby");
const recording = await vi.importActual<{
  accept: Handler<RecordingAcceptArgs, { recording: string }>;
  confirmHandoff: Handler<RecordingHandoffArgs, CallResult & { recording: "HANDOFF_CONFIRMED" }>;
}>("../../../convex/recordingOps");

const issuer = "https://synthetic.example";
const secret = "synthetic-lobby-reverification-secret-32-bytes";
const claims = {
  fva: [0, -1] as [number, number],
  iat: Math.floor(ISSUED_AT / 1000) - 10,
  exp: Math.floor(ISSUED_AT / 1000) + 110,
};
const error = (code: string) => ({ data: { code } });

type Fixture = Awaited<ReturnType<typeof setupRecordingTest>>;
let fixture: Fixture;

beforeEach(async () => {
  fixture = await setupRecordingTest();
  vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
  vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function adult(claimsOverride: Record<string, unknown> = {}) {
  return fixture.db.asAdult(GUARDIAN_ID, { issuer, sid: PHONE_SESSION, ...claimsOverride });
}

function supervisor() {
  return adult({ storytime_reauthenticated_at: ISSUED_AT });
}

async function issue(
  action: RecentAuthAction,
  payload: Record<string, unknown>,
  options: {
    claims?: unknown;
    nowMs?: number;
    subject?: string;
    sid?: string;
  } = {},
) {
  const proof = await issueRecentAuthProof({
    key: secret,
    identity: {
      issuer,
      subject: options.subject ?? identityFor(GUARDIAN_ID).subject,
      sid: options.sid ?? PHONE_SESSION,
    },
    environment: "test",
    action,
    payload,
    claims: options.claims ?? claims,
    nowMs: options.nowMs ?? Date.now(),
  });
  if (proof === null) throw new Error("Synthetic proof issuance unexpectedly failed");
  return proof;
}

async function digest(value: string) {
  const valueDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(valueDigest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function receipts() {
  return fixture.db.tables.recentAuthReceipts ?? [];
}

function verify(call: LobbyResult, proof?: string) {
  const args = verificationArgs(call);
  return fixture.invoke(
    adultLobby.verify,
    adult(),
    proof === undefined ? args : { ...args, recentAuthProof: proof },
  );
}

function record(event: ReturnType<typeof presenceEvent>) {
  return fixture.invoke(lobby.recordPresence, fixture.internal, event);
}

async function connect(createRequestId = request(1)) {
  const accepted = await fixture.claim(createRequestId);
  const room = await fixture.begin(accepted);
  await record(presenceEvent(room, "remote"));
  const connected = await record(presenceEvent(room, "nearby"));
  return { room, connected };
}

function handoffArgs(call: LobbyResult, requestId = request(203)): ProofCommand {
  return verificationArgs(call, requestId);
}

function confirmHandoff(call: LobbyResult, proof?: string, requestId = request(203)) {
  const args = handoffArgs(call, requestId);
  return fixture.invoke(
    recording.confirmHandoff,
    adult(),
    proof === undefined ? args : { ...args, recentAuthProof: proof },
  );
}

async function verifiedWithAcceptances() {
  const { connected } = await connect();
  const args = verificationArgs(connected);
  const verifyProof = await issue("adultLobby:verify", args);
  const verified = await fixture.invoke(adultLobby.verify, adult(), {
    ...args,
    recentAuthProof: verifyProof,
  });
  const acceptance = { ...lobbyCommand(verified), noticeVersion: RECORDING_NOTICE_VERSION };
  await fixture.invoke(recording.accept, fixture.db.caller, {
    ...acceptance,
    requestId: request(201),
  });
  await fixture.invoke(recording.accept, adult(), {
    ...acceptance,
    requestId: request(202),
  });
  return { connected, verified, verifyProof };
}

function expectDenied(promise: Promise<unknown>, code = "recent_authentication_required") {
  return expect(promise).rejects.toMatchObject(error(code));
}

describe("fresh proof for persisted adult-lobby verification", () => {
  it("verifies with a synthetic signed proof and consumes it exactly once", async () => {
    const { connected } = await connect();
    const args = verificationArgs(connected);
    const proof = await issue("adultLobby:verify", args);
    const verified = await fixture.invoke(adultLobby.verify, adult(), {
      ...args,
      recentAuthProof: proof,
    });

    expect(verified).toMatchObject({
      status: "ADULT_VERIFIED",
      version: connected.version + 1,
      authorityRevision: connected.authorityRevision,
    });
    expect(dbReceiptDigests()).toEqual([await digest(proof)]);
    expect(receipts()).toEqual([
      expect.objectContaining({
        createdAt: ISSUED_AT,
        expiresAt: ISSUED_AT + recentAuthReceiptRetentionMs,
      }),
    ]);
    expect(
      Object.keys(receipts()[0])
        .filter((key) => !key.startsWith("_"))
        .sort(),
    ).toEqual(["createdAt", "digest", "expiresAt"]);
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "call.lobby.verify"),
    ).toHaveLength(1);
    expect(fixture.db.storedJson()).not.toContain(proof);
    expect(fixture.db.storedJson()).not.toContain(PHONE_SESSION);

    await expectDenied(verify(connected, proof));
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "call.lobby.verify"),
    ).toHaveLength(1);

    // A fresh proof for the same command recovers a lost response without another domain write.
    const retryProof = await issue("adultLobby:verify", args);
    await expect(
      fixture.invoke(adultLobby.verify, adult(), { ...args, recentAuthProof: retryProof }),
    ).resolves.toEqual(verified);
    expect(receipts()).toHaveLength(2);
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "call.lobby.verify"),
    ).toHaveLength(1);
    expect(await fixture.db.db.get(connected.callId)).toMatchObject({ version: verified.version });
  });

  it("rejects a consumed proof replayed sequentially and concurrently", async () => {
    const { connected } = await connect();
    const args = verificationArgs(connected);
    const proof = await issue("adultLobby:verify", args);
    await fixture.invoke(adultLobby.verify, adult(), { ...args, recentAuthProof: proof });

    const replay = await Promise.allSettled([
      fixture.invoke(adultLobby.verify, adult(), { ...args, recentAuthProof: proof }),
      fixture.invoke(adultLobby.verify, adult(), { ...args, recentAuthProof: proof }),
    ]);
    expect(replay.filter((result) => result.status === "fulfilled")).toHaveLength(0);
    for (const result of replay) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") {
        expect(result.reason).toMatchObject(error("recent_authentication_required"));
      }
    }
    expect(receipts()).toHaveLength(1);
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "call.lobby.verify"),
    ).toHaveLength(1);
  });

  it("rejects a proof bound to another action, session or exact command", async () => {
    const { connected } = await connect();
    const args = verificationArgs(connected);
    const before = fixture.db.snapshot();

    const handoffProof = await issue("recordingOps:confirmHandoff", args);
    await expectDenied(verify(connected, handoffProof));

    const otherSession = await issue("adultLobby:verify", args, { sid: "sess_Other" });
    await expectDenied(verify(connected, otherSession));

    const otherSubject = await issue("adultLobby:verify", args, {
      subject: identityFor("user-other").subject,
    });
    await expectDenied(verify(connected, otherSubject));

    for (const altered of [
      { ...args, callId: "callSessions-other" },
      { ...args, expectedCallVersion: args.expectedCallVersion + 1 },
      { ...args, expectedAuthorityRevision: args.expectedAuthorityRevision + 1 },
      { ...args, requestId: request(111) },
    ]) {
      const proof = await issue("adultLobby:verify", altered);
      await expectDenied(verify(connected, proof));
    }
    expect(fixture.db.snapshot()).toEqual(before);
    expect(receipts()).toEqual([]);
  });

  it("requires an explicit confirmation in the signed command", async () => {
    const { connected } = await connect();
    const args = verificationArgs(connected);
    await expect(
      issueRecentAuthProof({
        key: secret,
        identity: {
          issuer,
          subject: identityFor(GUARDIAN_ID).subject,
          sid: PHONE_SESSION,
        },
        environment: "test",
        action: "adultLobby:verify",
        payload: { ...args, callerConfirmed: false },
        claims,
        nowMs: ISSUED_AT,
      }),
    ).resolves.toBeNull();

    const proof = await issue("adultLobby:verify", args);
    const before = fixture.db.snapshot();
    await expect(
      fixture.invoke(adultLobby.verify, adult(), {
        ...args,
        callerConfirmed: false,
        recentAuthProof: proof,
      }),
    ).rejects.toMatchObject(error("call_lobby_confirmation_required"));
    expect(fixture.db.snapshot()).toEqual(before);
    expect(receipts()).toEqual([]);
  });

  it("denies a stale proof after the room version changes on disconnect and reconnect", async () => {
    const { room, connected } = await connect();
    const staleArgs = verificationArgs(connected);
    const staleProof = await issue("adultLobby:verify", staleArgs);

    await record({ ...presenceEvent(room, "remote"), kind: "left", eventId: "remote-left" });
    vi.setSystemTime(ISSUED_AT + 1);
    const reconnected = await record(
      presenceEvent(room, "remote", {
        connectionId: "replacement-connection",
        eventId: "replacement-join",
      }),
    );
    expect(reconnected).toMatchObject({ status: "ADULT_LOBBY" });
    const before = fixture.db.snapshot();

    await expectDenied(
      fixture.invoke(adultLobby.verify, adult(), {
        ...staleArgs,
        recentAuthProof: staleProof,
      }),
      "call_version_conflict",
    );
    expect(fixture.db.snapshot()).toEqual(before);

    const freshArgs = verificationArgs(reconnected);
    const freshProof = await issue("adultLobby:verify", freshArgs);
    await expect(
      fixture.invoke(adultLobby.verify, adult(), {
        ...freshArgs,
        recentAuthProof: freshProof,
      }),
    ).resolves.toMatchObject({ status: "ADULT_VERIFIED" });
  });

  it("preserves the trusted-claim path only when no proof is supplied", async () => {
    const { connected } = await connect();
    const args = verificationArgs(connected);
    const before = fixture.db.snapshot();
    const valid = await issue("adultLobby:verify", args);
    for (const proof of ["not-a-proof", `${valid}x`]) {
      await expect(
        fixture.invoke(adultLobby.verify, supervisor(), { ...args, recentAuthProof: proof }),
      ).rejects.toMatchObject(error("recent_authentication_required"));
    }
    expect(fixture.db.snapshot()).toEqual(before);
    expect(receipts()).toEqual([]);

    await expect(
      fixture.invoke(adultLobby.verify, supervisor(), verificationArgs(connected)),
    ).resolves.toMatchObject({ status: "ADULT_VERIFIED" });
    expect(receipts()).toEqual([]);
  });

  it("rolls back proof consumption when persistence fails and commits one retry", async () => {
    const { connected } = await connect();
    const args = verificationArgs(connected);
    const proof = await issue("adultLobby:verify", args);
    const before = fixture.db.snapshot();
    fixture.db.failNextAudit();
    await expect(
      fixture.invoke(adultLobby.verify, adult(), { ...args, recentAuthProof: proof }),
    ).rejects.toThrow("synthetic audit write failure");
    expect(fixture.db.snapshot()).toEqual(before);
    expect(receipts()).toEqual([]);

    await expect(
      fixture.invoke(adultLobby.verify, adult(), { ...args, recentAuthProof: proof }),
    ).resolves.toMatchObject({ status: "ADULT_VERIFIED" });
    expect(receipts()).toHaveLength(1);
  });

  it("enforces the exact proof expiry boundary", async () => {
    const { connected } = await connect();
    const args = verificationArgs(connected);
    const shortClaims = {
      fva: [0, -1],
      iat: claims.iat,
      exp: Math.floor(ISSUED_AT / 1000) + 20,
    };
    const proof = await issue("adultLobby:verify", args, { claims: shortClaims });
    vi.setSystemTime(ISSUED_AT + 19_999);
    await expect(
      fixture.invoke(adultLobby.verify, adult(), { ...args, recentAuthProof: proof }),
    ).resolves.toMatchObject({ status: "ADULT_VERIFIED" });
  });

  it("rejects a proof at its exact expiry with no writes", async () => {
    fixture = await setupRecordingTest();
    vi.stubEnv("STORYTIME_REAUTH_SECRET", secret);
    vi.stubEnv("CLERK_JWT_ISSUER_DOMAIN", issuer);
    const { connected } = await connect();
    const args = verificationArgs(connected);
    const proof = await issue("adultLobby:verify", args, {
      claims: { fva: [0, -1], iat: claims.iat, exp: Math.floor(ISSUED_AT / 1000) + 20 },
    });
    vi.setSystemTime(ISSUED_AT + 20_000);
    const before = fixture.db.snapshot();
    await expectDenied(verify(connected, proof));
    expect(fixture.db.snapshot()).toEqual(before);
    expect(receipts()).toEqual([]);
  });

  it("denies verification in production before proof consumption", async () => {
    const { connected } = await connect();
    const proof = await issue("adultLobby:verify", verificationArgs(connected));
    vi.stubEnv("APP_ENV", "production");
    const before = fixture.db.snapshot();
    await expect(
      fixture.invoke(adultLobby.verify, adult(), {
        ...verificationArgs(connected),
        recentAuthProof: proof,
      }),
    ).rejects.toMatchObject(error("calls_unavailable"));
    expect(fixture.db.snapshot()).toEqual(before);
    expect(receipts()).toEqual([]);
  });
});

describe("fresh proof for recording handoff", () => {
  it("confirms handoff with its own proof and consumes it exactly once", async () => {
    const { verified, verifyProof } = await verifiedWithAcceptances();
    const args = handoffArgs(verified);
    const proof = await issue("recordingOps:confirmHandoff", args);
    const committed = await confirmHandoff(verified, proof);

    expect(committed).toMatchObject({
      recording: "HANDOFF_CONFIRMED",
      version: verified.version + 1,
      authorityRevision: verified.authorityRevision + 1,
      handoff: { consentGrantVersion: 2 },
    });
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(1);
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "recording.handoff"),
    ).toHaveLength(1);
    expect(dbReceiptDigests()).toEqual(
      expect.arrayContaining([await digest(verifyProof), await digest(proof)]),
    );
    expect(receipts()).toHaveLength(2);
    expect(fixture.db.storedJson()).not.toContain(proof);
    expect(fixture.db.storedJson()).not.toContain(verifyProof);

    await expectDenied(confirmHandoff(verified, proof));
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(1);

    const retryProof = await issue("recordingOps:confirmHandoff", args);
    await expect(confirmHandoff(verified, retryProof)).resolves.toEqual(committed);
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(1);
    expect(
      fixture.db.tables.auditLogs.filter((row) => row.action === "recording.handoff"),
    ).toHaveLength(1);
    expect(receipts()).toHaveLength(3);
  });

  it("rejects a proof issued for adult verification instead of handoff", async () => {
    const { verified } = await verifiedWithAcceptances();
    const verificationProof = await issue("adultLobby:verify", handoffArgs(verified));
    const before = fixture.db.snapshot();
    await expectDenied(confirmHandoff(verified, verificationProof));
    expect(fixture.db.snapshot()).toEqual(before);
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("keeps both acceptance checks behind a valid handoff proof", async () => {
    const { connected } = await connect();
    const verifyArgs = verificationArgs(connected);
    const verifyProof = await issue("adultLobby:verify", verifyArgs);
    const verified = await fixture.invoke(adultLobby.verify, adult(), {
      ...verifyArgs,
      recentAuthProof: verifyProof,
    });
    const handoffProof = await issue("recordingOps:confirmHandoff", handoffArgs(verified));
    const before = fixture.db.snapshot();
    await expectDenied(confirmHandoff(verified, handoffProof), "recording_acceptance_required");
    expect(fixture.db.snapshot()).toEqual(before);
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(0);
    expect(receipts()).toHaveLength(1);
  });

  it("rolls back handoff proof consumption when persistence fails and commits one retry", async () => {
    const { verified } = await verifiedWithAcceptances();
    const args = handoffArgs(verified);
    const proof = await issue("recordingOps:confirmHandoff", args);
    const before = fixture.db.snapshot();
    fixture.db.failNextAudit();
    await expect(confirmHandoff(verified, proof)).rejects.toThrow("synthetic audit write failure");
    expect(fixture.db.snapshot()).toEqual(before);
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(0);
    expect(receipts()).toHaveLength(1);

    await expect(confirmHandoff(verified, proof)).resolves.toMatchObject({
      recording: "HANDOFF_CONFIRMED",
    });
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(1);
    expect(receipts()).toHaveLength(2);
  });

  it("never falls back to a trusted claim when a supplied proof is invalid", async () => {
    const { verified } = await verifiedWithAcceptances();
    const args = handoffArgs(verified);
    const proof = await issue("recordingOps:confirmHandoff", args);
    const tampered = `${proof.slice(0, -1)}${proof.endsWith("0") ? "1" : "0"}`;
    const before = fixture.db.snapshot();
    for (const supplied of ["not-a-proof", tampered]) {
      await expect(
        fixture.invoke(recording.confirmHandoff, supervisor(), {
          ...args,
          recentAuthProof: supplied,
        }),
      ).rejects.toMatchObject(error("recent_authentication_required"));
    }
    expect(fixture.db.snapshot()).toEqual(before);
    expect(fixture.db.tables.recordingHandoffs).toHaveLength(0);
  });

  it("denies handoff in production before proof consumption", async () => {
    const { verified } = await verifiedWithAcceptances();
    const proof = await issue("recordingOps:confirmHandoff", handoffArgs(verified));
    vi.stubEnv("APP_ENV", "production");
    const before = fixture.db.snapshot();
    await expectDenied(confirmHandoff(verified, proof), "recording_unavailable");
    expect(fixture.db.snapshot()).toEqual(before);
    expect(fixture.db.tables.recentAuthReceipts).toHaveLength(1);
  });
});

function dbReceiptDigests() {
  return receipts().map((receipt) => String(receipt.digest));
}
