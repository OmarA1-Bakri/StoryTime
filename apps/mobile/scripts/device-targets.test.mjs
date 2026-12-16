import assert from "node:assert/strict";
import { test } from "node:test";
import { runMaestro } from "./device-targets.mjs";

const appId = "com.omarbakri.storytime";
const integrationAppId = "com.omarbakri.storytime.integration";
const crossFamilyCallId = "j57z21v8g42c7xx00000000000000000";
const iphone = "5B6D77EF-2AE9-47D0-9A62-70A1ABBC5FA2";
const otherIphone = "6B6D77EF-2AE9-47D0-9A62-70A1ABBC5FA2";
const authenticatedAndroid = {
  MAESTRO_SUITE: "authenticated",
  MAESTRO_AUTH_FIXTURE: "synthetic-integration",
  MAESTRO_APP_ID: integrationAppId,
  MAESTRO_PLATFORM: "android",
  MAESTRO_DEVICE_ID: "phone",
  MAESTRO_CROSS_FAMILY_CALL_ID: crossFamilyCallId,
};
const physicalAndroid = {
  MAESTRO_PLATFORM: "android",
  MAESTRO_DEVICE_ID: "phone",
  MAESTRO_REQUIRE_PHYSICAL: "1",
};

function command(name, args, stdout = "", status = 0) {
  return { name, args, result: { status, stdout } };
}

const version = command("maestro", ["--version"], "2.0.0\n");
const android = (rows) => command("adb", ["devices"], `List of devices attached\r\n${rows}\r\n`);
const ios = (devices) =>
  command(
    "xcrun",
    ["simctl", "list", "devices", "booted", "--json"],
    JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-18-0": devices } }),
  );
const install = (device, stdout = "package:/apps/storytime/base.apk\n", id = appId) =>
  command("adb", ["-s", device, "shell", "pm", "path", id], stdout);
const container = (device, stdout = "/applications/StoryTime.app\n", id = appId) =>
  command("xcrun", ["simctl", "get_app_container", device, id], stdout);
const prop = (name, value, status = 0) =>
  command("adb", ["-s", "phone", "shell", "getprop", name], value, status);
const flow = (platform, device, status = 0, id = appId, authenticated = false) => ({
  ...command(
    "maestro",
    [
      "--platform",
      platform,
      "--device",
      device,
      "test",
      authenticated ? ".maestro/authenticated" : ".maestro",
      "--env",
      `MAESTRO_APP_ID=${id}`,
      ...(authenticated ? ["--env", `MAESTRO_CROSS_FAMILY_CALL_ID=${crossFamilyCallId}`] : []),
    ],
    "",
    status,
  ),
  options: { stdio: "inherit", encoding: undefined },
});

function fixture(t, replies, options = {}) {
  const pending = [...replies];
  const messages = [];
  const configs = [];
  t.after(() => assert.equal(pending.length, 0, "All expected subprocess calls were made"));
  return {
    messages,
    configs,
    run: () =>
      runMaestro({
        run(name, args, callOptions) {
          const next = pending.shift();
          assert.ok(next, `Unexpected subprocess: ${name} ${args.join(" ")}`);
          assert.deepEqual([name, args, callOptions], [next.name, next.args, next.options]);
          return next.result;
        },
        env: {},
        hostPlatform: "darwin",
        hasSuiteConfig(suitePath) {
          configs.push(suitePath);
          return true;
        },
        log: (message) => messages.push(message),
        ...options,
      }),
  };
}

test("default smoke prefers the sole ready Android target and pins every operation", (t) => {
  const emulator = "emulator-5554";
  const { run, messages, configs } = fixture(t, [
    version,
    android(`offline-phone\toffline\r\n${emulator}\tdevice`),
    install(emulator),
    flow("android", emulator),
  ]);
  assert.equal(run(), 0);
  assert.deepEqual(configs, [".maestro"]);
  assert.match(messages[1], /selected device \(smoke\)/);
});

