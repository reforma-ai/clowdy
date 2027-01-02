# Mobile Web OTA & Unified Mobile Shell — Delivery Plan

- **Epic**: `CLO-1315`
- **Research**: `.briefback/mobile-web-ota/research/summary.md`
- **Target branch**: `next`

## Settled Decisions

1. **OTA signing keys**: Reuse existing Stable (`CLOWDY_OTA_SIGNING_KEY` / `CLOWDY_OTA_PUBLIC_KEY`) and Nightly (`CLOWDY_DEV_OTA_SIGNING_KEY` / `CLOWDY_DEV_OTA_PUBLIC_KEY`) Ed25519 keys. Bind `format: 1`, `target: "mobile"`, and `channel: "stable" | "dev"` inside the signed manifest JSON body so Desktop and wrong-channel manifests are strictly rejected.
2. **Channel scope**: Account-wide shared `releaseChannel` (`stable` | `dev`) in `About`, switching Mobile Web OTA and connected Desktop/Linux devices together.
3. **Two-way channel switching (`Nightly ↔ Stable`)**: Enabled on **both Mobile and Desktop**. Switching `dev` → `stable` immediately allows installing the authenticated Stable bundle even when its numeric `version` is lower than the currently running Nightly bundle, while keeping `minShell`, `protocol` (Desktop), `rejected`/`blocked`, and automatic crash rollback intact.
4. **Unified mobile shell (`app.clowdy.mobile`) & Nightly app removal**: Drop `app.clowdy.mobile.nightly` everywhere — code, Gradle/Xcode config, scripts, CI workflows, docs, plus delete the legacy `mobile-nightly` GitHub prerelease/tag, `mobile-nightly-release` environment, and `CLOWDY_ANDROID_NIGHTLY_RELEASE` / `CLOWDY_TESTFLIGHT_NIGHTLY_RELEASE` variables.

## Shared Contracts

### 1. Mobile Web OTA Manifest & Archive Contract

- **Feeds** (GitHub moving prereleases on `reforma-ai/clowdy`):
  - Stable: `mobile-ota` (`manifest.json` + `mobile-bundle-<version>.zip`)
  - Nightly (`dev`): `mobile-ota-dev` (`manifest.json` + `mobile-bundle-<version>.zip`)
  - Unified native shell prerelease: `mobile` (`Clowdy-<shellVersion>-android.apk`, `Clowdy-android.json`, `Clowdy-ios.json`)
- **Signed envelope** (`manifest.json`, identical to Desktop `apps/desktop/src/main/bundleManifest.ts`):
  ```json
  {
    "body": "<exact UTF-8 JSON string>",
    "signature": "<Base64 Ed25519 signature over UTF-8 bytes of body>"
  }
  ```
- **Signed `body` JSON**:
  ```json
  {
    "format": 1,
    "target": "mobile",
    "channel": "stable",
    "version": 6765,
    "minShell": "0.2.0",
    "archive": {
      "name": "mobile-bundle-6765.zip",
      "sha256": "<64 lowercase hex>",
      "size": 1234567
    },
    "files": {
      "index.html": { "sha256": "<64 lowercase hex>", "size": 1234 }
    }
  }
  ```
- **Validation rules (enforced natively on Android & iOS, and in publisher tests)**:
  - Allowed release origins for redirects: `https://github.com`, `https://release-assets.githubusercontent.com`, `https://objects.githubusercontent.com`.
  - Ed25519 SPKI PEM verification over UTF-8 `body` bytes with build-time pinned public key for the requested channel (`CLOWDY_OTA_PUBLIC_KEY` for `stable`, `CLOWDY_DEV_OTA_PUBLIC_KEY` for `dev`).
  - `format === 1`, `target === "mobile"`, `channel === requestedChannel`, integer `version >= 1`, semver `minShell` (`^\d+\.\d+\.\d+$`), `archive.name === "mobile-bundle-${version}.zip"`, `files["index.html"]` present.
  - Archive byte length and SHA-256 must match `archive.size` and `archive.sha256`.
  - ZIP extraction rejects absolute paths, `..`, backslashes, symlinks, unlisted entries, missing listed entries, >5000 entries, >32MB single file, >128MB total uncompressed size; verifies every file's exact size and SHA-256 against `files`.

### 2. Native Capacitor Plugin Contract: `ClowdyWebOta`

Implemented identically in Android (`ClowdyWebOtaPlugin.kt`) and iOS (`ClowdyWebOtaPlugin.swift`):

- `getState()` →
  ```ts
  {
    enabled: boolean;          // true when CLOWDY_OTA_PUBLIC_KEY is embedded in the shell
    channel: 'stable' | 'dev';
    shellVersion: string;      // e.g. "0.2.0"
    activeVersion: number | null;
    activeChannel: 'stable' | 'dev' | null;
    usingOta: boolean;
    canSelectDev: boolean;     // true when CLOWDY_DEV_OTA_PUBLIC_KEY is embedded
    readyVersion: number | null;
    readyChannel: 'stable' | 'dev' | null;
    lastError: string | null;
  }
  ```
- `setChannel({ channel: 'stable' | 'dev' })` → persists preferred channel natively, returns updated `getState()` payload.
- `checkAndInstall({ channel?: 'stable' | 'dev', allowDowngrade?: boolean })` →
  - Returns one of:
    - `{ status: 'disabled' }`
    - `{ status: 'current', channel, version: number | null }`
    - `{ status: 'ready', channel, version: number }` (staged, verified, and activated for next reload/launch)
    - `{ status: 'shell-update-required', channel, version: number, minShell: string }`
