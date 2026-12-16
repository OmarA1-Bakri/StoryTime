# StoryTime native builds

Run Expo Application Services (EAS) commands from `apps/mobile` in the full monorepo checkout. The root lockfile and workspace packages are build inputs. Use Node 22.23.1, Corepack pnpm 9.15.9, and EAS CLI 28.3.1. The named builder images pin the native toolchain family. Record the resolved image from each build because Expo can apply minor updates. [Expo monorepo setup](https://docs.expo.dev/build-reference/build-with-monorepos/) · [Build images](https://docs.expo.dev/build-reference/infrastructure/)

| Profile      | EAS environment | Artifact and use                                                       |
| ------------ | --------------- | ---------------------------------------------------------------------- |
| `internal`   | `preview`       | iOS ad hoc device build and Android debug APK for synthetic device QA  |
| `simulator`  | `development`   | iOS Simulator development client, with no Apple device provisioning    |
| `production` | `production`    | iOS release IPA and Android release AAB for store candidate validation |

Use the internal APK on Android emulators. The two development profiles use the native LiveKit plugin and the Expo development client. Start Metro with `corepack pnpm --filter @storytime/mobile dev` at the repository root. The production profile embeds the release bundle and runs without Metro. All profiles share `com.omarbakri.storytime` and the `storytime` scheme. Use separate test devices or remove the previous variant from a dedicated test device before switching if signing or local state conflicts. [EAS profile reference](https://docs.expo.dev/eas/json/) · [iOS Simulator builds](https://docs.expo.dev/build-reference/simulators/)

## Preconditions

1. Use an approved clean commit. From the root, run `corepack pnpm install --frozen-lockfile` and the repository gates relevant to the candidate. EAS reads the committed `ios.buildNumber` and `android.versionCode`. Allocate and commit the next accepted values before a new store candidate, based on the destination's existing build history. [Expo app version management](https://docs.expo.dev/build-reference/app-versions/)
2. Confirm the owner-approved Expo organization and existing project linkage. The current app config has no EAS project ID. Linking requires an authorized app config change. Restrict internal artifact access to signed-in Expo project members and confirm the build quota before queueing. [Expo Build setup](https://docs.expo.dev/build/setup/) · [Internal distribution](https://docs.expo.dev/build/internal-distribution/)
3. Configure the Clerk publishable key, Convex URL, and StoryTime HTTPS API origin as `EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY`, `EXPO_PUBLIC_CONVEX_URL`, and `EXPO_PUBLIC_STORYTIME_API_URL` in each selected EAS environment. Use development and preview-only services and synthetic users for their respective profiles. Match the Metro environment to the installed development client. For production, verify all three values belong to the approved production topology and that backend capability gates reject mock providers. These values are embedded in the client bundle, so keep server credentials, signing material, and service tokens in their authorized stores. [Expo environment variable usage](https://docs.expo.dev/eas/environment-variables/usage/)
4. Have an authorized operator verify signing assets in EAS. For internal iOS, verify the Apple team, distribution certificate, and ad hoc profile covering each approved device UDID. Previously generated profiles may exclude newly registered devices. For internal Android, confirm the debug APK signer on the produced artifact. For production, verify the iOS App Store provisioning profile and certificate, and the Android upload key for the Play app. Push testing additionally requires environment-matched APNs and FCM configuration. [Expo app credentials](https://docs.expo.dev/app-signing/app-credentials/) · [Internal distribution](https://docs.expo.dev/build/internal-distribution/)

## Authorized build commands

Run only the target needed after the preconditions are met and the owner has authorized the build and source upload. Non-interactive runs expect the project and applicable signing assets to be provisioned. These commands queue builds without requesting a store submission.

```sh
cd apps/mobile
npx --yes eas-cli@28.3.1 build --profile internal --platform ios --non-interactive
npx --yes eas-cli@28.3.1 build --profile internal --platform android --non-interactive
npx --yes eas-cli@28.3.1 build --profile simulator --platform ios --non-interactive
npx --yes eas-cli@28.3.1 build --profile production --platform ios --non-interactive
npx --yes eas-cli@28.3.1 build --profile production --platform android --non-interactive
```

The pinned Xcode 26.6 production image meets Apple's current SDK generation requirement. Native compatibility with the existing Expo SDK 53 dependencies still needs a build and device run. Expo SDK 53 targets Android API 35 by default, and Google Play currently requires API 36 for new phone apps and updates. The Android profile can request an AAB, but Play acceptance requires Android target SDK work outside these profiles and verification of the resulting AAB. Store upload, TestFlight and Play tracks, and public submission require separate authority. [Apple SDK minimums](https://developer.apple.com/support/upcoming-requirements/requirement-20260428a/) · [Expo SDK targets](https://docs.expo.dev/versions/v55.0.0/) · [Google Play target API requirements](https://support.google.com/googleplay/android-developer/answer/11926878)

## Device and release evidence

- Install the authorized internal build on physical iOS and Android using private distribution. For store artifacts, use approved test channels after authorization. Verify the resolved identifier, build and version numbers, signing, and production launch without Metro. Record the commit SHA, EAS build ID, profile, resolved image, environment label, artifact digest, OS/device model, and pass/fail result. Keep install links, device identifiers, credentials, and family content out of shared reports.
- Run `corepack pnpm check:device` for the launch and route-guard smoke tests. For physical Android, select the serial with `MAESTRO_DEVICE_ID` and set `MAESTRO_PLATFORM=android` and `MAESTRO_REQUIRE_PHYSICAL=1`. The repository runner uses Simulator for iOS. Use the signed build on a physical iPhone for the release matrix. Android emulator and iOS Simulator results count as virtual-device coverage only.
- Run the [physical-device matrix](acceptance-test-plan.md#3-platform-matrix) with synthetic data. Cover adult sign-in, camera/mic grant and denial, push/deep link delivery, LiveKit audio/video, background/foreground, interruption, network loss and reconnect, adult lobby, and recording/handoff guards. The existing mobile media path rejects unverified legacy grants, so a signed binary alone cannot prove the native chapter flow.

The [capability inventory](capability-inventory.md) records account and provider dependencies. JavaScript exports and the static profile test are local evidence. Signed artifacts and physical-device results are separate release evidence.
