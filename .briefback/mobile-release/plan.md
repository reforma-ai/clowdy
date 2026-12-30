# Mobile builds with desktop releases

Feature task `CLO-1194`. [Research](research/index.md).

The Android APK belongs to the existing versioned desktop GitHub Release. The iOS build uses the same version and goes to TestFlight after GitHub publication. Each mobile platform is enabled after its signing credentials are available. Releases keep the existing `main` and version checks.

## Stage 1 · Android APK (`CLO-1196`)

- [x] Build a versioned release APK, sign and verify it after the build, and configure the existing publisher to attach it to the draft when Android publication is enabled.
- [x] Verify the signed APK locally with an ephemeral test key and check the desktop publisher.

Edit the shell release workflow and publisher, `apps/mobile/android/app/build.gradle`, and the Android release setup documentation. Reuse the shell version and publish job.

## Stage 2 · TestFlight (`CLO-1195`)

- [x] Configure the workflow to archive and upload the matching iOS build after the GitHub release publishes when TestFlight is enabled.
- [x] Verify the device archive without distribution signing and document the GitHub and Apple setup for uploading and testing.

Edit the shell release workflow, the Release configuration of the Xcode app target, and the iOS release setup documentation. The two stages share a workflow and are integrated in the coordinating chat. TestFlight waits for GitHub publication at runtime.

## Integrated verification

- [x] Review the mobile publication paths and validate the workflow and scripts locally.
- [ ] Confirm the APK on GitHub Releases and the matching build in TestFlight after configuring credentials and cutting the first enabled release from `main`.

Checked base `c1c6ba70b` with this plan's changes. The mobile Vite build and Capacitor sync succeeded. Gradle built the release APK on JDK 21 and Android SDK 37. The workflow signing step verified it with an ephemeral key, and `aapt` printed version `0.1.17` and version code `100`. Xcode 27.3 archived the unsigned device app with version `0.1.17`, build `100.1`, and the app privacy manifest. All 20 focused desktop release tests passed. Biome, Bash and plist checks passed. Actionlint passed with its stale runner-label warning for the [official `xcode-27` image](https://blog.github.com/changelog/2026-10-15-xcode-27-runner-image-generally-available/) filtered out. Independent review found and prompted fixes for the release flag normalization and the app privacy manifest.
