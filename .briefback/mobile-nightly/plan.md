# Mobile Nightly from next

Feature task `CLO-1209`. [Research](research/index.md).

Run a separate mobile Nightly channel from `next` each day at 06:00 America/Montevideo and allow manual main workflow dispatch. The user chose separate Android and iOS Nightly apps that can coexist with Stable. Build the web bundle once per run, pin both platforms to that same revision, and skip platform builds whose Nightly revision has already been published. Native builds use the same mobile version series as Stable and the total commit count of the Nightly checkout as the patch and Android version code.

## Android identity and updater (`CLO-1210`)

- [x] Build `app.clowdy.mobile.nightly`, displayed as Clowdy Nightly with a distinct URL scheme, when `-PclowdyMobileChannel=nightly` is set. Stable is the default.
- [x] Discover and install APKs from `mobile-nightly` in the Nightly app and `mobile` in Stable. The native update plugin reports the channel and derives the installer URL from the same identity.
- [x] Verify both APK identities, schemes and update sources.

Own the Android files and mobile updater TypeScript and tests.

## iOS identity and signing (`CLO-1211`)

- [x] Archive Clowdy Nightly as `app.clowdy.mobile.nightly` with a distinct URL scheme and check the supplied profile against that ID. `CLOWDY_MOBILE_CHANNEL=nightly` chooses Nightly in the TestFlight script. Stable is the default.
- [x] Verify native build settings and the Nightly archive. The first signed upload needs a separate App Store Connect app record and profile.

Own the iOS project and `apps/mobile/scripts/upload-testflight.sh`.

## Scheduled workflow and publication (`CLO-1212`)

- [x] Schedule Nightly in the shared mobile workflow using existing signing steps and a separate `mobile-nightly-release` environment. Keep Stable publication on changes to `main`.
- [x] Maintain Android discovery and a successful TestFlight upload marker in `mobile-nightly`. Compare those markers before the web build, and allow manual iOS reupload if Apple rejects a delivered build. Serialize writes to the Nightly release and keep Stable assets separate.
- [x] Compile the selected `next` sources in jobs without signing credentials or write tokens. Run publication and signing on `main` with only the packaged build artifacts from those jobs.
- [x] Document opt-in flags, signing setup and the manual workflow entry point. Check workflow dependencies and skip logic.

Own workflow YAML, shared Capacitor config, release scripts and documentation. The workflow uses `CLOWDY_MOBILE_CHANNEL=stable|nightly`. `CLOWDY_ANDROID_NIGHTLY_RELEASE` and `CLOWDY_TESTFLIGHT_NIGHTLY_RELEASE` enable the two Nightly jobs independently.

## Integrated verification

- [x] Verify native outputs, update routing, scheduling and retries with focused checks and independent review.
- [ ] Run the first signed Nightly workflow with configured credentials and verify updates on both devices.

Verified base `5735602eb` plus the Nightly changes. Both Android release APKs built with JDK 21 and SDK 37. AAPT confirmed both identities and deep-link schemes, and the trusted signer rejected the Nightly APK as a Stable artifact before signing it with the test key in Nightly mode. Stable and Nightly unsigned iPhoneOS archives passed on Xcode 27.3. The split unsigned archive entered Xcode distribution signing and stopped at the intentionally missing App Store profile. The workflow shell checks resolved the expected Stable and `next` revisions and successfully extracted the real unsigned archive while rejecting symlink entries. Passed 27 focused tests, isolated mobile typecheck, scoped Biome, plist and Bash lint. Actionlint passed after filtering its old `queue` schema and `xcode-27` runner warnings. Independent review led to trusted planning and artifact-only Nightly signing, an iOS retry control and the Android version and identity guard. No device or real distribution credentials were available.
