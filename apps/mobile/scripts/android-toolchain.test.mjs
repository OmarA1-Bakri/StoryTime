import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import withAndroidToolchain from "../plugins/withAndroidToolchain.js";

const { expo } = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8"));
const packagingExcludesKey = "android.packagingOptions.excludes";
const osgiManifest = "META-INF/versions/9/OSGI-INF/MANIFEST.MF";
const gradle = {
  language: "groovy",
  contents: [
    "  dependencies {",
    "    classpath('com.android.tools.build:gradle')",
    "    classpath('com.facebook.react:react-native-gradle-plugin')",
    "  }",
  ].join("\n"),
};
const properties = [
  { type: "comment", value: "Template defaults" },
  { type: "property", key: "android.compileSdkVersion", value: "35" },
  { type: "property", key: "android.minSdkVersion", value: "24" },
  { type: "property", key: "android.targetSdkVersion", value: "35" },
  { type: "property", key: "android.ndkVersion", value: "27.1.12297006" },
  { type: "property", key: "android.compileSdkVersion", value: "34" },
];

function applyMod(name, results) {
  const mod = withAndroidToolchain({}).mods.android[name];
  return mod({
    modRequest: {},
    modResults: structuredClone(results),
    modRawConfig: {},
  }).then(({ modResults }) => modResults);
}

test("the Expo app registers an Android-only toolchain plugin", () => {
  assert.equal(
    expo.plugins.filter((plugin) => plugin === "./plugins/withAndroidToolchain").length,
    1,
  );
  assert.deepEqual(Object.keys(withAndroidToolchain({}).mods), ["android"]);
});

test("prebuild pins API 36 and adds the exact OSGi exclusion once", async () => {
  const updated = await applyMod("gradleProperties", properties);
  assert.deepEqual(updated, [
    ...properties.filter((entry) => entry.key !== "android.compileSdkVersion"),
    { type: "property", key: "android.compileSdkVersion", value: "36" },
    { type: "property", key: packagingExcludesKey, value: osgiManifest },
  ]);
  assert.deepEqual(await applyMod("gradleProperties", updated), updated);
});

test("prebuild preserves existing packaging rules and consolidates the OSGi exclusion", async () => {
  const otherRules = [
    {
      type: "property",
      key: "android.packagingOptions.merges",
      value: "META-INF/services/example",
    },
    { type: "property", key: "android.packagingOptions.pickFirsts", value: "META-INF/LICENSE" },
    { type: "property", key: "android.packagingOptions.doNotStrip", value: "**/libexample.so" },
  ];
  const updated = await applyMod("gradleProperties", [
    ...properties,
    ...otherRules,
    {
      type: "property",
      key: packagingExcludesKey,
      value: `META-INF/example.properties, ${osgiManifest},`,
    },
    {
      type: "property",
      key: packagingExcludesKey,
      value: ` ${osgiManifest}, META-INF/example.xml`,
    },
  ]);
  assert.deepEqual(updated, [
    ...properties.filter((entry) => entry.key !== "android.compileSdkVersion"),
    ...otherRules,
    { type: "property", key: "android.compileSdkVersion", value: "36" },
    {
      type: "property",
      key: packagingExcludesKey,
      value: `META-INF/example.properties,META-INF/example.xml,${osgiManifest}`,
    },
  ]);
  assert.deepEqual(await applyMod("gradleProperties", updated), updated);
});

test("prebuild pins the AGP classpath and reapplying the mod preserves the result", async () => {
  for (const lineEnding of ["\n", "\r\n"]) {
    const template = { ...gradle, contents: gradle.contents.replaceAll("\n", lineEnding) };
    const updated = await applyMod("projectBuildGradle", template);
    assert.deepEqual(updated, {
      ...template,
      contents: template.contents.replace(":gradle'", ":gradle:8.9.1'"),
    });
    assert.deepEqual(await applyMod("projectBuildGradle", updated), updated);
  }
});

test("an unfamiliar Gradle template fails instead of silently omitting the pin", async () => {
  for (const template of [
    { ...gradle, language: "kotlin" },
    { ...gradle, contents: "" },
    { ...gradle, contents: gradle.contents.repeat(2) },
  ]) {
    await assert.rejects(applyMod("projectBuildGradle", template), /expected one AGP classpath/);
  }
});
