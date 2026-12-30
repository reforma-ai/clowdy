# Capacitor Mobile Stack & Monorepo Integration Research

Date: 2026-12-29

## 1. Recommended Capacitor Version & Plugin Matrix

**Recommended major version: Capacitor 9 (`9.2.1`)**

Capacitor 9 is the current stable major release as of late December 2026. It requires **Node >= 24** (the local environment has Node 26.14 and CI `release-shell.yml` already uses `NODE_VERSION: 24`), drops legacy UIKit Storyboard/CocoaPods core distribution in favor of **SwiftUI + Swift Package Manager (SPM)** on iOS, and ships built-in **`SystemBars`** edge-to-edge support and **AGP 9 / R8-by-default** on Android.

### `bunfig.toml` `minimumReleaseAge` Check

Root `bunfig.toml` enforces `minimumReleaseAge = 259200` (3 days). Every package version below was verified against `registry.npmjs.org` on 2026-12-29 and is **> 3 days old** (all MIT-licensed, compatible with Clowdy's `Apache-2.0`):

| Package | Recommended Version | Published (UTC) | Age (as of 2026-12-29) | License | Notes |
| --- | --- | --- | --- | --- | --- |
| `@capacitor/core` | `9.2.1` | 2026-12-22T21:47:33Z | 7.2d | MIT | Includes `SystemBars` core plugin |
| `@capacitor/cli` | `9.2.1` | 2026-12-22T21:48:02Z | 7.2d | MIT | Dev dependency in `apps/mobile` |
| `@capacitor/ios` | `9.2.1` | 2026-12-22T21:48:33Z | 7.2d | MIT | SwiftUI + SPM only |
| `@capacitor/android` | `9.2.1` | 2026-12-22T21:47:59Z | 7.2d | MIT | AGP 9 / Gradle 9 / API 37 |
| `@capacitor/app` | `9.0.3` | 2026-12-21T19:52:21Z | 8.3d | MIT | Lifecycle, URL open, Android back button |
| `@capacitor/browser` | `9.0.3` | 2026-12-21T19:50:30Z | 8.3d | MIT | SFSafariViewController / Custom Tabs |
| `@capacitor/keyboard` | `9.0.0` | 2026-11-30T18:15:51Z | 29.3d | MIT | Keyboard resize & accessory bar |
| `@capacitor/status-bar` | **`9.0.3`** | 2026-12-21T19:55:31Z | 8.3d | MIT | **Pin `9.0.3`** (`9.0.4` is 1.4d old, blocked by `minimumReleaseAge`) |
| `@capacitor/splash-screen` | `9.0.3` | 2026-12-21T19:51:57Z | 8.3d | MIT | Launch / splash control |
| `@capacitor/haptics` | `9.0.0` | 2026-11-30T18:00:48Z | 29.4d | MIT | Tactile feedback |
| `@capacitor/network` | `9.0.3` | 2026-12-21T19:51:24Z | 8.3d | MIT | Connectivity status |
| `@capacitor/preferences` | `9.0.3` | 2026-12-21T19:51:25Z | 8.3d | MIT | Key-value native storage |
| `@capacitor/clipboard` | `9.0.3` | 2026-12-21T19:51:52Z | 8.3d | MIT | Read/write clipboard |
| `@capacitor/share` | `9.0.3` | 2026-12-21T19:51:27Z | 8.3d | MIT | Native share sheet |
| `@capacitor/local-notifications` | `9.0.1` | 2026-12-18T14:15:51Z | 11.5d | MIT | Local notifications |

> **Version pinning tip:** Pin exact versions (or `~9.0.3` / `9.0.3` for `@capacitor/status-bar`) in `apps/mobile/package.json` so `bun install` does not attempt to resolve `9.0.4` (1.4d old) and fail the 3-day `minimumReleaseAge` gate.

---

## 2. iOS & iPadOS Specifics (Capacitor 9 + Xcode 27.3 / iOS 27.3 SDK)

### Swift Package Manager (SPM) vs CocoaPods
- **Use SPM (default and only option in Capacitor 9).** Capacitor 8 made SPM the default, and Capacitor 9 removed `XCFramework` / CocoaPods distribution for the core runtime.
- `bunx cap add ios` generates an SPM-backed `Package.swift` / Xcode project automatically (`--packagemanager SPM` is implicit).
- Using SPM eliminates Ruby/CocoaPods version drift and works directly with `xcodebuild` in Xcode 27.3 (`iphoneos27.3`, `iphonesimulator27.3`, Swift 6.4.4).
- Minimum deployment target in Capacitor 9 is **iOS 16.0** (up from iOS 15 in Capacitor 8).

### SwiftUI Entry Point & `WKWebView` Customization
Capacitor 9 replaces `Main.storyboard` / `SceneDelegate` with a SwiftUI lifecycle:
- `ios/App/App/App.swift`: `@main struct App: App` with `@UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate` and `WindowGroup { CapacitorView() }`.
- `ios/App/App/CapacitorView.swift`: `UIViewControllerRepresentable` wrapping `CAPBridgeViewController`.
- To configure `WKWebView` and its `WKWebViewConfiguration`, subclass `CAPBridgeViewController` (e.g., `CustomBridgeViewController.swift`) and instantiate it from `CapacitorView.makeUIViewController`:
  - `allowsBackForwardNavigationGestures`: enable if swipe-back history navigation is desired, or keep `false` if React Router handles gestures.
  - `limitsNavigationsToAppBoundDomains`: set in `Info.plist` (`WKAppBoundDomains`) if restricting navigation to app-bundled origins + known backend domains.
  - `scrollView.contentInsetAdjustmentBehavior = .never`: let CSS `env(safe-area-inset-*)` control all safe-area padding consistently across iOS/iPadOS/Android.
  - **No white flash on launch / theme switch:** set `webView?.isOpaque = false` and `webView?.backgroundColor` / `view.backgroundColor` to a dynamic `UIColor` matching Clowdy's `--color-surface` (`#f8f7f5` in light mode, `#242526` in dark mode from `packages/styles/src/tokens/variables/primitives-color.css` and `theme.css`).

### iPadOS Support Checklist
- `TARGETED_DEVICE_FAMILY = "1,2"` (iPhone + iPad).
- `UISupportedInterfaceOrientations~ipad` in `Info.plist`: include all 4 orientations (`UIInterfaceOrientationPortrait`, `UIInterfaceOrientationPortraitUpsideDown`, `UIInterfaceOrientationLandscapeLeft`, `UIInterfaceOrientationLandscapeRight`) — required for Split View and Slide Over multitasking.
- `UIRequiresFullScreen = false` (`NO`) in `Info.plist` so Split View, Slide Over, and Stage Manager resizing work.
- `UIViewControllerBasedStatusBarAppearance = true` in `Info.plist` so `SystemBars` / `@capacitor/status-bar` can update light/dark status bar style dynamically.
- **Keyboard & Safe Areas:** configure `@capacitor/keyboard` (`resize: KeyboardResize.Body` or `Native`, `resizeOnFullScreen: true`) and test hardware keyboard shortcuts + floating/undocked iPad keyboard. Use CSS `env(safe-area-inset-top|right|bottom|left)` and responsive layout (no fixed desktop widths).

### Bundle ID, URL Scheme, Icons, Launch Screen
- **Bundle ID / App ID:** `apps/desktop/electron-builder.ts` uses `appId: 'app.clowdy.desktop'` (dev: `'app.clowdy.desktop.dev'`) and URL scheme `'clowdy'`. Follow the same convention:
  - Production: `app.clowdy.mobile`
  - Dev (if needed): `app.clowdy.mobile.dev`
  - Custom URL scheme: `clowdy://` (`CFBundleURLTypes` in `Info.plist`) + Associated Domains (`applinks:...`) for Universal Links.
- **App Icons (`AppIcon.appiconset`):** Modern Xcode supports a single **1024x1024 universal icon** (plus optional dark/tinted 1024x1024 variants) in `Assets.xcassets/AppIcon.appiconset` for both iPhone and iPad. Generate from `assets/icon-light.svg` / `assets/icon-dark.svg` (or `apps/desktop/build/Clowdy.icon`).
- **Launch Screen:** Configure `UILaunchScreen` in `Info.plist` (or `LaunchScreen.storyboard` with an adaptive Color Set) using `#f8f7f5` (light) / `#242526` (dark) so the launch background matches `--color-surface` seamlessly.

---

## 3. Android Specifics (Capacitor 9 / Android 15–16 / API 35–37)

### SDK & Toolchain Matrix
- `minSdkVersion`: **26** (Android 8.0)
- `compileSdkVersion`: **37**
- `targetSdkVersion`: **37** (inferred from `compileSdkVersion` under AGP 9)
- **Java JDK:** **21**
- **Gradle / AGP:** Gradle 9.x / AGP 9.x, with **R8 enabled by default** for release builds.
- **Local environment note:** This Mac has Xcode 27.3 (`iphoneos27.3`, `iphonesimulator27.3`, Swift 6.4.4) but **no Java or Android SDK**. Android builds and instrumentation checks must run in CI (`ubuntu-latest` + `actions/setup-java` v4/v5 with Java 21 + Android SDK) or on a machine with Android Studio.

### Edge-to-Edge, `SystemBars`, and Safe Areas
- Android 15 (API 35) enforced edge-to-edge by default; Android 16 (API 36) removed the opt-out (`windowOptOutEdgeToEdgeEnforcement`).
- Capacitor 8 removed `android.adjustMarginsForEdgeToEdge` and introduced the built-in **`SystemBars`** plugin in `@capacitor/core` (replacing legacy `@capacitor/status-bar` `overlaysWebView` and `setBackgroundColor`, which no longer apply on Android 15/16).
- Use `SystemBars.setStyle(...)` and `SystemBars`'s `insetsHandling` configuration alongside CSS `env(safe-area-inset-*)` so headers/composers never sit behind the status bar or gesture navigation bar.

### Keyboard, Back Button, Icons, Splash, Deep Links, Large Screens
- **Keyboard resize:** Set `android:windowSoftInputMode="adjustResize"` in `AndroidManifest.xml`; pair with `@capacitor/keyboard` and `WindowInsets` so the WebView resizes cleanly above the soft keyboard.
- **Hardware / gesture back button:** Register `App.addListener('backButton', ...)` from `@capacitor/app` to pop React Router / modal state before exiting the app.
- **Adaptive icons:** `res/mipmap-anydpi-v26/ic_launcher.xml` and `ic_launcher_round.xml` with foreground + monochrome vector/PNG + background color matching `--color-surface` (`#f8f7f5`).
- **Splash screen:** AndroidX `SplashScreen` (`Theme.SplashScreen` in `res/values/styles.xml` and `res/values-night/styles.xml` with `#f8f7f5` / `#242526`) + `@capacitor/splash-screen`.
- **Deep links:** Add `<intent-filter>` in `AndroidManifest.xml` for `clowdy://` custom scheme and `https` App Links (`android:autoVerify="true"`).
- **Tablet / Chromebook / large screens:** Set `android:resizeableActivity="true"`, avoid locking `android:screenOrientation` in `AndroidManifest.xml` (Android 16 ignores/flags orientation locks on large screens), and ensure keyboard navigation works for external keyboards.

---

## 4. Bun Workspaces & Capacitor CLI Pitfalls

Root `bunfig.toml` already sets:
```toml
[install]
linker = "hoisted"
```
This avoids the worst Bun `isolated`-linker symlink failures in Gradle/Xcode, **but** three workspace pitfalls remain:

1. **Always run `cap` commands with `cwd` = `apps/mobile`:**
   Running `bunx cap sync` from the monorepo root fails because `capacitor.config.ts` and `ios/` / `android/` live in `apps/mobile`. Use `bun --cwd apps/mobile x cap sync` or scripts inside `apps/mobile/package.json`.
2. **Declare every Capacitor package directly in `apps/mobile/package.json`:**
   Capacitor CLI scans `apps/mobile/package.json` (`dependencies` and `devDependencies`) to discover plugins and generate `Package.swift` / `capacitor.settings.gradle` / `capacitor.plugins.json`. Any plugin hoisted from another workspace or root without being listed in `apps/mobile/package.json` will be ignored by `cap sync`.
3. **Node 24+ for Capacitor CLI:**
   Capacitor 9 CLI requires Node >= 24. Ensure `bun --bun` is not forced if a native Capacitor CLI helper expects Node, or run `cap` via Node 24+ (local Node is 26.14, CI `NODE_VERSION` is 24).

---

## 5. Monorepo Integration Checklist

| File | Required Change |
| --- | --- |
| `apps/mobile/package.json` | New workspace package `@clowdy/mobile` (`"private": true`, `"license": "Apache-2.0"`, scripts: `dev`, `build`, `lint`, `lint:fix`, `typecheck`, `test`, `clean`, `cap:sync`, `cap:ios`, `cap:android`). |
| `apps/mobile/vite.config.ts` | Mirror `apps/web/vite.config.ts` (React, UnoCSS, Babel `observingComponents` + decorators, `compileMessages`, `pinCssLayerOrderPlugin`, `svgr`, `localesPlugin`, `cssCodeSplit: false`), with `base: './'` (or `'/'` for Capacitor custom scheme `capacitor://localhost` / `https://localhost`). |
| `apps/mobile/capacitor.config.ts` | `appId: 'app.clowdy.mobile'`, `appName: 'Clowdy'`, `webDir: 'dist'`, `SystemBars` / `Keyboard` / `SplashScreen` plugin config. |
| `biome.json` | Add `"!!apps/mobile/ios"` and `"!!apps/mobile/android"` to `files.includes` (`dist` and `.turbo` are already excluded globally). |
| `.gitignore` | `apps/*/dist` already ignores `apps/mobile/dist`. Commit `apps/mobile/ios/` and `apps/mobile/android/` native projects, and add gitignore rules for generated/synced artifacts inside them: `apps/mobile/ios/App/App/public/`, `apps/mobile/ios/App/App/capacitor.config.json`, `apps/mobile/ios/App/build/`, `apps/mobile/ios/DerivedData/`, `apps/mobile/android/app/src/main/assets/public/`, `apps/mobile/android/app/src/main/assets/capacitor.config.json`, `apps/mobile/android/app/src/main/assets/capacitor.plugins.json`, `apps/mobile/android/capacitor-cordova-android-plugins/`, `apps/mobile/android/.gradle/`, `apps/mobile/android/build/`, `apps/mobile/android/app/build/`, `apps/mobile/android/local.properties`. |
| `turbo.json` | Existing `build` (`outputs: ["dist/**"]`), `dev`, `lint`, `typecheck`, `test`, `clean` tasks automatically pick up `@clowdy/mobile` once its `package.json` defines those scripts. |
| `scripts/cli.ts` | Optional `./clowdy mobile <dev|build|sync|ios|android>` subcommand delegating to `apps/mobile` scripts. |
| `scripts/licenses.ts` | Add `'apps/mobile'` to `ROOTS` (`['apps/desktop', 'apps/daemon', 'apps/web', 'apps/mobile']`) and run `./clowdy licenses` to update `THIRD-PARTY-LICENSES.md`. |
| `AGENTS.md` | Add `apps/mobile` row to the Layout table. |
| `README.md` & `CHANGELOG.md` | Update feature overview and changelog when `apps/mobile` is implemented. |
