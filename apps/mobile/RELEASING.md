# Release Clowdy for Android and iOS

Clowdy uses one native shell, `app.clowdy.mobile`, on Android and iOS. The shell embeds a fallback web bundle and the public keys for both update channels. Users select Stable or Canary web updates inside the same app, with the same app data.

When you merge a [Stable release PR](../../GITFLOW.md#releases), the [mobile release workflow](../../.github/workflows/release-mobile.yml) builds the approved targets from the pinned source revision. The planner lists **Mobile Web OTA**, **Android shell** and **iOS shell** separately. Web changes publish without rebuilding native shells. Native platform files, Capacitor configuration and native dependency changes require a shell build. The planner compares each platform against its published receipt and bumps `apps/mobile/package.json` when changed native inputs need a new shell version. A shared shell version bump rebuilds every enabled platform so both meet the new OTA minimum.

The shell version comes from `apps/mobile/package.json`. APK and TestFlight marketing versions use its major and minor plus the approved build revision's total reachable commit count as the patch. That count is also the Android version code. The signed `Clowdy-<version>-android.apk` goes into the [mobile prerelease](https://github.com/reforma-ai/clowdy/releases/tag/mobile). iOS uploads to App Store Connect for TestFlight. `Clowdy-android.json` and `Clowdy-testflight.json` record successful publications and source revisions independently. Android also records the shell version separately from the APK version.

## Mobile Web OTA

Stable publishes signed `manifest.json` and `mobile-bundle-<version>.zip` to [mobile-ota](https://github.com/reforma-ai/clowdy/releases/tag/mobile-ota). **Release Canary mobile** runs on each push to `main` and by manual dispatch, checks mobile web inputs since the published version, and publishes changed web bundles to [mobile-ota-dev](https://github.com/reforma-ai/clowdy/releases/tag/mobile-ota-dev). Canary builds no APK or TestFlight shell.

Both feeds reuse the desktop OTA keys. Set repository variables `CLOWDY_OTA_PUBLIC_KEY` and `CLOWDY_DEV_OTA_PUBLIC_KEY`, and environment secrets `CLOWDY_OTA_SIGNING_KEY` and `CLOWDY_DEV_OTA_SIGNING_KEY` in `desktop-release`. Keep Stable and Canary keys distinct. Web builds and archive preparation run without signing secrets. A separate job in `desktop-release` signs the prepared bundle, then publishes without the signing key. Native shells embed both public keys, encoded as single-line Base64 PEM in Android build properties and iOS metadata.

A bundle's `minShell` is the package shell version at its pinned revision. If a Stable release includes native shells and web OTA, the workflow publishes the shells first. Clients wait for a compatible shell before installing web OTA. Each feed uploads its archive before advancing its signed manifest, then keeps the current and one previous archive. Desktop release retention leaves these feeds alone.

## Set up GitHub Actions

Create the `mobile-release` environment in **Settings → Environments** and restrict deployments to the `main` branch. Put the signing secrets below in that environment. Set the enable switches as **repository** Actions variables after their platform is configured. An unset switch skips its platform.

### Android

Use the same private Android signing key for every release so an installed APK can be updated. If this is the first signed release, create a release keystore and keep a secure backup. For example, run `keytool -genkeypair -keystore clowdy-android.p12 -storetype PKCS12 -alias clowdy -keyalg RSA -keysize 3072 -validity 10000` outside the checkout.

| Environment secret | Value |
| --- | --- |
| `ANDROID_KEYSTORE` | Base64 of the keystore file |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Signing key alias |
| `ANDROID_KEY_PASSWORD` | Signing key password. Use the keystore password if the key has the same password |

Set `CLOWDY_ANDROID_RELEASE` to `true`. The workflow aligns, signs and verifies the APK before publishing it. Download the highest-version APK from the mobile prerelease for the first installation.

The APK from this workflow can check for updates in **Settings → About**. When Clowdy finds a newer version, a download button beside Settings in the phone's chat list opens About. The mobile prerelease includes `Clowdy-android.json`, which gives the app the Android version code, size and checksum of the signed APK. Tap **Update** to download and verify the APK, then confirm in Android's installer. If Android asks to allow installs from Clowdy, enable that permission and return to tap **Update** again.

After the APK and its update manifest are published, the workflow keeps the newly announced APK and the APK named by the previous announcement. If that file is unavailable, it keeps the most recent earlier APK available in that channel. This preserves the update manifest and TestFlight receipt in the unified mobile release.

Anyone upgrading from an APK built before in-app updates must first install a newer signed APK from GitHub. Android requires the installed app and its update to use the same signing key. The workflow enables this feature only for the APK it publishes directly. Normal local Android builds omit the install permission.

For Android push notifications through Firebase Cloud Messaging, register `app.clowdy.mobile` in a Firebase project, download `google-services.json` and store its base64 in the `GOOGLE_SERVICES_JSON` **repository** Actions variable. The file is kept out of the public repository as Google advises, and uses a repository variable instead of an environment secret because its values are public client identifiers and the unprivileged Android build job runs without a release environment. Before Gradle runs, the workflow decodes `GOOGLE_SERVICES_JSON` into `apps/mobile/android/app/google-services.json` for the unified shell. When the variable is unset, the workflow skips the Google services plugin and the app builds and runs without remote push. Local builds can place `google-services.json` at that same path, which is gitignored.

On the server side, Clowdy Cloud sends Android pushes with `CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT`, pointing to the JSON key of a dedicated service account granted **Firebase Cloud Messaging API Admin** (or a custom IAM role with only `cloudmessaging.messages.create`).

### iPhone and iPad

Register App Group `group.app.clowdy.mobile` and two explicit App IDs on the Apple Developer team:

- `app.clowdy.mobile` with **Push Notifications**, **Communication Notifications**, and **App Groups** (`group.app.clowdy.mobile`) enabled
- `app.clowdy.mobile.NotificationService` with **App Groups** (`group.app.clowdy.mobile`) enabled

Create an iOS app record for `app.clowdy.mobile` in App Store Connect, an Apple Distribution certificate, and App Store Connect provisioning profiles for both App IDs using that certificate. Because the app and its Notification Service Extension embed `aps-environment`, `com.apple.developer.usernotifications.communication`, and `com.apple.security.application-groups`, signing fails if either provisioning profile is missing those capabilities. Changing capabilities on an existing App ID invalidates existing profiles, so regenerate them and update the GitHub secrets below. Export the certificate and private key together as a password-protected `.p12`.

| Environment secret | Value |
| --- | --- |
| `IOS_DISTRIBUTION_CERTIFICATE` | Base64 of the Apple Distribution `.p12` |
| `IOS_DISTRIBUTION_PASSWORD` | Password of the `.p12` |
| `IOS_PROVISIONING_PROFILE` | Base64 of the `.mobileprovision` file for `app.clowdy.mobile` |
| `IOS_NOTIFICATION_SERVICE_PROVISIONING_PROFILE` | Base64 of the `.mobileprovision` file for `app.clowdy.mobile.NotificationService` |
| `APPLE_API_KEY` | Base64 of the App Store Connect team API key `.p8`, with upload access to the app |
| `APPLE_API_KEY_ID` | ID of that API key |
| `APPLE_API_ISSUER` | Issuer ID from App Store Connect |

Use the signing team's ID in the `APPLE_TEAM_ID` repository Actions variable. Set `CLOWDY_TESTFLIGHT_RELEASE` to `true`. The workflow archives using the supplied profile and uploads through Xcode. The App Store Connect build number includes the run number and attempt so a job can be retried with a fresh build number.

After processing, assign the build to a group under **App Store Connect → Clowdy → TestFlight**. You can enable automatic distribution for an internal group once it has testers. External groups need Apple's first-build beta review. Complete export compliance information in App Store Connect if prompted.

If a TestFlight upload fails, fix the credential or App Store Connect issue and re-run the failed job within three days while the web artifact is still available. After that, rerun the complete approved **Release Stable** workflow on GitHub so it can rebuild the shared artifact. Android publication runs independently.

For iOS push notifications, create a team-scoped **Apple Push Notifications service (APNs)** `.p8` key in the Apple Developer portal for the unified shell, and configure `CLOWDY_BACKEND_APNS_KEY`, `CLOWDY_BACKEND_APNS_KEY_ID` and `CLOWDY_BACKEND_APNS_TEAM_ID` on Clowdy Cloud.

See [Android APK signing](https://developer.android.com/tools/apksigner), [Apple build uploads](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/), and [TestFlight internal testing](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).
