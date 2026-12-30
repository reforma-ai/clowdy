# Mobile release research

Task `CLO-1194`.

- `.github/workflows/release-shell.yml` releases a version bump from `main`. The publish job stages all build artifacts in `apps/desktop/release` before `apps/desktop/scripts/release-shell.ts` creates and publishes the draft. The desktop updater follows the same release.
- `apps/mobile` builds the renderer with Vite and syncs each native project through Capacitor. Android uses JDK 21 and SDK `android-37.0`. The Xcode app uses the `app.clowdy.mobile` bundle ID for both iPhone and iPad.
- The GitHub repository has a `desktop-release` environment with macOS notarization credentials. There is no `mobile-release` environment or Android keystore in the listed settings. iOS still needs an Apple Distribution certificate, an App Store provisioning profile, and App Store Connect access for this app.
- Confirmed in chat: ship the APK in the desktop release and distribute the matching Apple build via TestFlight. Keep publication opt-in per platform while credentials are being set up.

Primary references checked 2026-12-30: [GitHub workflow syntax](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax), [Android APK signing](https://developer.android.com/tools/apksigner), [Apple build upload](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/).

## Independent release cadence

- Desktop OTA already runs on `main` changes and does not require a shell version change. The prior mobile jobs waited for a new shell release, which would leave mobile testers behind on shared UI changes. The user chose automatic mobile builds on relevant changes to `main`.
- The most recent local production Vite build took 1m 36s, and a warm local Gradle release took 28s. The previous unsigned iOS device archive succeeded. Hosted checkout, dependencies, runner queue, release signing and Apple processing have not been measured.
- `v0.1.17` is marked Latest on GitHub and has no Android APK. No `mobile-release` environment exists there yet. Use a separate `mobile` prerelease for Android discovery and preserve the desktop release channel.
- `.github/workflows/release-ota.yml` builds on relevant shared inputs. `apps/desktop/scripts/github.ts` provides prerelease creation and asset publication, including the ability to publish the discovery manifest after the APK is available.
