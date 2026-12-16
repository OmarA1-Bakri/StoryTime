import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const appRoot = fileURLToPath(new URL("../", import.meta.url));
const expoLink = join(appRoot, "node_modules", "expo");
const expoRoot = realpathSync(expoLink);
const requireFromExpo = createRequire(join(expoRoot, "package.json"));
const autolinker = dirname(requireFromExpo.resolve("expo-modules-autolinking/package.json"));
const { loadConfigAsync } = requireFromExpo(join(autolinker, "build/reactNativeConfig/config"));
const { resolveDependencyConfigAsync } = requireFromExpo(
  join(autolinker, "build/reactNativeConfig/reactNativeConfig"),
);

test("Android autolinking imports the Expo package class through the pnpm link", async () => {
  assert.notEqual(expoLink, expoRoot);
  const config = await loadConfigAsync(appRoot);
  const expectedImport = "import expo.modules.ExpoModulesPackage;";
  const canonical = await resolveDependencyConfigAsync("android", "expo", expoRoot, null);
  const linked = await resolveDependencyConfigAsync("android", "expo", expoLink, config);
  assert.equal(canonical?.platforms?.android?.packageImportPath, expectedImport);
  assert.equal(linked?.platforms?.android?.packageImportPath, expectedImport);
  assert.equal(linked?.platforms?.android?.packageInstance, "new ExpoModulesPackage()");
  const source = readFileSync(
    join(expoRoot, "android/src/main/java/expo/modules/ExpoModulesPackage.kt"),
    "utf8",
  );
  assert.match(source, /^package expo\.modules$/m);
  assert.match(source, /^class ExpoModulesPackage\b/m);
});

test("the Expo override is scoped to Android", async () => {
  const config = await loadConfigAsync(appRoot);
  assert.deepEqual(Object.keys(config.dependencies.expo.platforms), ["android"]);
  const before = await resolveDependencyConfigAsync("ios", "expo", expoLink, null);
  assert.ok(before?.platforms?.ios);
  assert.deepEqual(await resolveDependencyConfigAsync("ios", "expo", expoLink, config), before);
});
