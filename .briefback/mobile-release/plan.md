# Independent mobile releases

Feature task `CLO-1194`. [Research](research/index.md).

Build mobile updates after changes to mobile inputs on `main`. Build the web bundle once and run the native jobs in parallel. The Android APK and update manifest go to the `mobile` GitHub prerelease. The iOS build of the same mobile version goes to TestFlight independently. The workflow uses the major and minor from `apps/mobile/package.json` and the first-parent commit count on `main` as the patch and Android build code. A manual run can build the same way. Each platform remains opt-in after credentials are configured.

## Earlier signing work (`CLO-1196`, `CLO-1195`)

- [x] Build and sign a versioned APK and build the iOS device archive from the original shell release workflow.
- [x] Verify the signed APK locally with an ephemeral test key and check the desktop publisher.
- [x] Implement and document TestFlight upload using App Store Connect credentials.
- [ ] Configure the Apple signing credentials and upload access for `app.clowdy.mobile`.

The user later confirmed a separate automatic mobile workflow because desktop OTA rarely needs a shell release. The native signing and archiving steps carry forward.

## Automatic workflow (`CLO-1205`)

- [x] Separate mobile jobs from the shell workflow. Build once and sync the artifact independently on each runner.
- [x] Check the resulting workflow and measure build stages locally. Credential and runner setup time will be measured on the first hosted release.

Own the mobile and shell workflow YAML and the mobile package version. The Android publisher command is `bun apps/mobile/scripts/release-android.ts <apk-directory> <version> <version-code>` with `GH_TOKEN`, `GITHUB_REPOSITORY` and `GITHUB_SHA` available. Keep write access in the release-publish job.

## Android publication and discovery (`CLO-1204`)

- [x] Publish the signed versioned APK before advancing `Clowdy-android.json` in the mobile prerelease. Keep recent APKs for clients that already read their metadata and protect the channel from stale reruns.
- [x] Point both Android discovery and the native installer at the mobile prerelease and verify the publisher and feed contract.

Own the release scripts, client URL changes and release documentation. The channel is `mobile`, so the metadata URL is `releases/download/mobile/Clowdy-android.json` and the APK filename keeps the `Clowdy-<version>-android.apk` pattern. Reuse the existing GitHub Releases helper. The current desktop Latest release has no published APK, so the first public Android update build can use the new URL directly.

## Integrated verification

- [x] Review publication and update discovery and verify the new workflow locally.
- [x] Confirm the signed APK and update manifest on GitHub Releases after the first enabled automatic run on `main`.
- [ ] Confirm that App Store Connect accepts and processes the first Stable iOS build, then make it available to a TestFlight group.

Checked base `c1c6ba70b` with this plan's changes. The mobile Vite build and Capacitor sync succeeded. Gradle built the release APK on JDK 21 and Android SDK 37. The workflow signing step verified it with an ephemeral key, and `aapt` printed version `0.1.17` and version code `100`. Xcode 27.3 archived the unsigned device app with version `0.1.17`, build `100.1`, and the app privacy manifest. All 20 focused desktop release tests passed. Biome, Bash and plist checks passed. Actionlint passed with its stale runner-label warning for the [official `xcode-27` image](https://blog.github.com/changelog/2026-10-15-xcode-27-runner-image-generally-available/) filtered out. Independent review found and prompted fixes for the release flag normalization and the app privacy manifest.

For the independent workflow, checked base `5d30dd166` with the split applied. On this Mac, icons built in 2.35s, Vite built in 61.36s, and both Capacitor syncs took under a second combined. Android release assembly took 29.30s and the unsigned iOS device archive took 42.47s. Both used mobile version `0.1.362`, and APK inspection confirmed build code `362` and the sideload install permission after the workflow signing step ran with a test key. Passed 12 mobile publisher and discovery tests, 22 desktop release tests, mobile typecheck, scoped Biome and Bash syntax. Actionlint passed with warnings for the documented `xcode-27` runner and [concurrency queue](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/control-workflow-concurrency#example-queueing-multiple-pending-runs) filtered because its schema predates both. The shell release workflow and publisher match the version before mobile jobs were added. Review prompted handling of GitHub starter assets, keeping pending runs queued, and documenting the retry window.

The [first successful hosted run](https://github.com/reforma-ai/clowdy/actions/runs/52863023755) built the shared bundle in 3m 23s, packaged Android in 2m 50s, and signed and published it in 29s. The [Stable prerelease](https://github.com/reforma-ai/clowdy/releases/tag/mobile) published APK `0.1.335` for `app.clowdy.mobile` with build code `335`. The downloaded APK matched the manifest and the configured Android signing certificate. The iOS job was skipped because the release switch and six Apple credentials were absent. `CLO-1195` tracks the app record, Apple credentials, first upload, and TestFlight distribution. See [release setup](../../apps/mobile/RELEASING.md#iphone-and-ipad).
