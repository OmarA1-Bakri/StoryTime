import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { test } from "node:test";
import { verifyRestoreSource } from "./verify-source.mjs";

function fixturePrivateKey(seedByte) {
  const ed25519Pkcs8Prefix = Buffer.from("302e020100300506032b657004220420", "hex");
  return createPrivateKey({
    key: Buffer.concat([ed25519Pkcs8Prefix, Buffer.alloc(32, seedByte)]),
    format: "der",
    type: "pkcs8",
  });
}

const signingKey = fixturePrivateKey(1);
const publicKey = createPublicKey(signingKey);
const gate = {
  environment: "test",
  originDeployment: "origin-fixture",
  isolatedDeployment: "isolated-fixture",
  snapshotId: "snapshot-fixture",
  snapshotWatermark: 1,
  requiredWatermark: 2,
};
const ledger = {
  schemaVersion: 1,
  environment: gate.environment,
  originDeployment: gate.originDeployment,
  snapshotId: gate.snapshotId,
  through: 2,
  decisions: [
    {
      scope: "account",
      sequence: 1,
      decidedAt: 1_700_000_000_000,
      requestId: "request-one",
      userId: "fixture-user-A",
      authSubject: "fixture-subject-private",
    },
    {
      scope: "chapter",
      sequence: 2,
      decidedAt: 1_700_000_000_001,
      requestId: "request-two",
      chapterId: "fixture-chapter",
      familyId: "fixture-family",
      profileId: "fixture-profile",
      callId: "fixture-call",
      requestedByUserId: "fixture-user-B",
    },
  ],
};

function signedFixture(ledgerBytes, expectedGate = gate) {
  return {
    ledgerBytes,
    signature: sign(null, ledgerBytes, signingKey),
    publicKey,
    expected: {
      ...expectedGate,
      ledgerSha256: createHash("sha256").update(ledgerBytes).digest("hex"),
    },
  };
}

const json = JSON.stringify(ledger);
const fixture = signedFixture(Buffer.from(json));
const profileDecision = {
  scope: "profile",
  sequence: 3,
  decidedAt: 1_700_000_000_002,
  requestId: "a1b2c3d4-0000-4000-8000-000000000001",
  profileId: ledger.decisions[1].profileId,
  familyId: ledger.decisions[1].familyId,
  ownerUserId: "fixture-user-A",
  requestedByUserId: "fixture-user-A",
  deviceId: "fixture-device",
  profileCreatedAt: 1_700_000_000_000,
  minimizedAt: null,
};
const mixedGate = { ...gate, requiredWatermark: 3 };
const mixedLedger = { ...ledger, through: 3, decisions: [...ledger.decisions, profileDecision] };

function signedMixedFixture(decision = profileDecision) {
  const source = { ...mixedLedger, decisions: [...ledger.decisions, decision] };
  return signedFixture(Buffer.from(JSON.stringify(source)), mixedGate);
}

function assertRejected(input) {
  assert.throws(
    () => verifyRestoreSource(input),
    (error) => {
      assert.equal(error.name, "Error");
      assert.equal(error.message, "restore_source_rejected");
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(error.stack, /fixture-subject-private|request-one|fixture-family/);
      return true;
    },
  );
}

test("authenticates exact bytes and returns the decoded version 1 ledger", () => {
  assert.deepEqual(verifyRestoreSource(fixture), ledger);
  const formatted = Buffer.from(`${JSON.stringify(ledger, null, 2)}\r\n`);
  assert.deepEqual(verifyRestoreSource(signedFixture(formatted)), ledger);
  assertRejected({ ...signedFixture(formatted), signature: fixture.signature });
});

test("authenticates mixed decisions with nullable minimization and inclusive profile timing bounds", () => {
  for (const decision of [
    profileDecision,
    { ...profileDecision, minimizedAt: profileDecision.decidedAt + 1 },
    {
      ...profileDecision,
      profileCreatedAt: profileDecision.decidedAt,
      minimizedAt: profileDecision.decidedAt,
    },
  ]) {
    assert.deepEqual(verifyRestoreSource(signedMixedFixture(decision)), {
      ...mixedLedger,
      decisions: [...ledger.decisions, decision],
    });
  }
});

