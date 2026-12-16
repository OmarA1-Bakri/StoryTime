import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { validateReleaseEvidence } from "./release-evidence.mjs";

const commit = "a".repeat(40);
const { expo } = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8"));

function evidenceFixture() {
  return {
    schemaVersion: 1,
    commit,
    platforms: ["android", "ios"].map((platform, index) => ({
      platform,
      deviceType: "physical",
      environment: "synthetic-integration",
      mockCapabilities: false,
      build: {
        type: "release",
        signed: true,
        appId: platform === "android" ? expo.android.package : expo.ios.bundleIdentifier,
        version: expo.version,
        number: platform === "android" ? String(expo.android.versionCode) : expo.ios.buildNumber,
        sha256: String(index + 1).repeat(64),
      },
      reportSha256: String(index + 3).repeat(64),
      scenarios: [
        "launch-route-guards",
        "camera-microphone",
        "push-deep-links",
        "background-interruptions",
        "reconnect",
      ].map((id) => ({ id, result: "passed" })),
    })),
  };
}

test("accepts complete synthetic evidence for both signed physical platforms", () => {
  assert.doesNotThrow(() => validateReleaseEvidence(evidenceFixture(), commit, expo));
});

test("rejects a malformed manifest or unknown schema", () => {
  for (const evidence of [null, {}, { schemaVersion: 2 }, { ...evidenceFixture(), note: "" }]) {
    assert.throws(() => validateReleaseEvidence(evidence, commit, expo), /schema version/);
  }
});

test("rejects stale or abbreviated commits", () => {
  for (const staleCommit of ["b".repeat(40), commit.slice(0, 7)]) {
    const evidence = { ...evidenceFixture(), commit: staleCommit };
    assert.throws(() => validateReleaseEvidence(evidence, commit, expo), /current Git commit/);
  }
});

test("rejects missing, unexpected, or duplicate platforms", () => {
  const evidence = evidenceFixture();
  const [android] = evidence.platforms;
  for (const platforms of [[android], [android, android], [android, { platform: "web" }]]) {
    assert.throws(() => validateReleaseEvidence({ ...evidence, platforms }, commit, expo), /entry/);
  }
});

test("rejects simulators, other environments, and enabled or unspecified mock capabilities", () => {
  for (const overrides of [
    { deviceType: "simulator" },
    { environment: "development" },
    { mockCapabilities: true },
    { mockCapabilities: undefined },
  ]) {
    const evidence = evidenceFixture();
    Object.assign(evidence.platforms[1], overrides);
    assert.throws(() => validateReleaseEvidence(evidence, commit, expo), /physical device/);
  }
});

test("rejects unsigned, development, or mismatched builds", () => {
  for (const overrides of [
    { type: "development" },
    { signed: false },
    { appId: "com.example.other" },
    { version: "0.0.0" },
    { number: "0" },
  ]) {
    const evidence = evidenceFixture();
    Object.assign(evidence.platforms[0].build, overrides);
    assert.throws(() => validateReleaseEvidence(evidence, commit, expo), /signed release build/);
  }
});

test("rejects malformed, placeholder, or reused artifact digests", () => {
  for (const reportSha256 of ["not-a-digest", "0".repeat(64), "1".repeat(64), "3".repeat(64)]) {
    const evidence = evidenceFixture();
    evidence.platforms[1].reportSha256 = reportSha256;
    assert.throws(
      () => validateReleaseEvidence(evidence, commit, expo),
      /distinct build and report/,
    );
  }
});

test("rejects missing, skipped, failed, unexpected, or duplicate scenarios", () => {
  const evidence = evidenceFixture();
  const scenarios = evidence.platforms[1].scenarios;
  const [first, ...remaining] = scenarios;
  for (const invalid of [
    remaining,
    [{ ...first, result: "skipped" }, ...remaining],
    [{ ...first, result: "failed" }, ...remaining],
    [{ ...first, id: "other" }, ...remaining],
    [remaining[0], ...remaining],
  ]) {
    evidence.platforms[1].scenarios = invalid;
    assert.throws(() => validateReleaseEvidence(evidence, commit, expo), /scenario/);
  }
});

test("CLI fails closed without a manifest", () => {
  const entrypoint = fileURLToPath(new URL("./release-evidence.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [entrypoint], {
    env: { ...process.env, STORYTIME_RELEASE_EVIDENCE: "" },
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Set STORYTIME_RELEASE_EVIDENCE/);
  assert.equal(result.stdout, "");
});