test("authenticated mode selects only the integration suite on the exact Android target", (t) => {
  const { run, messages, configs } = fixture(
    t,
    [
      version,
      android("other-phone\tdevice\nphone\tdevice"),
      install("phone", "package:/fixture/base.apk", integrationAppId),
      flow("android", "phone", 0, integrationAppId, true),
    ],
    { env: authenticatedAndroid },
  );
  assert.equal(run(), 0);
  assert.deepEqual(configs, [".maestro/authenticated"]);
  assert.match(messages[1], /authenticated synthetic integration/);
  assert.ok(messages.every((message) => !message.includes(crossFamilyCallId)));
});

test("authenticated mode selects the exact iOS simulator and propagates a flow failure", (t) => {
  const { run, messages } = fixture(
    t,
    [
      version,
      ios([
        { udid: otherIphone, state: "Booted" },
        { udid: iphone, state: "Booted" },
      ]),
      container(iphone, "/applications/StoryTime.app\n", integrationAppId),
      flow("ios", iphone, 7, integrationAppId, true),
    ],
    { env: { ...authenticatedAndroid, MAESTRO_PLATFORM: "ios", MAESTRO_DEVICE_ID: iphone } },
  );
  assert.equal(run(), 7);
  assert.equal(messages.length, 1);
});

test("authenticated mode fails before tooling when its workspace is missing", (t) => {
  const { run } = fixture(t, [], {
    env: authenticatedAndroid,
    hasSuiteConfig: (suitePath) => suitePath === ".maestro",
  });
  assert.throws(run, /authenticated suite config is missing/);
});

test("authenticated fixture preflight rejects invalid inputs before targeting any device", (t) => {
  const cases = [
    [{ MAESTRO_SUITE: "authentication" }, /MAESTRO_SUITE must be either/],
    [{ MAESTRO_SUITE: undefined }, /unset the authenticated fixture variables/],
    [{ MAESTRO_AUTH_FIXTURE: undefined }, /MAESTRO_AUTH_FIXTURE=synthetic-integration/],
    [{ MAESTRO_AUTH_FIXTURE: "production" }, /MAESTRO_AUTH_FIXTURE=synthetic-integration/],
    [{ MAESTRO_PLATFORM: undefined }, /require MAESTRO_PLATFORM and an exact MAESTRO_DEVICE_ID/],
    [{ MAESTRO_DEVICE_ID: undefined }, /require MAESTRO_PLATFORM and an exact MAESTRO_DEVICE_ID/],
    [{ MAESTRO_PLATFORM: "ios" }, /iOS simulator UUID/],
    [{ MAESTRO_APP_ID: undefined }, /MAESTRO_APP_ID=com\.omarbakri\.storytime\.integration/],
    [{ MAESTRO_CROSS_FAMILY_CALL_ID: undefined }, /an existing synthetic Convex call ID/],
    [
      { MAESTRO_CROSS_FAMILY_CALL_ID: "storytime://call/incoming" },
      /an existing synthetic Convex call ID/,
    ],
    [
      { MAESTRO_CROSS_FAMILY_CALL_ID: `${crossFamilyCallId}\n` },
      /an existing synthetic Convex call ID/,
    ],
  ];
  for (const [overrides, error] of cases) {
    const { run } = fixture(t, [], { env: { ...authenticatedAndroid, ...overrides } });
    assert.throws(run, error);
  }
});

test("an explicit Android ID selects exactly that device and honors the app ID override", (t) => {
  const id = "com.storytime.test";
  const { run } = fixture(
    t,
    [
      version,
      android("emulator-5554\tdevice\nphone\tdevice"),
      install("phone", "package:/fixture/base.apk", id),
      flow("android", "phone", 0, id),
    ],
    { env: { MAESTRO_PLATFORM: "ANDROID", MAESTRO_DEVICE_ID: "phone", MAESTRO_APP_ID: id } },
  );
  assert.equal(run(), 0);
});