test("rejects malformed authenticated profile records", () => {
  for (const change of [
    { scope: "constructor" },
    { requestId: "legacy-request-id" },
    { requestId: "a1b2c3d4-0000-7000-8000-000000000001" },
    { requestId: "a1b2c3d4-0000-4000-7000-000000000001" },
    { profileId: "" },
    { familyId: "fixture family" },
    { ownerUserId: "owner@example.test" },
    { requestedByUserId: 1 },
    { deviceId: "x".repeat(129) },
    { minimizedAt: undefined },
    { lease: "fixture-lease" },
  ]) {
    assertRejected(signedMixedFixture({ ...profileDecision, ...change }));
  }
  const bytes = signedMixedFixture().ledgerBytes.toString("utf8");
  assertRejected(
    signedFixture(
      Buffer.from(bytes.replace('"minimizedAt":null', '"minimizedAt":null,"minimizedAt":null')),
      mixedGate,
    ),
  );
});

test("rejects authenticated profile timestamps outside their positive safe integer bounds", () => {
  for (const field of ["profileCreatedAt", "decidedAt", "minimizedAt"]) {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1700000000002"]) {
      assertRejected(signedMixedFixture({ ...profileDecision, [field]: value }));
    }
  }
  for (const change of [
    { profileCreatedAt: null },
    { decidedAt: null },
    { profileCreatedAt: profileDecision.decidedAt + 1 },
    { minimizedAt: profileDecision.decidedAt - 1 },
  ]) {
    assertRejected(signedMixedFixture({ ...profileDecision, ...change }));
  }
});

test("rejects a repeated profile target with a different request ID", () => {
  const source = {
    ...mixedLedger,
    through: 4,
    decisions: [
      ...mixedLedger.decisions,
      { ...profileDecision, sequence: 4, requestId: "a1b2c3d4-0000-4000-8000-000000000002" },
    ],
  };
  assertRejected(
    signedFixture(Buffer.from(JSON.stringify(source)), { ...mixedGate, requiredWatermark: 4 }),
  );
});

test("requires the current checkpoint to cover the profile decision and bind its exact bytes", () => {
  const current = signedMixedFixture();
  assertRejected({ ...fixture, expected: current.expected });
  const omitted = signedFixture(fixture.ledgerBytes, mixedGate);
  assertRejected(omitted);
  const substituted = signedMixedFixture({ ...profileDecision, deviceId: "another-device" });
  assertRejected({ ...substituted, expected: current.expected });
  assertRejected({ ...substituted, signature: current.signature });
});

test("accepts independently checkpointed zero and 32 decision ledgers", () => {
  for (const count of [0, 32]) {
    const decisions = Array.from({ length: count }, (_, index) => ({
      ...ledger.decisions[1],
      sequence: index + 1,
      requestId: `request-${index}`,
      chapterId: `chapter-${index}`,
    }));
    const source = { ...ledger, through: count, decisions };
    const expected = { ...gate, snapshotWatermark: 0, requiredWatermark: count };
    assert.deepEqual(
      verifyRestoreSource(signedFixture(Buffer.from(JSON.stringify(source)), expected)),
      source,
    );
  }
});

test("rejects other public keys, private keys and key material outside a KeyObject", () => {
  assertRejected({ ...fixture, publicKey: createPublicKey(fixturePrivateKey(2)) });
  assertRejected({ ...fixture, publicKey: signingKey });
  assertRejected({ ...fixture, publicKey: publicKey.export({ type: "spki", format: "pem" }) });
});

test("rejects missing, incorrect and malformed checkpoint digests", () => {
  for (const ledgerSha256 of [undefined, "0".repeat(64), "x".repeat(64), "0".repeat(63)]) {
    assertRejected({ ...fixture, expected: { ...fixture.expected, ledgerSha256 } });
  }
});

