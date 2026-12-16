const deviceIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const simulatorIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const adbStatePattern =
  /^(?:device|offline|unauthorized|authorizing|connecting|bootloader|recovery|sideload|rescue|host|unknown|no permissions(?: .*)?)$/;
const integrationAppId = "com.omarbakri.storytime.integration";
const fixtureCallIdPattern = /^[a-z0-9]{32,128}$/;

function succeeded(result) {
  return !result.error && result.status === 0;
}

function discoverAndroid(run) {
  const result = run("adb", ["devices"]);
  if (result.error?.code === "ENOENT") return [];
  if (!succeeded(result)) throw new Error("adb devices failed. Check adb and device access.");

  const [header, ...rows] = result.stdout.trim().split(/\r?\n/);
  if (header !== "List of devices attached") {
    throw new Error("Unexpected adb devices output.");
  }

  const devices = new Map();
  for (const row of rows) {
    const [, id, state] = /^(\S+)\s+(.+)$/.exec(row.trim()) ?? [];
    if (!deviceIdPattern.test(id) || !adbStatePattern.test(state) || devices.has(id)) {
      throw new Error("Unexpected adb devices output.");
    }
    devices.set(id, state);
  }
  return [...devices].filter(([, state]) => state === "device").map(([id]) => id);
}

function discoverIos(run, hostPlatform) {
  if (hostPlatform !== "darwin") return [];

  const result = run("xcrun", ["simctl", "list", "devices", "booted", "--json"]);
  if (!succeeded(result)) {
    throw new Error("iOS simulator discovery failed. Check Xcode and xcrun simctl.");
  }

  try {
    const { devices } = JSON.parse(result.stdout);
    if (!devices || typeof devices !== "object" || Array.isArray(devices)) throw new Error();

    const ids = new Set();
    const booted = [];
    for (const [runtime, entries] of Object.entries(devices)) {
      if (!runtime.startsWith("com.apple.CoreSimulator.SimRuntime.iOS-")) continue;
      if (!Array.isArray(entries)) throw new Error();
      for (const { state, udid, isAvailable } of entries) {
        if (
          !simulatorIdPattern.test(udid) ||
          typeof state !== "string" ||
          (isAvailable !== undefined && typeof isAvailable !== "boolean") ||
          ids.has(udid)
        ) {
          throw new Error();
        }
        ids.add(udid);
        if (state === "Booted" && isAvailable !== false) booted.push(udid);
      }
    }
    return booted;
  } catch {
    throw new Error("Unexpected iOS simulator discovery output.");
  }
}

function selectDevice(platform, available, requested) {
  if (requested) return available.includes(requested) ? { platform, device: requested } : null;
  if (available.length > 1) {
    throw new Error(`Multiple ready ${platform} targets. Set MAESTRO_DEVICE_ID to one exact ID.`);
  }
  return available.length === 1 ? { platform, device: available[0] } : null;
}

function requireAndroidHardware(run, device) {
  const emulatorError = "Physical mode requires an Android hardware device. Select its adb serial.";
  if (device.startsWith("emulator-")) throw new Error(emulatorError);

  const readProperty = (name) => {
    const result = run("adb", ["-s", device, "shell", "getprop", name]);
    if (!succeeded(result)) {
      throw new Error(
        "Unable to check Android hardware. Check the selected device's adb connection.",
      );
    }
    return result.stdout.trim();
  };
  for (const name of ["ro.boot.qemu", "ro.kernel.qemu"]) {
    const value = readProperty(name);
    if (value === "1") throw new Error(emulatorError);
    if (value !== "" && value !== "0") {
      throw new Error("Unexpected Android emulator property. Hardware could not be verified.");
    }
  }
  const hardware = readProperty("ro.hardware");
  if (!/^[A-Za-z\d._-]+$/.test(hardware)) {
    throw new Error("Android hardware property is unavailable. Hardware could not be verified.");
  }
  if (/ranchu|goldfish|cutf|cuttlefish|vsoc|vbox|virtio|qemu|^(?:android_)?sdk/i.test(hardware)) {
    throw new Error(emulatorError);
  }
}