test("an absent Android ID never selects another ready device", (t) => {
  const { run } = fixture(t, [version, android("another-phone\tdevice")], {
    env: { MAESTRO_PLATFORM: "android", MAESTRO_DEVICE_ID: "phone" },
  });
  assert.throws(run, /requested device is absent or unavailable/);
});

test("an unauthorized Android ID is unavailable", (t) => {
  const { run } = fixture(t, [version, android("phone\tunauthorized")], {
    env: { MAESTRO_PLATFORM: "android", MAESTRO_DEVICE_ID: "phone" },
  });
  assert.throws(run, /requested device is absent or unavailable/);
});

test("multiple ready Android devices require an explicit ID", (t) => {
  const { run } = fixture(t, [version, android("phone\tdevice\nother\tdevice")]);
  assert.throws(run, /Multiple ready android targets/);
});

test("a failed adb discovery stops with an actionable error", (t) => {
  const { run } = fixture(t, [version, command("adb", ["devices"], "", 3)]);
  assert.throws(run, /adb devices failed/);
});

test("malformed adb discovery stops before app checks", (t) => {
  const { run } = fixture(t, [version, android("phone\tunexpected state")]);
  assert.throws(run, /Unexpected adb devices output/);
});

test("default smoke falls back to one booted iOS simulator when adb is absent", (t) => {
  const adbMissing = {
    ...command("adb", ["devices"]),
    result: { error: { code: "ENOENT" }, status: null, stdout: null },
  };
  const { run } = fixture(t, [
    version,
    adbMissing,
    ios([{ udid: iphone, state: "Booted" }]),
    container(iphone),
    flow("ios", iphone),
  ]);
  assert.equal(run(), 0);
});

test("an exact booted iOS ID can select among several booted simulators", (t) => {
  const { run } = fixture(
    t,
    [
      version,
      ios([
        { udid: otherIphone, state: "Booted" },
        { udid: iphone, state: "Booted" },
      ]),
      container(iphone),
      flow("ios", iphone),
    ],
    { env: { MAESTRO_DEVICE_ID: iphone, MAESTRO_PLATFORM: "ios" } },
  );
  assert.equal(run(), 0);
});

test("a requested iOS ID must be booted itself", (t) => {
  const { run } = fixture(
    t,
    [
      version,
      ios([
        { udid: iphone, state: "Shutdown" },
        { udid: otherIphone, state: "Booted" },
      ]),
    ],
    { env: { MAESTRO_DEVICE_ID: iphone, MAESTRO_PLATFORM: "ios" } },
  );
  assert.throws(run, /requested device is absent or unavailable/);
});

test("an absent iOS ID fails even when another simulator is booted", (t) => {
  const { run } = fixture(t, [version, ios([{ udid: otherIphone, state: "Booted" }])], {
    env: { MAESTRO_DEVICE_ID: iphone, MAESTRO_PLATFORM: "ios" },
  });
  assert.throws(run, /requested device is absent or unavailable/);
});

test("multiple booted iOS simulators require an explicit ID", (t) => {
  const { run } = fixture(
    t,
    [
      version,
      ios([
        { udid: otherIphone, state: "Booted" },
        { udid: iphone, state: "Booted" },
      ]),
    ],
    { env: { MAESTRO_PLATFORM: "ios" } },
  );
  assert.throws(run, /Multiple ready ios targets/);
});

test("malformed iOS discovery is rejected", (t) => {
  const { run } = fixture(t, [version, ios([{ state: "Booted" }])], {
    env: { MAESTRO_PLATFORM: "ios" },
  });
  assert.throws(run, /Unexpected iOS simulator discovery output/);
});

test("Android app check fails on the selected device before Maestro runs", (t) => {
  const { run } = fixture(t, [version, android("phone\tdevice"), install("phone", "")]);
  assert.throws(run, /Could not confirm .* on the selected android target/);
});

