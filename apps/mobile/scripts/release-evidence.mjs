import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const platforms = ["android", "ios"];
const requiredScenarios = [
  "launch-route-guards",
  "camera-microphone",
  "push-deep-links",
  "background-interruptions",
  "reconnect",
];
const commitPattern = /^[0-9a-f]{40}$/;
const digestPattern = /^(?!0{64}$)[0-9a-f]{64}$/;

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

function hasFields(value, fields) {
  return (
    value !== null &&
    typeof value === "object" &&
    Object.keys(value).length === fields.length &&
    fields.every((field) => Object.hasOwn(value, field))
  );
}

export function validateReleaseEvidence(evidence, commit, expo) {
  requireEvidence(
    hasFields(evidence, ["schemaVersion", "commit", "platforms"]) && evidence.schemaVersion === 1,
    "Release evidence must use schema version 1 and the documented fields.",
  );
  requireEvidence(
    commitPattern.test(commit) && evidence.commit === commit,
    "Release evidence must match the full current Git commit.",
  );
  requireEvidence(
    Array.isArray(evidence.platforms) && evidence.platforms.length === platforms.length,
    "Release evidence must contain one Android and one iOS entry.",
  );

  const artifactDigests = new Set();
  for (const platform of platforms) {
    const entries = evidence.platforms.filter((entry) => entry?.platform === platform);
    requireEvidence(
      entries.length === 1,
      `Release evidence must contain exactly one ${platform} entry.`,
    );
    const [entry] = entries;
    requireEvidence(
      hasFields(entry, [
        "platform",
        "deviceType",
        "environment",
        "mockCapabilities",
        "build",
        "reportSha256",
        "scenarios",
      ]) &&
        entry.deviceType === "physical" &&
        entry.environment === "synthetic-integration" &&
        entry.mockCapabilities === false,
      `${platform} evidence must specify a physical device, the synthetic integration environment, and mock capabilities disabled.`,
    );
    const native = expo[platform];
    const appId = platform === "ios" ? native.bundleIdentifier : native.package;
    const buildNumber = String(platform === "ios" ? native.buildNumber : native.versionCode);
    const { build } = entry;
    requireEvidence(
      hasFields(build, ["type", "signed", "appId", "version", "number", "sha256"]) &&
        build.type === "release" &&
        build.signed === true &&
        build.appId === appId &&
        build.version === expo.version &&
        build.number === buildNumber,
      `${platform} evidence must identify the signed release build configured at this commit.`,
    );
    for (const digest of [build.sha256, entry.reportSha256]) {
      requireEvidence(
        typeof digest === "string" && digestPattern.test(digest) && !artifactDigests.has(digest),
        `${platform} evidence must identify distinct build and report artifacts by SHA-256.`,
      );
      artifactDigests.add(digest);
    }

    requireEvidence(
      Array.isArray(entry.scenarios) && entry.scenarios.length === requiredScenarios.length,
      `${platform} evidence must include every required physical-device scenario exactly once.`,
    );
    for (const scenario of requiredScenarios) {
      const results = entry.scenarios.filter((result) => result?.id === scenario);
      const [result] = results;
      requireEvidence(
        results.length === 1 && hasFields(result, ["id", "result"]) && result.result === "passed",
        `${platform} scenario ${scenario} must appear exactly once with a passing result.`,
      );
    }
  }
}

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));

function git(...args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new Error("Could not read the release checkout state from Git.");
  }
}

function readEvidence(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("STORYTIME_RELEASE_EVIDENCE must name a readable UTF-8 JSON manifest.");
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const path = process.env.STORYTIME_RELEASE_EVIDENCE;
    requireEvidence(
      path,
      "Set STORYTIME_RELEASE_EVIDENCE to the signed physical-device evidence manifest.",
    );
    const evidence = readEvidence(path);
    const commit = git("rev-parse", "--verify", "HEAD");
    requireEvidence(
      git("status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none") === "",
      "Release evidence requires a clean checkout of the tested commit.",
    );
    const { expo } = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8"));
    validateReleaseEvidence(evidence, commit, expo);
    console.log(
      "Physical Android and iOS evidence is complete for this commit. Artifact authenticity requires separate review.",
    );
  } catch (error) {
    console.error(`Release evidence check failed. ${error.message}`);
    process.exitCode = 1;
  }
}
