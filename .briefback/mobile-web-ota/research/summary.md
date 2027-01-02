# Mobile Web OTA & Unified Mobile Shell — Research Summary

Date: 2027-01-01
Sources:
- Thread `cht_01MB8TSVN03J90HKNPXMSRVNPS` (native Android/iOS Capacitor Web OTA constraints)
- Thread `cht_01MB8TSVPPJK8FR7QHT72Z9E48` (Desktop OTA protocol, CI release flow, and About channel UI)

## 1. Platform & Dependency Baseline

- **Capacitor**: `9.2.1` (`@capacitor/core`, `@capacitor/cli`, `@capacitor/android`, `@capacitor/ios`); official plugins `9.0.x` (`apps/mobile/package.json`).
- **Android**: `minSdk 26`, `compileSdk 37`, `targetSdk 37` (`apps/mobile/android/variables.gradle`), AGP `9.4.1`, Gradle `9.8.2`, Java 21. Current deps: `okhttp 4.12.0`, `firebase-messaging 25.0.1`, `biometric 1.1.0`, `appcompat 1.8.0`, `core-splashscreen 1.2.0`. No crypto library linked yet.
- **iOS**: Deployment target `16.0`, Swift `6.0`, SPM-only (`apps/mobile/ios/App/CapApp-SPM/Package.swift`, no Podfile). `CryptoKit` is already imported in `apps/mobile/ios/App/App/ClowdyNativePlugin.swift`.

## 2. Capacitor 9.2.1 Custom Web Bundle Loading & Rollback

- **Android**: `Bridge.setServerBasePath(path)` calls `localServer.hostFiles(path)` and reloads `appUrl`. `Bridge.java:275` restores `CapWebViewSettings/serverBasePath` on startup when `!isNewBinary()` and path exists; `isNewBinary()` clears it whenever `versionCode` or `versionName` changes.
- **iOS**: `CAPBridgeViewController.updateAppLocationIfNeeded()` rebuilds the persisted path under `Library/NoCloud/ionic_built_snapshots/<lastPathComponent>`. Because `CustomBridgeViewController` subclasses `CAPBridgeViewController` and `updateAppLocationIfNeeded()` is `open`, we can manage our own persistent OTA bundle directory and override startup path resolution cleanly (or store under `ionic_built_snapshots` with our own state authority). `updateBinaryVersion` clears `serverBasePath` when `CFBundleVersion` changes.
- **Boot confirmation & rollback**: Capacitor has no built-in rollback. Keep our own native OTA state (`active`, `previous`, `pending`, `pendingAttempts`, `blocked`, `channel`) separate from Capacitor's `serverBasePath`.
  - On native startup before loading WebView: if `pending` is set, increment `pendingAttempts`; if `>= 2`, roll back to `previous` (or bundled assets), record the failed bundle in `blocked`, and clear `pending`.
  - JS calls `confirmBoot()` right after React mounts (never waiting for network, so offline boots never trigger rollback).
  - Native crash hooks (`WebViewRenderProcessClient` on Android API 26+, JS error before confirm) can also trigger immediate rollback.
  - On native shell binary upgrade (higher shell version/code), clear stale OTA bundles whose `minShell` is older or let newer bundled fallback win unless a newer compatible OTA exists.

## 3. Cryptography & Archive Format