test("iOS app check fails on the selected simulator before Maestro runs", (t) => {
  const { run } = fixture(
    t,
    [version, ios([{ udid: iphone, state: "Booted" }]), container(iphone, "")],
    {
      env: { MAESTRO_PLATFORM: "ios" },
    },
  );
  assert.throws(run, /Could not confirm .* on the selected ios target/);
});

test("physical Android mode validates hardware and reports its one-platform scope", (t) => {
  const { run, messages } = fixture(
    t,
    [
      version,
      android("emulator-5554\tdevice\nphone\tdevice"),
      prop("ro.boot.qemu", ""),
      prop("ro.kernel.qemu", "0"),
      prop("ro.hardware", "tensor"),
      install("phone"),
      flow("android", "phone"),
    ],
    { env: physicalAndroid },
  );
  assert.equal(run(), 0);
  assert.match(messages[1], /physical Android only/);
});

test("physical mode rejects a standard emulator serial", (t) => {
  const { run } = fixture(t, [version, android("emulator-5554\tdevice")], {
    env: { ...physicalAndroid, MAESTRO_DEVICE_ID: "emulator-5554" },
  });
  assert.throws(run, /requires an Android hardware device/);
});

test("physical mode rejects a virtual Android device with a non-emulator serial", (t) => {
  const { run } = fixture(
    t,
    [version, android("phone\tdevice"), prop("ro.boot.qemu", ""), prop("ro.kernel.qemu", "1")],
    { env: physicalAndroid },
  );
  assert.throws(run, /requires an Android hardware device/);
});

test("physical mode rejects virtual hardware even with unset QEMU properties", (t) => {
  const { run } = fixture(
    t,
    [
      version,
      android("phone\tdevice"),
      prop("ro.boot.qemu", ""),
      prop("ro.kernel.qemu", ""),
      prop("ro.hardware", "ranchu"),
    ],
    { env: physicalAndroid },
  );
  assert.throws(run, /requires an Android hardware device/);
});

test("physical mode fails when the hardware probe fails", (t) => {
  const { run } = fixture(t, [version, android("phone\tdevice"), prop("ro.boot.qemu", "", 1)], {
    env: physicalAndroid,
  });
  assert.throws(run, /Unable to check Android hardware/);
});

test("physical iOS is refused with directions before discovery or Maestro", (t) => {
  const { run } = fixture(t, [], {
    env: { MAESTRO_PLATFORM: "ios", MAESTRO_DEVICE_ID: iphone, MAESTRO_REQUIRE_PHYSICAL: "1" },
  });
  assert.throws(run, /physical iPhone with Xcode/);
});

test("physical mode requires an explicit Android ID", (t) => {
  const { run } = fixture(t, [], {
    env: { MAESTRO_PLATFORM: "android", MAESTRO_REQUIRE_PHYSICAL: "1" },
  });
  assert.throws(run, /requires MAESTRO_PLATFORM=android and an exact MAESTRO_DEVICE_ID/);
});

test("the mode flag rejects typos instead of silently running smoke", (t) => {
  const { run } = fixture(t, [], { env: { MAESTRO_REQUIRE_PHYSICAL: "true" } });
  assert.throws(run, /MAESTRO_REQUIRE_PHYSICAL must be 0 or 1/);
});

test("the runner preserves Maestro's failure status and omits the pass message", (t) => {
  const { run, messages } = fixture(t, [
    version,
    android("phone\tdevice"),
    install("phone"),
    flow("android", "phone", 7),
  ]);
  assert.equal(run(), 7);
  assert.equal(messages.length, 1);
});

test("Maestro interrupted without an exit status fails the run", (t) => {
  const { run, messages } = fixture(t, [
    version,
    android("phone\tdevice"),
    install("phone"),
    flow("android", "phone", null),
  ]);
  assert.equal(run(), 1);
  assert.equal(messages.length, 1);
});
