# Release Clowdy for Android and iOS

The [shell release workflow](../../.github/workflows/release-shell.yml) uses `apps/desktop/package.json` for the version of all installers. A version bump on `main` starts the release. Android's signed `Clowdy-<version>-android.apk` goes into the same `v<version>` GitHub Release as the desktop installers. After that release publishes, the iOS job uploads the matching iPhone and iPad build to App Store Connect for TestFlight.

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

Set `CLOWDY_ANDROID_RELEASE` to `true`. The workflow aligns, signs and verifies the APK before the release can be published. The Android update number comes from the workflow run number. Download the APK from the published release to install or update on Android.

The APK from this workflow can check for updates in **Settings → About**. The release includes `Clowdy-android.json`, which gives the app the Android version code, size and checksum of the signed APK. When an update is available, Clowdy downloads and verifies it, then opens Android's installer for confirmation. If Android asks to allow installs from Clowdy, enable that permission and return to tap **Update** again. A release without Android assets offers no APK update.

Anyone upgrading from an APK built before in-app updates must first install a newer signed APK from GitHub. Android requires the installed app and its update to use the same signing key. The workflow enables this feature only for the APK it publishes directly; normal local Android builds omit the install permission.

### iPhone and iPad

Register the explicit `app.clowdy.mobile` App ID on the Apple Developer team and create an iOS app record for that ID in App Store Connect. Create an Apple Distribution certificate and an App Store Connect provisioning profile for that app and certificate. Export the certificate and private key together as a password-protected `.p12`.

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

If an upload fails, fix the credential or App Store Connect issue and re-run the failed TestFlight job on that release run. Its GitHub Release is already available.

See [Android APK signing](https://developer.android.com/tools/apksigner), [Apple build uploads](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/), and [TestFlight internal testing](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/).