- `applyUpdate()` → reloads WebView onto the active bundle path (`setServerBasePath`).
- `confirmBoot()` → clears pending boot counter in native state (called immediately after React mounts, never waiting for network).

### 3. Shell Build-Time Metadata

- **Mobile shell version**: `apps/mobile/package.json` `"version"` bumped to `"0.2.0"`.
- **Android (`apps/mobile/android/app/build.gradle`)**:
  - Single `applicationId = "app.clowdy.mobile"` (remove Nightly suffix/display name/scheme branches).
  - Gradle properties `-PclowdyShellVersion`, `-PclowdyOtaPublicKey` (Base64-encoded PEM or raw PEM), `-PclowdyDevOtaPublicKey` → injected into `BuildConfig.CLOWDY_SHELL_VERSION`, `BuildConfig.CLOWDY_OTA_PUBLIC_KEY`, `BuildConfig.CLOWDY_DEV_OTA_PUBLIC_KEY`.
- **iOS (`apps/mobile/ios/App/App/Info.plist`)**:
  - Keys `ClowdyShellVersion`, `ClowdyOtaPublicKey`, `ClowdyDevOtaPublicKey` populated during CI build (`upload-testflight.sh`), with safe empty defaults in source `Info.plist`.
  - Remove Nightly bundle ID / display name / scheme branches from `upload-testflight.sh`.

## Stages

- [x] **Stage 1 (`CLO-1318`)**: Mobile Web OTA manifest contract, ZIP publisher, and unified release inputs (`4636632eb`)
  - Owns: `apps/mobile/scripts/mobile-ota-manifest.ts`, `apps/mobile/scripts/mobile-ota-manifest.test.ts`, `apps/mobile/scripts/publish-mobile-ota.ts`, `apps/mobile/scripts/publish-mobile-ota.test.ts`, `scripts/mobile-release-inputs.ts`, `scripts/mobile-release-inputs.test.ts`, `apps/mobile/scripts/release-channel.ts`, `apps/mobile/scripts/release-mobile.ts`, `apps/mobile/scripts/release-mobile.test.ts`, `apps/mobile/scripts/upload-testflight.sh`, `apps/mobile/package.json`.
  - Checks: Vitest tests for mobile scripts & `scripts/mobile-release-inputs.test.ts`, Biome lint, typecheck.
- [x] **Stage 2 (`CLO-1316`)**: Native Android `ClowdyWebOta` plugin, Ed25519 verification, rollback, and unified APK shell (`8ff7d47a7`)
  - Owns: `apps/mobile/android/**`.
  - Checks: Gradle JVM unit tests (`testDebugUnitTest`, 50/50 passed) + minified R8 release build passed.
- [x] **Stage 3 (`CLO-1320`)**: Native iOS `ClowdyWebOta` plugin, CryptoKit Ed25519, ZIP extraction, and crash rollback (`8ff7d47a7`)
  - Owns: `apps/mobile/ios/**`.
  - Checks: Swift 6 container compile + ZIP/Ed25519/rollback/404 tests + Capacitor 9.2.1 header audit + pbxproj/Info.plist check (Xcode archive build & device run pending macOS/CI).
- [x] **Stage 4 (`CLO-1317`)**: Mobile JS OTA controller, `About` UI, and Desktop two-way channel switching (`f5c5e3bd4`)
  - Depends on: `CLO-1318` (contract types alignment).
  - Owns: `apps/mobile/src/native/mobileOta.ts`, `apps/mobile/src/native/mobileOta.test.ts`, `apps/mobile/src/native/androidUpdates.ts`, `apps/mobile/src/native/androidUpdates.test.ts`, `apps/mobile/src/native/platformBridge.ts`, `apps/mobile/src/native/platformBridge.test.ts`, `apps/mobile/src/App.tsx`, `packages/app/src/platform/mobileHooks.ts`, `packages/app/src/platform/mobileHooks.test.ts`, `packages/app/src/features/settings/MobileAppUpdates.tsx`, `packages/app/src/features/settings/AboutPage.tsx`, `packages/app/src/features/settings/AboutPage.test.tsx`, `packages/i18n/messages/desktop/{en,ru,es}.json`, `apps/desktop/src/main/ota.ts`, `apps/desktop/src/main/ota.test.ts`, `apps/desktop/src/main/index.ts`.
  - Checks: Vitest suites (`apps/mobile`, `packages/app`, `apps/desktop/src/main/ota.test.ts`), Biome lint, typecheck.
- [x] **Stage 5 (`CLO-1319`)**: CI workflows, Stable release planner, docs, GitHub Nightly cleanup, review and verification (`4636632eb`)
  - Depends on: `CLO-1318`, `CLO-1316`, `CLO-1320`, `CLO-1317`.
  - Owns: `.github/workflows/release-dev.yml`, `.github/workflows/release-mobile.yml`, `.github/workflows/release-stable.yml`, `.github/workflows/prepare-stable-release.yml`, `apps/desktop/scripts/stable-release.ts`, `apps/desktop/scripts/stable-release.test.ts`, `apps/desktop/scripts/release-retention.ts`, `apps/desktop/scripts/release-retention.test.ts`, `apps/mobile/RELEASING.md`, `apps/desktop/RELEASING.md`, `GITFLOW.md`, plus GitHub cleanup (`mobile-nightly` prerelease/tag, `mobile-nightly-release` environment, Nightly mobile Actions vars).
  - Checks: Independent code review passed (0 blocking defects), integrated tests/lint/typecheck, commits landed on `next`, legacy GitHub `mobile-nightly` cleaned up.