- **Manifest envelope**: Match `apps/desktop/src/main/bundleManifest.ts` (`{ body: string, signature: string }`, Base64 Ed25519 signature over UTF-8 bytes of `body`, SPKI PEM public key, PKCS#8 PEM private key).
- **Domain separation**: Bind `format: 1`, `target: "mobile"`, `channel: "stable" | "dev"`, `version`, `minShell`, `archive` (`name`, `sha256`, `size`), and `files` (`path -> { sha256, size }`) inside the signed JSON `body`. Native verifiers enforce exact `target === "mobile"`, matching `channel`, and `minShell <= installedShellVersion`.
- **Ed25519 verification**:
  - iOS 16+: built-in `CryptoKit.Curve25519.Signing.PublicKey` (strip 12-byte SPKI prefix `302a300506032b6570032100` from DER). Zero external deps.
  - Android `minSdk 26`: `java.security.EdECKey` / `Ed25519` in JDK provider is API 33+ only. Need a verified library that does not collide with Android framework's stripped `org.bouncycastle` (e.g., `com.google.crypto.tink:tink-android` `Ed25519Verify` or pure-Kotlin/Java Ed25519 or shaded dependency).
- **Archive format**: **ZIP** (`mobile-bundle-<version>.zip`).
  - Android: `java.util.zip.ZipInputStream` (built-in).
  - iOS: `Compression` (`COMPRESSION_ZLIB` raw DEFLATE) + minimal central-directory ZIP reader (zero external SPM dependencies).
  - Security checks on both platforms: reject absolute paths, `..`, backslashes, symlinks, unlisted files; cap entry count, per-file size, total size, compression ratio; extract to staging dir, verify SHA-256 of archive and every listed file against the signed manifest before atomic rename.

## 4. Native Shell vs Web OTA Split & CI Architecture

- **Native shell inputs** (require APK / TestFlight shell build):
  - `apps/mobile/android/**` (including `build.gradle`, `variables.gradle`, `gradle.properties`, wrapper, `app/src/main/**`, `app/src/sideload/**`, proguard, generated `capacitor.build.gradle`)
  - `apps/mobile/ios/App/**` (Swift, `Info.plist`, entitlements, `PrivacyInfo`, storyboard, `App.xcodeproj`, `CapApp-SPM/Package.swift`)
  - `apps/mobile/capacitor.config.ts`
  - Mobile native plugin dependency changes in `apps/mobile/package.json` / `bun.lock`
- **Web-only inputs** (ship via Mobile Web OTA): `apps/mobile/src/**`, `apps/mobile/public/**`, `apps/mobile/index.html`, `packages/**` bundled into `apps/mobile/dist`.
- **Unified shell identity**: Single `app.clowdy.mobile` on Android and iOS.
  - Android shell updates continue to use `ClowdyUpdatesPlugin` against prerelease `mobile` (`Clowdy-android.json` + `Clowdy-<version>-android.apk`).
  - iOS shell updates ship via TestFlight / App Store (`app.clowdy.mobile`), tracked in `mobile` prerelease receipt.
  - Both shells embed `CLOWDY_OTA_PUBLIC_KEY` (Stable) and `CLOWDY_DEV_OTA_PUBLIC_KEY` (Nightly) at build time (no hardcoded secret, public keys only).
- **OTA feeds on GitHub Releases**:
  - Moving prereleases `mobile-ota` (Stable) and `mobile-ota-dev` (Nightly), holding `manifest.json` + current and previous `mobile-bundle-<version>.zip` (upload archive before replacing `manifest.json`).
  - Nightly (`release-dev.yml` or mobile OTA job on `main` push): publishes `mobile-ota-dev` whenever mobile web inputs change (no full APK/iOS build on web-only pushes!).
  - Stable (`prepare-stable-release.yml` + `release-stable.yml`): plans `mobileWeb` (OTA) separately from `android` / `ios` native shell builds (just like `desktop: ota | shell | none`). Native Android/iOS shells only rebuild when native shell inputs changed since their last published shell!

## 5. Settings & Update UX (`AboutPage.tsx`, `MobileAppUpdates.tsx`)

- Currently `AboutPage.tsx` switches `devicePreferences.releaseChannel` for Desktop/Linux sessions, while `MobileAppUpdates.tsx` / `androidUpdates.ts` only checks fixed-channel APK updates.
- With Mobile Web OTA:
  - Expose a native-backed mobile OTA hook (`mobileHooks.ts`) for channel, installed shell version, installed web bundle version, check/download/apply state, and `shellUpdateRequired` (when latest OTA requires a higher `minShell`).
  - Show installed shell + web version cleanly, allow checking/applying Web OTA updates, and prompt for native shell update (Android APK install button or iOS TestFlight/App Store guidance) when `minShell` exceeds installed shell.
- Note on in-flight work in this checkout: `apps/mobile` is clean; other chats have uncommitted edits in `packages/app/src/features/terminal/*` and `.briefback/{mobile-ssh-keys,remote-file-download}/`. We must isolate our work cleanly (e.g., via `clowdy worktree move` or disjoint commits) without disturbing other chats' uncommitted files.