export function runMaestro({ run, env, hostPlatform, hasSuiteConfig, log }) {
  const appId = env.MAESTRO_APP_ID ?? "com.omarbakri.storytime";
  const platform = env.MAESTRO_PLATFORM?.toLowerCase();
  const device = env.MAESTRO_DEVICE_ID;
  const physical = env.MAESTRO_REQUIRE_PHYSICAL ?? "0";
  const suite = env.MAESTRO_SUITE ?? "smoke";
  const authenticated = suite === "authenticated";
  const fixture = env.MAESTRO_AUTH_FIXTURE;
  const crossFamilyCallId = env.MAESTRO_CROSS_FAMILY_CALL_ID;

  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(appId)) throw new Error("Invalid MAESTRO_APP_ID.");
  if (device !== undefined && !deviceIdPattern.test(device)) {
    throw new Error("MAESTRO_DEVICE_ID must be one exact device ID.");
  }
  if (platform && !["android", "ios"].includes(platform)) {
    throw new Error("MAESTRO_PLATFORM must be either android or ios.");
  }
  if (!["0", "1"].includes(physical)) {
    throw new Error("MAESTRO_REQUIRE_PHYSICAL must be 0 or 1.");
  }
  if (suite !== "smoke" && !authenticated) {
    throw new Error("MAESTRO_SUITE must be either smoke or authenticated.");
  }
  if (authenticated) {
    if (fixture !== "synthetic-integration") {
      throw new Error(
        "Authenticated flows require MAESTRO_AUTH_FIXTURE=synthetic-integration after preparing the fixture in docs/mobile-device-verification.md.",
      );
    }
    if (!platform || !device || (platform === "ios" && !simulatorIdPattern.test(device))) {
      throw new Error(
        "Authenticated flows require MAESTRO_PLATFORM and an exact MAESTRO_DEVICE_ID (Android serial or iOS simulator UUID).",
      );
    }
    if (appId !== integrationAppId) {
      throw new Error(`Authenticated flows require MAESTRO_APP_ID=${integrationAppId}.`);
    }
    if (typeof crossFamilyCallId !== "string" || !fixtureCallIdPattern.test(crossFamilyCallId)) {
      throw new Error("Set MAESTRO_CROSS_FAMILY_CALL_ID to an existing synthetic Convex call ID.");
    }
  } else if (fixture !== undefined || crossFamilyCallId !== undefined) {
    throw new Error(
      "Select MAESTRO_SUITE=authenticated or unset the authenticated fixture variables before running state-clearing smoke flows.",
    );
  }
  if (physical === "1" && platform === "ios") {
    throw new Error(
      "Maestro here supports iOS simulators. Run the signed build on a physical iPhone with Xcode and execute the matrix in docs/mobile-device-verification.md.",
    );
  }
  if (physical === "1" && (platform !== "android" || !device)) {
    throw new Error(
      "Physical mode requires MAESTRO_PLATFORM=android and an exact MAESTRO_DEVICE_ID.",
    );
  }
  const suitePath = authenticated ? ".maestro/authenticated" : ".maestro";
  if (!hasSuiteConfig(suitePath)) throw new Error(`Maestro ${suite} suite config is missing.`);

  const version = run("maestro", ["--version"]);
  if (!succeeded(version)) {
    throw new Error(
      "Maestro CLI is unavailable. Install it from https://docs.maestro.dev/maestro-cli/how-to-install-maestro-cli and ensure maestro is on PATH.",
    );
  }

  let target;
  if (platform !== "ios") target = selectDevice("android", discoverAndroid(run), device);
  if (!target && platform !== "android") {
    target = selectDevice("ios", discoverIos(run, hostPlatform), device);
  }
  if (!target) {
    const reason = device
      ? "The requested device is absent or unavailable."
      : "No supported target is ready.";
    throw new Error(
      `${reason} Check adb devices for Android or boot an iOS simulator on macOS. Set MAESTRO_PLATFORM and MAESTRO_DEVICE_ID to select a target.`,
    );
  }
  if (physical === "1") requireAndroidHardware(run, target.device);

  const android = target.platform === "android";
  const appCheck = android
    ? run("adb", ["-s", target.device, "shell", "pm", "path", appId])
    : run("xcrun", ["simctl", "get_app_container", target.device, appId]);
  const appFound = android
    ? /^package:\S+/m.test(appCheck.stdout)
    : Boolean(appCheck.stdout?.trim());
  if (!succeeded(appCheck) || !appFound) {
    throw new Error(
      `Could not confirm ${appId} on the selected ${target.platform} target. Check the device connection and install the StoryTime build configured for the test environment.`,
    );
  }

  const scope = authenticated
    ? `authenticated synthetic integration${physical === "1" ? ", physical Android only" : ""}`
    : physical === "1"
      ? "physical Android only"
      : "smoke";
  const flowEnv = ["--env", `MAESTRO_APP_ID=${appId}`];
  if (authenticated) flowEnv.push("--env", `MAESTRO_CROSS_FAMILY_CALL_ID=${crossFamilyCallId}`);
  log(
    `Running Maestro ${version.stdout.trim()} on ${target.platform} target ${target.device} (${scope}).`,
  );
  const result = run(
    "maestro",
    ["--platform", target.platform, "--device", target.device, "test", suitePath, ...flowEnv],
    { stdio: "inherit", encoding: undefined },
  );
  if (result.error) throw new Error(`Maestro could not start: ${result.error.message}`);
  if (result.status === 0)
    log(
      `Maestro passed on the selected device (${scope}). See docs/mobile-device-verification.md for release evidence.`,
    );
  return result.status ?? 1;
}