test("rejects same-length substituted decisions even when signed by the trusted key", () => {
  const substituted = Buffer.from(json.replace("fixture-user-A", "fixture-user-C"));
  assert.equal(substituted.length, fixture.ledgerBytes.length);
  const substitution = signedFixture(substituted);
  assertRejected({ ...substitution, signature: fixture.signature });
  assertRejected({ ...substitution, expected: fixture.expected });
});

test("rejects a stale signed ledger, missing decisions, gaps and repeated targets", () => {
  const [account, chapter] = ledger.decisions;
  for (const source of [
    { ...ledger, through: 1, decisions: [account] },
    { ...ledger, decisions: [account] },
    { ...ledger, decisions: [chapter, account] },
    { ...ledger, decisions: [account, { ...chapter, sequence: 3 }] },
    { ...ledger, decisions: [account, { ...account, sequence: 2 }] },
  ]) {
    assertRejected(signedFixture(Buffer.from(JSON.stringify(source))));
  }
});

test("rejects incorrect binding, source reuse and invalid checkpoint watermarks", () => {
  for (const change of [
    { environment: "development" },
    { environment: "production" },
    { originDeployment: "another-origin" },
    { snapshotId: "another-snapshot" },
    { isolatedDeployment: gate.originDeployment },
    { isolatedDeployment: "" },
    { snapshotWatermark: 3 },
    { snapshotWatermark: -1 },
    { requiredWatermark: 2.5 },
    { requiredWatermark: 0 },
  ]) {
    assertRejected({ ...fixture, expected: { ...fixture.expected, ...change } });
  }
});

test("rejects truncated bytes, truncated signatures and non-Buffer data", () => {
  assertRejected({ ...fixture, ledgerBytes: fixture.ledgerBytes.subarray(0, -1) });
  assertRejected({ ...fixture, signature: fixture.signature.subarray(0, -1) });
  assertRejected({ ...fixture, ledgerBytes: new Uint8Array(fixture.ledgerBytes) });
  assertRejected({ ...fixture, signature: new Uint8Array(fixture.signature) });
});

test("rejects authenticated malformed UTF-8, JSON, duplicate keys and unexpected fields", () => {
  for (const bytes of [
    Buffer.from(json.slice(0, -1)),
    Buffer.concat([Buffer.from(json.slice(0, -1)), Buffer.from([0xff, 0x7d])]),
    Buffer.from(`{"th\\u0072ough":2,${json.slice(1)}`),
    Buffer.from(json.replace('"sequence":1', '"sequence":1,"sequence":1')),
    Buffer.from(JSON.stringify({ ...ledger, publicKey: "untrusted-key" })),
    Buffer.from(JSON.stringify({ ...ledger, schemaVersion: 2 })),
    Buffer.from(json.replace('"scope":"account"', '"scope":"account","receipt":"private"')),
    Buffer.from(json.replace('"sequence":1', '"sequence":"1"')),
    Buffer.from(json.replace('"request-one"', '""')),
    Buffer.from(json.replace('"fixture-user-A"', '"fixture-user-A\\n"')),
    Buffer.from(json.replace("1700000000000", "9007199254740992")),
  ]) {
    assertRejected(signedFixture(bytes));
  }
});

test("rejects byte and decision overflow without truncation", () => {
  const oversized = Buffer.concat([fixture.ledgerBytes, Buffer.alloc(192 * 1024, " ")]);
  assertRejected(signedFixture(oversized));
  const decisions = Array.from({ length: 33 }, (_, index) => ({
    ...ledger.decisions[0],
    sequence: index + 1,
    userId: `account-${index}`,
  }));
  const bytes = Buffer.from(JSON.stringify({ ...ledger, through: 33, decisions }));
  assertRejected(signedFixture(bytes));
  assertRejected(signedFixture(bytes, { ...gate, requiredWatermark: 33 }));
});

test("sanitizes failures from malformed arguments and cryptographic input", () => {
  assertRejected(undefined);
  assertRejected({ ...fixture, signature: Buffer.alloc(64) });
  assertRejected({ ...fixture, ledgerBytes: Buffer.from('{"fixture-subject-private":') });
  const invalid = signedFixture(Buffer.from('{"fixture-subject-private":'));
  assertRejected(invalid);
});
