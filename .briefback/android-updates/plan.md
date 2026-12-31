# Update installed Android APKs

Feature task `CLO-1197`. [Research](research/index.md).

The follow-up [mobile release plan](../mobile-release/plan.md) moves the update feed and APK downloads to the `mobile` GitHub prerelease and cuts mobile builds independently on `main`.

Hook the installed Android app into Clowdy's stable GitHub Releases. After finding a newer APK, Clowdy downloads it and opens Android's installer. The user authorizes the install in Android. iPhone beta distribution uses the existing TestFlight workflow.

## Stage 1 · Release metadata (`CLO-1200`)

- [x] Add `Clowdy-android.json` alongside `Clowdy-<version>-android.apk` in the existing release publisher. Generate `{version, versionCode, sha256, size}` from the build's version, workflow run number and final signed APK.
- [x] Verify field values and asset selection locally. Disabled Android releases require no metadata.

Files: `apps/desktop/scripts/release-shell.ts` and focused release checks. Use `https://github.com/reforma-ai/clowdy/releases/latest/download/Clowdy-android.json` as the public metadata endpoint.

## Stage 2 · Android installer (`CLO-1199`)

- [x] Expose `ClowdyUpdates.getInfo()` and `install({version, versionCode, sha256, size})` via a Capacitor Android plugin. Enable installation in the GitHub APK build. Use the existing application ID, version and certificate plus the HTTPS release URL and verified APK bytes to guard installation.
- [x] Confirm the release build declares the install permission and the normal build omits it. Check that the plugin calls the system installer after an explicit request and user permission.

Files: Android native plugin, manifest, build settings, and APK build command in the release workflow. The plugin reports `{ enabled, version, versionCode }` and an install status of `installer` or `permission`. The native plugin builds the download URL from the validated version at a fixed repository path.

## Stage 3 · Settings and update discovery (`CLO-1198`)

- [x] Check the feed in the sideload client, compare Android build numbers, surface a new version, and make the install action available in Settings. Handle missing metadata, request errors, pending downloads and returning from Android install permissions.
- [x] Verify feed and UI states using focused tests and a rendered phone-width Settings view. Document the user flow and release setup.
- [x] Replace the foreground update toast with a download button beside Settings in the phone's chat list. Keep the button while a newer APK is known, including through failed checks, and open About on press.

Files: mobile TypeScript bridge and shared Settings. Use the contracts set by stages 1 and 2. The coordinator integrates both native and web changes in the same checkout.

## Integrated checks

- [x] Focused app, mobile and release tests, workflow validation, native APK build, independent review and visual verification of affected Settings states.
- [ ] Install the first published APK with update support on a phone and update to a subsequent signed release. This needs Android publication enabled on `main` and a test phone.

Checked the implementation on base `1c9bb2c55`. Passed the focused desktop release (21), shared Settings and mobile hooks (27), and mobile updater and platform bridge (15) tests and app/mobile type checks. Ran the workflow release APK build and signing commands with a temporary test key. APK inspection confirmed matching package ID and signer between the old and new test APKs, increasing build code `100` to `101`, and the install permission only in the sideload build. The publisher produced metadata from that signed APK. Settings fixtures at 375px and 1024px showed the update control aligned without overflow, and the permission flow displayed the retry instructions. Independent review found a recheck race during install. The UI now disables rechecking while a download runs and the service shares the ongoing install request for the same version. Workflow lint passed with its stale warning for the documented `xcode-27` image filtered. There was no attached Android device.
