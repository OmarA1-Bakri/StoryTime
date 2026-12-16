# Mobile device verification

## Maestro smoke

`corepack pnpm test:e2e:mobile` runs the signed-out Maestro smoke against one installed StoryTime build by default. The two smoke flows clear app state and cover launch and unauthenticated route guards. Install the development or test build configured for the synthetic Clerk and Convex environment and make Maestro available on `PATH`.

With no overrides, the runner prefers a ready Android target. If none is ready, it can use a booted iOS simulator on macOS. When several targets on the selected platform are ready, set `MAESTRO_DEVICE_ID` to one exact identifier. If a selected device is offline or missing, or the app is absent on that device, the runner fails.

- Set `MAESTRO_PLATFORM` to `android` or `ios` to restrict discovery to that platform.
- Get the Android serial from `adb devices` or the iOS simulator UUID from `xcrun simctl list devices booted`.
- Override `MAESTRO_APP_ID` if the installed build uses a different identifier. The default is `com.omarbakri.storytime`.

The root `check:device` alias invokes the same runner. The release gate requires the evidence manifest below, the ordinary `check` gates, and this single-target smoke. The ordinary `check` gates run the mobile script unit tests without hardware.

## Authenticated integration suite

The authenticated suite is an explicit opt-in. Prepare these fixtures on an authorized Android device/emulator or a booted iOS simulator on macOS before running it.

1. Install a dedicated integration build with the Android package or iOS bundle ID `com.omarbakri.storytime.integration`, retaining the `storytime` URL scheme for normal OAuth and incoming links. The checked-in app ID is for the regular build. Use an isolated integration build configuration and a test target where only the integration app handles `storytime` links. Verify the installed artifact uses the dedicated Clerk and Convex integration deployments, the matching `test` call environment, and synthetic data with mock capabilities disabled. The runner checks the installed app ID. You verify the build's embedded configuration and provenance.
2. On that device, sign in through the app's normal adult OAuth flow with a synthetic adult in Family A. Complete the current family notices in the app. Prepare one accessible synthetic family with an empty Vault, register the phone through Family calls, and leave it with no active call. Keep the same authenticated session for the run. An absent session or missing or stale notice receipt fails the flow before navigation.
3. In the same integration deployment, confirm that a valid synthetic call exists for Family B, with a recipient device belonging to a different adult. Keep the call valid during the run and record the fixture verification privately. Copy only its opaque Convex `callSessions` ID into `MAESTRO_CROSS_FAMILY_CALL_ID`. The denial UI is intentionally identical for a missing record, so an invented or expired ID cannot establish cross-family isolation. The run performs no sign-in, notice acceptance, or call actions.

Run from the repository root in a separate shell after fixture preparation. Use the Android adb serial or the exact booted iOS simulator UUID on macOS.

```bash
MAESTRO_SUITE=authenticated MAESTRO_AUTH_FIXTURE=synthetic-integration \
  MAESTRO_APP_ID=com.omarbakri.storytime.integration \
  MAESTRO_PLATFORM=android MAESTRO_DEVICE_ID=YOUR_ADB_SERIAL \
  MAESTRO_CROSS_FAMILY_CALL_ID=YOUR_SYNTHETIC_CALL_ID \
  corepack pnpm test:e2e:mobile
```

```powershell
$env:MAESTRO_SUITE = "authenticated"
$env:MAESTRO_AUTH_FIXTURE = "synthetic-integration"
$env:MAESTRO_APP_ID = "com.omarbakri.storytime.integration"
$env:MAESTRO_PLATFORM = "android"
$env:MAESTRO_DEVICE_ID = "YOUR_ADB_SERIAL"
$env:MAESTRO_CROSS_FAMILY_CALL_ID = "YOUR_SYNTHETIC_CALL_ID"
corepack pnpm test:e2e:mobile
```

The three flows open the current saved notice receipt, navigate from the dashboard to Family calls and the authorized empty Memory Vault, and check that malformed and cross-family incoming links show their expected denial states without call controls. The authenticated flows preserve the device's prepared session. Close the fixture shell before running the default state-clearing smoke. Add `MAESTRO_REQUIRE_PHYSICAL=1` for Android hardware verification. Keep Maestro artifacts private and record results without call IDs, device serials, or account details.

The authenticated flows have offline runner and YAML validation only. Record each device execution separately from the signed physical-device matrix. The iOS runner still requires a simulator.

## Physical Android

Install the signed candidate on an authorized physical Android test device and select its exact serial. For example, in a POSIX shell:

```bash
MAESTRO_REQUIRE_PHYSICAL=1 MAESTRO_PLATFORM=android MAESTRO_DEVICE_ID=YOUR_ADB_SERIAL \
  corepack pnpm test:e2e:mobile
```

