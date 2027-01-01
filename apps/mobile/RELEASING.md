# Release Clowdy for Android and iOS

When you merge a [Stable release PR](../../GITFLOW.md#releases), the [mobile release workflow](../../.github/workflows/release-mobile.yml) builds the approved platforms from the pinned source revision. The web bundle builds once, and Android and iOS publish independently. The mobile version uses the major and minor from `apps/mobile/package.json` and the first-parent commit count of that revision as the patch. That count is also the Android version code.

The signed `Clowdy-<version>-android.apk` goes into the [mobile GitHub prerelease](https://github.com/reforma-ai/clowdy/releases/tag/mobile). The iOS job uploads the matching iPhone and iPad build to App Store Connect for TestFlight. The release records successful publication for each platform separately, so you can retry failed jobs in **Release Stable** without a new release PR. The enable switches apply when preparing the release PR. The approved targets stay fixed when the workflow retries.

## Nightly from main

The same workflow checks each push to `main` for Nightly changes. Use **Release Nightly mobile** on `main` to run Nightly manually. Both platforms use the same triggering commit and skip inputs already published for that platform. The Nightly patch and Android version code count all commits reachable from the triggering revision.

If Apple rejects a build during processing, choose **Retry the selected Nightly revision if Apple rejected it after upload** on a manual Nightly run.

Nightly installs as **Clowdy Nightly** with ID `app.clowdy.mobile.nightly` on both platforms. It can run alongside Stable, with its own app data. The Nightly APK comes from the [mobile-nightly GitHub prerelease](https://github.com/reforma-ai/clowdy/releases/tag/mobile-nightly) and checks that channel for updates. On iOS, use the separate **Clowdy Nightly** TestFlight invitation.

Create a `mobile-nightly-release` GitHub environment and restrict it to workflow runs on `main`. The unprivileged build jobs check out the triggering `main` revision. Separate jobs on `main` sign and publish the APK and iOS archive from the build artifacts. Add the signing secrets below to the Nightly environment for the platforms you want to enable. Keep a dedicated long-lived Android Nightly keystore separate from Stable. For iOS, register `app.clowdy.mobile.nightly` with **Push Notifications** enabled, then create its own App Store Connect app record and provisioning profile. Set `CLOWDY_ANDROID_NIGHTLY_RELEASE` and `CLOWDY_TESTFLIGHT_NIGHTLY_RELEASE` as repository Actions variables for the respective platforms.

## Set up GitHub Actions

For Stable, create the `mobile-release` environment in **Settings → Environments** and restrict deployments to the `main` branch. Put the signing secrets below in that environment. Set the enable switches as **repository** Actions variables after their platform is configured. An unset switch skips its platform.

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

After the APK and its update manifest are published, the workflow keeps the newly announced APK and the APK named by the previous announcement. If that file is unavailable, it keeps the most recent earlier APK available in that channel. Stable and Nightly apply this policy independently and preserve the update manifest and TestFlight receipt.

Anyone upgrading from an APK built before in-app updates must first install a newer signed APK from GitHub. Android requires the installed app and its update to use the same signing key. The workflow enables this feature only for the APK it publishes directly. Normal local Android builds omit the install permission.

For Android push notifications through Firebase Cloud Messaging, register both `app.clowdy.mobile` and `app.clowdy.mobile.nightly` in one Firebase project, download `google-services.json` and store its base64 in the `GOOGLE_SERVICES_JSON` **repository** Actions variable. The file is kept out of the public repository as Google advises, and uses a repository variable instead of an environment secret because its values are public client identifiers and the unprivileged Android build job runs without a release environment. Before Gradle runs, the workflow decodes `GOOGLE_SERVICES_JSON` into `apps/mobile/android/app/google-services.json` for both Stable and Nightly. When the variable is unset, the workflow skips the Google services plugin and the app builds and runs without remote push. Local builds can place `google-services.json` at that same path, which is gitignored.

On the server side, Clowdy Cloud sends Android pushes with `CLOWDY_BACKEND_FCM_SERVICE_ACCOUNT`, pointing to the JSON key of a dedicated service account granted **Firebase Cloud Messaging API Admin** (or a custom IAM role with only `cloudmessaging.messages.create`).

### iPhone and iPad

Register the explicit `app.clowdy.mobile` App ID on the Apple Developer team, enable the **Push Notifications** capability on it, and create an iOS app record for that ID in App Store Connect. Create an Apple Distribution certificate and an App Store Connect provisioning profile for that app and certificate. Because the app embeds the `aps-environment` entitlement, signing fails if the provisioning profile does not include Push Notifications. Enabling Push Notifications on an existing App ID invalidates existing profiles, so regenerate the profile and update `IOS_PROVISIONING_PROFILE` after turning it on. Export the certificate and private key together as a password-protected `.p12`.

| Environment secret | Value |
| --- | --- |
| `IOS_DISTRIBUTION_CERTIFICATE` | Base64 of the Apple Distribution `.p12` |
| `IOS_DISTRIBUTION_PASSWORD` | Password of the `.p12` |
| `IOS_PROVISIONING_PROFILE` | Base64 of the `.mobileprovision` file |
| `APPLE_API_KEY` | Base64 of the App Store Connect team API key `.p8`, with upload access to the app |
| `APPLE_API_KEY_ID` | ID of that API key |
| `APPLE_API_ISSUER` | Issuer ID from App Store Connect |

Use the signing team's ID in the `APPLE_TEAM_ID` repository Actions variable. Set `CLOWDY_TESTFLIGHT_RELEASE` to `true`. The workflow archives using the supplied profile and uploads through Xcode. The App Store Connect build number includes the run number and attempt so a job can be retried with a fresh build number.

After processing, assign the build to a group under **App Store Connect → Clowdy → TestFlight**. You can enable automatic distribution for an internal group once it has testers. External groups need Apple's first-build beta review. Complete export compliance information in App Store Connect if prompted.

If a TestFlight upload fails, fix the credential or App Store Connect issue and re-run the failed job within three days while the web artifact is still available. After that, rerun the complete approved **Release Stable** workflow on GitHub so it can rebuild the shared artifact. Android publication runs independently.

For iOS push notifications, create a team-scoped **Apple Push Notifications service (APNs)** `.p8` key in the Apple Developer portal so one key covers both Stable and Nightly, and configure `CLOWDY_BACKEND_APNS_KEY`, `CLOWDY_BACKEND_APNS_KEY_ID` and `CLOWDY_BACKEND_APNS_TEAM_ID` on Clowdy Cloud.

See [Android APK signing](https://developer.android.com/tools/apksigner), [Apple build uploads](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/), and [TestFlight internal testing](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).
