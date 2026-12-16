import { Buffer } from "node:buffer";
import { createHash, KeyObject, timingSafeEqual, verify } from "node:crypto";
import { TextDecoder } from "node:util";

const MAX_LEDGER_BYTES = 192 * 1024;
const MAX_DECISIONS = 32;
const REJECTED = "restore_source_rejected";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const bindingFields = ["environment", "originDeployment", "snapshotId"];
const gateFields = [
  ...bindingFields,
  "isolatedDeployment",
  "snapshotWatermark",
  "requiredWatermark",
  "ledgerSha256",
];
const ledgerFields = [...bindingFields, "schemaVersion", "through", "decisions"];
const decisionFields = ["scope", "sequence", "decidedAt", "requestId"];
const targetIdentifiers = {
  account: ["userId", "authSubject"],
  chapter: ["chapterId", "familyId", "profileId", "callId", "requestedByUserId"],
  profile: ["profileId", "familyId", "ownerUserId", "requestedByUserId", "deviceId"],
};
const profileTimeFields = ["profileCreatedAt", "minimizedAt"];
const uuidV4 = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

function requireValid(condition) {
  if (!condition) throw new Error(REJECTED);
}

function hasExactFields(value, fields) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

function isIdentifier(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function isWatermark(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_DECISIONS;
}

function isTimestamp(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function parseLedger(bytes) {
  const json = decoder.decode(bytes);
  const ledger = JSON.parse(json);
  const objectKeys = [];
  // JSON.parse accepts duplicate members. Check the authenticated text before using its values.
  for (const [token, key] of json.matchAll(/("(?:[^"\\]|\\.)*")\s*:|"(?:[^"\\]|\\.)*"|[{}]/g)) {
    if (token === "{") objectKeys.push(new Set());
    else if (token === "}") objectKeys.pop();
    else if (key !== undefined) {
      const name = JSON.parse(key);
      const keys = objectKeys.at(-1);
      requireValid(!keys.has(name));
      keys.add(name);
    }
  }
  return ledger;
}

function verifyCoverage(ledger, expected) {
  requireValid(
    hasExactFields(ledger, ledgerFields) &&
      ledger.schemaVersion === 1 &&
      bindingFields.every((field) => ledger[field] === expected[field]) &&
      ledger.through === expected.requiredWatermark &&
      Array.isArray(ledger.decisions) &&
      ledger.decisions.length === ledger.through,
  );

  const targets = new Set();
  for (const [index, decision] of ledger.decisions.entries()) {
    const scope = decision?.scope;
    requireValid(scope === "account" || scope === "chapter" || scope === "profile");
    const identifiers = targetIdentifiers[scope];
    const fields = [...decisionFields, ...identifiers];
    if (scope === "profile") fields.push(...profileTimeFields);
    requireValid(
      hasExactFields(decision, fields) &&
        decision.sequence === index + 1 &&
        isTimestamp(decision.decidedAt) &&
        isIdentifier(decision.requestId) &&
        identifiers.every((field) => isIdentifier(decision[field])),
    );
    if (scope === "profile") {
      const { requestId, profileCreatedAt, decidedAt, minimizedAt } = decision;
      requireValid(
        uuidV4.test(requestId) &&
          isTimestamp(profileCreatedAt) &&
          profileCreatedAt <= decidedAt &&
          (minimizedAt === null || (isTimestamp(minimizedAt) && decidedAt <= minimizedAt)),
      );
    }
    const target = `${scope}:${decision[identifiers[0]]}`;
    requireValid(!targets.has(target));
    targets.add(target);
  }
}

/**
 * The public key and current checkpoint covering all scopes must come from trusted channels.
 * @param {{ledgerBytes: Buffer, signature: Buffer, publicKey: KeyObject,
 *   expected: import("../../convex/lib/restoreTombstones.ts").RestoreTombstoneGate & {ledgerSha256: string}}} input
 * @returns {import("../../convex/lib/restoreTombstones.ts").RestoreTombstoneLedger}
 */
export function verifyRestoreSource(input) {
  try {
    const { ledgerBytes, signature, publicKey, expected } = input;
    requireValid(
      Buffer.isBuffer(ledgerBytes) &&
        ledgerBytes.length > 0 &&
        ledgerBytes.length <= MAX_LEDGER_BYTES &&
        Buffer.isBuffer(signature) &&
        signature.length === 64 &&
        publicKey instanceof KeyObject &&
        publicKey.type === "public" &&
        publicKey.asymmetricKeyType === "ed25519" &&
        hasExactFields(expected, gateFields) &&
        (expected.environment === "development" || expected.environment === "test") &&
        isIdentifier(expected.originDeployment) &&
        isIdentifier(expected.snapshotId) &&
        isIdentifier(expected.isolatedDeployment) &&
        expected.isolatedDeployment !== expected.originDeployment &&
        isWatermark(expected.snapshotWatermark) &&
        isWatermark(expected.requiredWatermark) &&
        expected.snapshotWatermark <= expected.requiredWatermark &&
        typeof expected.ledgerSha256 === "string" &&
        /^[a-f0-9]{64}$/i.test(expected.ledgerSha256),
    );

    const bytes = Buffer.from(ledgerBytes);
    const digest = createHash("sha256").update(bytes).digest();
    requireValid(timingSafeEqual(digest, Buffer.from(expected.ledgerSha256, "hex")));
    requireValid(verify(null, bytes, publicKey, signature));

    const ledger = parseLedger(bytes);
    verifyCoverage(ledger, expected);
    return ledger;
  } catch {
    throw new Error(REJECTED);
  }
}
