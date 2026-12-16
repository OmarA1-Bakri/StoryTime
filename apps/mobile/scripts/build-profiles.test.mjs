import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function readJson(relativePath) {
  return JSON.parse(readFileSync(new URL(relativePath, import.meta.url), "utf8"));
}

const { cli, build, submit } = readJson("../eas.json");
const { expo } = readJson("../app.json");
const mobile = readJson("../package.json");
const workspace = readJson("../../../package.json");
const { internal, simulator, production } = build;
const androidBeta = build["internal-beta-android"];

test("builds use committed source, local versions, and the workspace toolchain", () => {
  assert.match(cli.version, /^\d+\.\d+\.\d+$/);
  assert.equal(cli.requireCommit, true);
  assert.equal(cli.appVersionSource, "local");
  assert.match(expo.ios.buildNumber, /^\d+$/);
  assert.ok(Number.isInteger(expo.android.versionCode) && expo.android.versionCode > 0);
  for (const profile of [internal, production]) {
    const nodeMajor = workspace.engines.node.replace(/\.x$/, "");
    assert.match(profile.node, new RegExp(`^${nodeMajor}\\.\\d+\\.\\d+$`));
    assert.equal(profile.corepack, true);
    assert.equal(`pnpm@${profile.pnpm}`, workspace.packageManager);
  }
});

test("native profiles preserve StoryTime identity and the LiveKit development client", () => {
  assert.equal(expo.name, "StoryTime");
  assert.equal(expo.slug, "storytime");
  assert.equal(expo.scheme, "storytime");
  assert.equal(expo.ios.bundleIdentifier, "com.omarbakri.storytime");
  assert.equal(expo.android.package, "com.omarbakri.storytime");
  assert.ok(expo.plugins.includes("@livekit/react-native-expo-plugin"));
  assert.ok(mobile.dependencies["expo-dev-client"]);
  assert.match(mobile.scripts.dev, /\bexpo start --dev-client\b/);
});

test("internal device builds use the preview environment and installable development builds", () => {
  assert.equal(internal.developmentClient, true);
  assert.equal(internal.distribution, "internal");
  assert.equal(internal.environment, "preview");
  assert.equal(internal.credentialsSource, "remote");
  assert.equal(internal.android.buildType, "apk");
  assert.equal(internal.android.gradleCommand, undefined);
  assert.equal(internal.android.withoutCredentials, undefined);
  assert.equal(internal.ios.simulator, undefined);
  assert.equal(internal.ios.buildConfiguration, undefined);
});

test("simulator inherits the development client and selects the development environment", () => {
  assert.deepEqual(simulator, {
    extends: "internal",
    environment: "development",
    ios: { simulator: true },
  });
});

test("internal Android beta uses the preview environment and the standalone release APK task", () => {
  assert.ok(androidBeta, "internal-beta-android profile is missing");
  assert.equal(androidBeta.extends, undefined);
  assert.equal(androidBeta.ios, undefined);
  assert.equal(androidBeta.developmentClient, false);
  assert.equal(androidBeta.distribution, "internal");
  assert.equal(androidBeta.environment, "preview");
  assert.equal(androidBeta.autoIncrement, false);
  assert.equal(androidBeta.node, internal.node);
  assert.equal(androidBeta.corepack, internal.corepack);
  assert.equal(androidBeta.pnpm, internal.pnpm);
  assert.equal(androidBeta.config, undefined);
  assert.deepEqual(androidBeta.android, {
    image: "ubuntu-22.04-jdk-17-ndk-r26b",
    buildType: "apk",
  });
});

test("internal Android beta requires EAS signing and only disables dotenv in build env", () => {
  assert.ok(androidBeta, "internal-beta-android profile is missing");
  assert.equal(androidBeta.credentialsSource, "remote");
  assert.equal(androidBeta.withoutCredentials, undefined);
  assert.deepEqual(androidBeta.env, { EXPO_NO_DOTENV: "1" });
});

test("production builds are store releases with no local dotenv or submission profile", () => {
  assert.equal(production.extends, undefined);
  assert.equal(production.developmentClient, false);
  assert.equal(production.distribution, "store");
  assert.equal(production.environment, "production");
  assert.equal(production.credentialsSource, "remote");
  assert.equal(production.autoIncrement, false);
  assert.deepEqual(production.env, { EXPO_NO_DOTENV: "1" });
  assert.equal(production.android.buildType, "app-bundle");
  assert.equal(production.android.gradleCommand, undefined);
  assert.equal(production.android.withoutCredentials, undefined);
  assert.equal(production.ios.simulator, false);
  assert.equal(production.ios.buildConfiguration, "Release");
  assert.equal(submit, undefined);
});

test("each platform uses a named image instead of a moving SDK or latest alias", () => {
  assert.equal(internal.ios.image, "macos-sequoia-15.5-xcode-16.4");
  assert.equal(production.ios.image, "macos-tahoe-26.5-xcode-26.6");
  for (const profile of [internal, production]) {
    assert.equal(profile.android.image, "ubuntu-22.04-jdk-17-ndk-r26b");
  }
});