On PowerShell:

```powershell
$env:MAESTRO_REQUIRE_PHYSICAL = "1"
$env:MAESTRO_PLATFORM = "android"
$env:MAESTRO_DEVICE_ID = "YOUR_ADB_SERIAL"
corepack pnpm test:e2e:mobile
```

The runner rejects standard emulator serials, Android emulator properties, and recognized virtual hardware. It also fails if its hardware probes cannot complete. Record the model and OS from the actual test device and verify the installed signed build against the release candidate. The Maestro pass covers the current flows on that Android device. Complete the remaining Android scenarios in the matrix.

## Physical iOS

This Maestro runner uses CoreSimulator for iOS. Install the signed candidate on a paired physical iPhone and select that iPhone as the Xcode destination. Run the matrix on the iPhone. Use XCTest UI tests where available and record manual execution for any remaining scenarios. Save the Xcode result bundle when using automated tests. [Maestro platform support](https://docs.maestro.dev/get-started/supported-platform), [Apple physical-device setup](https://developer.apple.com/documentation/Xcode/running-your-app-on-simulated-or-physical-devices), [Apple test results](https://developer.apple.com/documentation/xcode/running-tests-and-interpreting-results)

## Signed physical-device matrix

Use the iOS and Android models, OS versions, participant pairs, and network conditions in the [acceptance test plan](acceptance-test-plan.md#3-platform-matrix). Run each applicable scenario with synthetic accounts and media in the dedicated integration environment.

| Scenario ID                | Evidence to capture                                                                                                                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `launch-route-guards`      | Signed build opens the adult authentication gate. Direct links to protected adult and child routes require authority.                                                                                                     |
| `camera-microphone`        | Permission prompts appear in adult context. Denial and recovery work. The adult lobby is unrecorded, and child publication and recording wait for server-authorized handoff. Both adults see the current recording state. |
| `push-deep-links`          | A synthetic call reaches the intended test device. Valid, expired, and duplicate notifications resolve to the expected state.                                                                                             |
| `background-interruptions` | Exercise background/foreground and an OS interruption during a call. Verify participant, recording, and recovery state after return.                                                                                      |
| `reconnect`                | Interrupt and restore the network. Verify that authoritative session and recording state reconcile and that recovery uses the same call.                                                                                  |

Record the release SHA, signed build version/number, platform, device model, OS, environment, scenario, expected and observed outcome, and result. Keep separate results for physical iOS and physical Android. Record failures and skipped scenarios with their reasons. Keep evidence free of family content, credentials, tokens, signed URLs, and device serials.

## Release evidence input

Keep each platform's signed build artifact and device matrix report in the private release evidence store. The report should record how the installed candidate, signature, physical hardware, and integration environment were verified. Use synthetic accounts and media with mock capabilities disabled. Keep the manifest outside the checkout and use a clean checkout of the candidate commit.

Create a UTF-8 JSON manifest with these exact fields:

| Object   | Fields                                                                                                                                                                                                                           |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manifest | `schemaVersion` (number `1`), `commit` (full lowercase Git SHA for both builds and reports), `platforms` (one `android` entry and one `ios` entry)                                                                               |
| Platform | `platform`, `deviceType` (`"physical"`), `environment` (`"synthetic-integration"`), `mockCapabilities` (boolean `false`), `build`, `reportSha256`, `scenarios`                                                                   |
| Build    | `type` (`"release"`), `signed` (boolean `true`), `appId`, `version`, `number`, `sha256`. Use the platform app ID, version, and build number from [app.json](../apps/mobile/app.json), with the build number encoded as a string. |
| Scenario | `id` (one of the five scenario IDs above), `result` (`"passed"`). Include each scenario exactly once per platform.                                                                                                               |

Calculate `sha256` from the retained signed build and `reportSha256` from the retained platform report. Use lowercase hexadecimal SHA-256 digests. All four digests must be distinct. Record failures and skips in the report. Only enter `"passed"` after the applicable physical-device matrix passes.

```bash
STORYTIME_RELEASE_EVIDENCE=/path/to/mobile-release-evidence.json corepack pnpm check:release
```

```powershell
$env:STORYTIME_RELEASE_EVIDENCE = "C:\path\to\mobile-release-evidence.json"
corepack pnpm check:release
```

Run `corepack pnpm check:release:evidence` to validate the manifest by itself. The checker verifies the declared results, build metadata, and binding to the clean current commit. Release review must independently verify the retained artifact hashes, build signatures and provenance, physical devices, actual outcomes, and the OS, hardware, network, and participant coverage required by the acceptance plan.
