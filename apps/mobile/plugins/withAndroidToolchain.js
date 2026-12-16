const { withGradleProperties, withProjectBuildGradle } = require("expo/config-plugins");

const compileSdkKey = "android.compileSdkVersion";
const packagingExcludesKey = "android.packagingOptions.excludes";
// OkHttp's logging interceptor and JSpecify both ship this Java 9 OSGi metadata.
const osgiManifest = "META-INF/versions/9/OSGI-INF/MANIFEST.MF";
// API 36 requires AGP 8.9.1. Clerk's Compose compiler handles source information
// differently beginning with AGP 8.10.
const agpVersion = "8.9.1";
const agpClasspath =
  /^([ \t]*classpath\(['"]com\.android\.tools\.build:gradle)(?::[^'"]+)?(['"]\)[ \t]*)$/gm;

module.exports = function withAndroidToolchain(config) {
  config = withGradleProperties(config, (mod) => {
    const excludes = mod.modResults
      .filter((entry) => entry.type === "property" && entry.key === packagingExcludesKey)
      .flatMap((entry) => entry.value.split(","))
      .map((pattern) => pattern.trim())
      .filter((pattern) => pattern && pattern !== osgiManifest);
    excludes.push(osgiManifest);

    mod.modResults = mod.modResults.filter(
      (entry) =>
        entry.type !== "property" ||
        (entry.key !== compileSdkKey && entry.key !== packagingExcludesKey),
    );
    mod.modResults.push({ type: "property", key: compileSdkKey, value: "36" });
    mod.modResults.push({ type: "property", key: packagingExcludesKey, value: excludes.join(",") });
    return mod;
  });

  return withProjectBuildGradle(config, (mod) => {
    const gradle = mod.modResults;
    if (gradle.language !== "groovy" || [...gradle.contents.matchAll(agpClasspath)].length !== 1) {
      throw new Error(
        "StoryTime Android prebuild expected one AGP classpath in Groovy build.gradle",
      );
    }
    gradle.contents = gradle.contents.replace(agpClasspath, (_line, prefix, suffix) => {
      return `${prefix}:${agpVersion}${suffix}`;
    });
    return mod;
  });
};
