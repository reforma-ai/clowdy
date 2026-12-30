# Capacitor Mobile App (iPhone, iPad, Android)

> Keep this plan current during implementation.
> Check off outcomes as they are completed.
> Mark a stage complete when its outcome, review, and required stage checks pass.
> Record scope changes, review findings, and check evidence as work progresses.
> Record final integrated verification and delivery for the feature.

**Goal:** Deliver a Capacitor 9 mobile app (`apps/mobile`, `@clowdy/mobile`) for iPhone, iPad, and Android that works at least as well as the Clowdy PWA on phones and provides a first-class adaptive experience on iPad.
**Approach:** Bundle `@clowdy/app` locally inside Capacitor 9 (`9.2.1`) with SwiftUI + Swift Package Manager on iOS/iPadOS and AGP 9 / API 37 on Android. Route all backend HTTP, streaming SSE, binary transfers, WebSockets, and secret storage through a single inline native plugin (`ClowdyNative`) injected cleanly into `MobileBackendsBridge` and `HttpTransport` (never monkey-patching `window.fetch` or `window.WebSocket`), reuse the existing device-grant browser sign-in flow (Clowdy Cloud + self-hosted servers), and adapt `Shell` and shared primitives for iPad portrait/landscape, safe areas, touch, and iOS WKWebView software keyboards.
**Feature task:** `CLO-1153` (follow-up Backlog: `CLO-1154` remote APNs/FCM push)
**Research and specs:**
- `.briefback/capacitor-mobile-app/research/index.md`
- `.briefback/capacitor-mobile-app/research/backend-auth-networking.md`
- `.briefback/capacitor-mobile-app/research/ipad-mobile-ux.md`
- `.briefback/capacitor-mobile-app/research/capacitor-stack.md`

## Decisions

- **Bundled Capacitor 9 app (Option 1), not thin remote wrapper (Option 3):** Bundling `@clowdy/app` avoids App Store Guideline 4.2 wrapper risk, gives instant local launch/offline shell, keeps full native plugin access safely restricted to bundled code, and supports multi-backend Clowdy Cloud + self-hosted switching. Revisit only if Clowdy ever requires zero-release mobile UI parity without App Store updates.
- **Explicit native backend I/O instead of global `CapacitorHttp` fetch patch:** Capacitor 9.2.1's global fetch patch drops `AbortSignal` and `redirect` on write paths and buffers responses. Leaving WebView `fetch` for bundled assets and `blob:` URLs while injecting an explicit `ClowdyNative`-backed `fetch` adapter + `NativeWebSocket` class into `MobileBackendsBridge` and `enrolledTransport` -> `HttpTransport` preserves `redirect: 'error'` refusal, true native cancellation, exact binary byte transfer, and live SSE streaming (Git clone/sync).
- **Single inline native plugin (`ClowdyNative`) in Swift + Kotlin:** Handles native HTTP + streaming SSE (`URLSession` / `OkHttp` with redirects disabled and task cancellation), native WebSockets (`URLSessionWebSocketTask` / `OkHttp` WebSocket sending `Authorization: Bearer` and `x-clowdy-backend-protocol: 1` without `Origin`, negotiated `Sec-WebSocket-Protocol` from `didOpenWithProtocol`/`onOpen`, ordered text + `ArrayBuffer` binary frames, real `bufferedAmount`, single terminal close), and secure credential storage (iOS Keychain `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` / Android Keystore AES-256-GCM with `allowBackup="false"` and clean invalidated-key recovery). Keeps external packages 100% official MIT `@capacitor/*`.
- **Device-grant sign-in without `platform` field (`loopback: false`):** Sends `{ state, deviceName }` (e.g. `Clowdy on iPhone`, `Clowdy on iPad`, `Clowdy on Android`) and omits `platform` so existing `cloud.clowdy.app` and self-hosted backends accept sign-in immediately with zero backend changes. Shows verification code and server name **before** opening the browser sheet (`Copy code and open browser` + separate `Copy` and `Open browser` actions), keeps code visible on return, and polls immediately on `browserFinished` and `appStateChange`.
- **Explicit `RootStore` capabilities (`ownsSignIn`, `canContinueLocally`):** Decouples auth-gate ownership from `isWebPage` so Capacitor mobile uses `DesktopAuthGate` (with Cloud + custom server switcher) while hiding "Continue locally" and keeping desktop-only Electron settings excluded.
- **Adapt `Shell` for iPad (`>= 768px`) instead of forcing `MobileShell`:** Below `960px` (`768-959px` iPad portrait), collapse the chat list into a slide-over drawer toggled from a persistent `TitleBand` button so chat stays full-width (`~756px`), Info/Terminal fit side-by-side (`360 + 280 <= 716px`), and Desktop (`>= 960px`) stays 100% untouched. Make `SplitView` container-width driven (`< mainMinWidth + sidebarMinWidth`), `SettingsDialog`/`SettingsLayout` responsive below `1024px`/`760px`, add `env(safe-area-inset-*)` to `Shell`/`TitleBand`/`SidePanelRail`/`auth-layout.css`, add single-owner `visualViewport` keyboard clearance on `MobileShell` and `Shell`, and add `@media (hover: none)` / `(pointer: coarse)` touch fallbacks.
- **Isolated local `/preview-frame.html`:** Capacitor iOS `Router.swift` maps extensionless `/preview-frame` to `index.html`. Bundling `/preview-frame.html` with strict `<meta http-equiv="Content-Security-Policy">` matching `PREVIEW_FRAME_POLICY` (plus `RTCPeerConnection` removal and `<iframe sandbox="allow-scripts allow-forms">`) preserves strict isolation on both iOS and Android.
- **Single-owner Android hardware back:** `connectBrowserBack` exposes one `handleNativeBack()` controller so pressing Android Back walks `backLayers` -> `NavHistory` -> `App.minimizeApp()` without double-popping against `popstate`.
- **Capacitor 9.2.1 + SPM + AGP 9:** Pin `@capacitor/status-bar@9.0.3` to satisfy root `bunfig.toml` `minimumReleaseAge` (3 days). Use SwiftUI + SPM exclusively on iOS (`TARGETED_DEVICE_FAMILY = "1,2"`, `UIRequiresFullScreen = false`, all 4 iPad orientations, `appId: 'app.clowdy.mobile'`, `clowdy://` scheme) and AGP 9 / SDK 37 / `SystemBars` edge-to-edge / `network_security_config.xml` trusting system + user CAs on Android.

## Assumptions

- Local machine has Xcode 27.3 (`iphonesimulator27.3` SDK) but no downloaded iOS Simulator runtime image and no JDK / Android SDK. Therefore iOS/iPadOS Swift/SPM builds are verified locally via `xcodebuild -sdk iphonesimulator`, UI/layout is verified visually via headless Chromium at phone/iPad/desktop sizes with touch emulation, and Android Gradle compilation + on-device runtime tests remain documented environment limits to run in CI or Android Studio.
- Local notifications (`@capacitor/local-notifications`) cover events received while the app is running; reliable push notifications while suspended require server-side APNs/FCM work parked in `CLO-1154`.
- Self-hosted servers with private CAs work via OS-installed CA profiles on iOS and `network_security_config.xml` user CAs on Android; per-connection raw PEM pinning is out of scope for the initial release.

## Shared Contracts

```ts
// @clowdy/app/platform/mobileHooks
export interface MobilePlatformHooks {
    openExternalUrl?: (url: string) => Promise<void> | void;
    saveOrShareFile?: (file: { name: string; mediaType: string; bytes: Uint8Array }) => Promise<boolean>;
    writeClipboard?: (text: string) => Promise<void>;
    notifyLocal?: (notification: DesktopNotification) => Promise<boolean>;
    triggerHaptic?: (style: 'light' | 'medium') => void;
    previewFramePath?: string;
}
export function registerMobilePlatformHooks(hooks: MobilePlatformHooks): () => void;
export function getMobilePlatformHooks(): MobilePlatformHooks;
export function registerNativeBackHandler(handler: () => boolean): () => void;
export function dispatchNativeBack(): boolean;
export function openExternalUrl(url: string): void;
export function writeClipboardText(text: string): Promise<void>;
export function triggerHaptic(style: 'light' | 'medium'): void;
export function getPreviewFramePath(): string;
```

```ts
// @clowdy/app/theme
export interface SystemBarTheme {
    dark: boolean;
    backgroundColor: string;
}
export function getSystemBarTheme(): SystemBarTheme;
export function onSystemBarThemeChange(listener: (theme: SystemBarTheme) => void): () => void;
```

```ts
// @clowdy/app/daemon/httpTransport & registry
export interface HttpTransportOptions {
    // existing options...
    WebSocket?: typeof WebSocket; // forwarded to InteractiveSocket, TerminalSocket, HostedBrowserSocket, HttpFileSystem
}
export function enrolledTransport(
    binding: BackendWorkspaceBinding,
    overrides?: { fetch?: FetchRequest; WebSocket?: typeof WebSocket }
): Transport;
```

```ts
// @clowdy/app/root & stores/RootStore
export interface RootStoreOptions {
    // existing options...
    ownsSignIn?: boolean;
    canContinueLocally?: boolean;
}
// createWebRoot also accepts:
// ownsSignIn?, canContinueLocally?, createEnrolledTransport?, onNotificationClick?
```

```ts
// @clowdy/app/bridge/backends
export interface BackendSignInPending {
    connectionId: string | null;
    url: string;
    verificationCode: string;
    /** Consent URL to open in system browser when loopback is false (mobile code-first UX). */
    authorizeUrl?: string;
    loopback?: boolean;
    expiresAt: number;
}
```

```ts
// apps/mobile/src/native/clowdyNative.ts — inline Capacitor plugin 'ClowdyNative' (Swift + Kotlin)
export interface ClowdyNativePlugin {
    httpRequest(options: {
        requestId: string;
        url: string;
        method: string;
        headers?: Record<string, string>;
        bodyBase64?: string;
        timeoutMs?: number;
        redirect?: 'error' | 'follow';
    }): Promise<{
        status: number;
        statusText: string;
        headers: Record<string, string>;
        bodyBase64: string;
        redirected?: boolean;
    }>;
    httpCancel(options: { requestId: string }): Promise<void>;
    httpStreamStart(options: {
        requestId: string;
        url: string;
        method: string;
        headers?: Record<string, string>;
        bodyBase64?: string;
        timeoutMs?: number;
    }): Promise<{ status: number; statusText: string; headers: Record<string, string> }>;
    httpStreamCancel(options: { requestId: string }): Promise<void>;
    wsConnect(options: {
        socketId: string;
        url: string;
        headers: Record<string, string>;
        protocols?: string[];
    }): Promise<void>;
    wsSend(options: { socketId: string; data: string; isBinary: boolean }): Promise<{ bufferedAmount: number }>;
    wsClose(options: { socketId: string; code?: number; reason?: string }): Promise<void>;
    wsCloseAll(): Promise<void>;
    secretGet(options: { key: string }): Promise<{ value: string | null }>;
    secretSet(options: { key: string; value: string }): Promise<void>;
    secretDelete(options: { key: string }): Promise<void>;
    // Events:
    // - 'httpStreamChunk': { requestId: string; chunkBase64: string }
    // - 'httpStreamEnd': { requestId: string; error?: string }
    // - 'wsOpen': { socketId: string; protocol: string }
    // - 'wsMessage': { socketId: string; data: string; isBinary: boolean }
    // - 'wsBuffered': { socketId: string; bufferedAmount: number }
    // - 'wsError': { socketId: string; message: string }
    // - 'wsClose': { socketId: string; code: number; reason: string; wasClean: boolean }
}
```

## Out of scope

- Server-side remote push notification sender (APNs/FCM) and backend device-token routes (parked in `CLO-1154`).
- Modifying production backend CORS/Origin rules or breaking protocol changes to `BACKEND_MACHINE_PLATFORMS`.
- App Store / Google Play signing certificates, provisioning profiles, and store release pipelines.
- Custom per-connection PEM TLS pinning inside native mobile sockets (OS-installed CA profiles cover self-hosted CAs).

---

## Stage 1 — Core mobile hooks, root capabilities, and transport injection

**Depends on:** None.
**Stage task:** `CLO-1156`
**Assignment:** Code thread (shared worktree, disjoint paths from Stage 2).

**This stage:** Adds the clean, zero-Capacitor-dependency extension points in `packages/app`, `packages/components`, and `packages/lib` so `apps/mobile` can inject native HTTP/WebSocket transports into every backend and enrolled machine stream, own sign-in via `DesktopAuthGate` without local-work fallback, present code-first browser sign-in, and hook system bars, Android Back, external links, downloads/share, clipboard, haptics, local notifications, and isolated `/preview-frame.html`.

- [x] Complete (`f832e34ce`)
  - [x] `RootStore` + `createWebRoot` support explicit `ownsSignIn`, `canContinueLocally`, `createEnrolledTransport`, and `onNotificationClick`
  - [x] `DesktopAuthGate` uses `ownsSignIn` and hides "Continue locally" when `!canContinueLocally`
  - [x] `BackendSignInPending.authorizeUrl` and `SignInWaiting` support mobile code-first UX (`Copy code and open browser`, `Copy`, `Open browser`) across auth gate, settings card, and dialogs without regressing desktop
  - [x] `HttpTransport` and `enrolledTransport` forward injected `fetch` and `WebSocket` into all 4 consumers (`InteractiveSocket`, `TerminalSocket`, `HostedBrowserSocket`, `HttpFileSystem`)
  - [x] Platform hooks module (`packages/app/src/platform/mobileHooks.ts` + `@clowdy/lib/externalLink`, `@clowdy/lib/haptics`, `@clowdy/lib/clipboard`) wired into `theme.ts`, `browserBack.ts`, `useShellServices.ts`, `OptionPreviews.tsx`, `download.ts`, `TaskAttachments.tsx`, `notifyActivity.ts`, `CopyButton.tsx`, `longPressContextMenu.ts`, `useViewSwipe.ts`, and external link call sites
  - [x] Focused unit tests pass across changed packages

**Read**

- `AGENTS.md`, `/Users/bionic/.agents/skills/briefback/references/testing.md`
- `.briefback/capacitor-mobile-app/research/backend-auth-networking.md`
- `.briefback/capacitor-mobile-app/research/ipad-mobile-ux.md`

**Files**

- `packages/lib/src/externalLink.ts` — create: shared external link hook & `openExternalUrl` helper (cannot live in `packages/app` because `packages/components` or shared helpers may call it)
- `packages/lib/src/haptics.ts` — create: shared optional haptic feedback trigger (`registerHaptics`, `triggerHaptic`)
- `packages/lib/src/clipboard.ts` — create: shared clipboard write helper with optional native override (`registerClipboardWriter`, `writeClipboardText`)
- `packages/app/src/platform/mobileHooks.ts` — create: mobile platform hook registry (`saveOrShareFile`, `notifyLocal`, `previewFramePath`, `registerNativeBackHandler`, `dispatchNativeBack`)
- `packages/app/src/stores/RootStore.ts` — `RootStoreOptions`, `ownsSignIn`, `canContinueLocally`
- `packages/app/src/root.ts` — `createWebRoot`: forward `ownsSignIn`, `canContinueLocally`, `createEnrolledTransport`, `onNotificationClick`
- `packages/app/src/theme.ts` — `getSystemBarTheme`, `onSystemBarThemeChange`
- `packages/app/src/bridge/backends.ts` — `BackendSignInPending.authorizeUrl`
- `packages/app/src/daemon/httpTransport.ts` — `HttpTransportOptions.WebSocket` wired to `InteractiveSocket`, `TerminalSocket`, `HostedBrowserSocket`, `HttpFileSystem`
- `packages/app/src/daemon/registry.ts` — `enrolledTransport` overrides `{ fetch?, WebSocket? }`
- `packages/app/src/shell/browserBack.ts` — `connectBrowserBack` returns handle/registers single-owner `handleNativeBack`
- `packages/app/src/shell/useShellServices.ts` — wires `browserBack` native back registration + click interceptor for external `target="_blank"` links
- `packages/app/src/stream/OptionPreviews.tsx` — uses `getPreviewFramePath()`
- `packages/app/src/features/backends/DesktopAuthGate.tsx` — uses `root.ownsSignIn` and `root.canContinueLocally`
- `packages/app/src/features/backends/SignInWaiting.tsx`, `Backends.module.css` — code-first Copy & Open browser buttons when `authorizeUrl` present
- `packages/app/src/features/chats/download.ts` — web Blob fallback + `saveOrShareFile` native hook
- `packages/app/src/features/tasks/TaskAttachments.tsx` — `saveOrShareFile` native hook on download
- `packages/app/src/features/notifications/notifyActivity.ts` — optional `notifyLocal` native hook
- `packages/components/src/CopyButton/CopyButton.tsx`, `packages/components/src/Popover/longPressContextMenu.ts`, `packages/app/src/shell/mobile/useViewSwipe.ts`, and `packages/app` `window.open` sites — wire clipboard, haptics, and `openExternalUrl`
- `packages/i18n/messages/desktop/{en,es,ru}.json` — only if new sign-in helper strings are added (recompiled via i18n build)

**Done when:** Every hook and transport injection works without any Capacitor imports in shared packages, desktop/web behavior is unchanged, and focused Vitest + lint + typecheck pass.
**Verify:** `bun --cwd packages/lib run test && bun --cwd packages/app run test src/daemon/httpTransport.test.ts src/theme.test.ts src/shell/browserBack.test.ts src/features/backends/DesktopAuthGate.test.tsx src/platform/mobileHooks.test.ts && bun --cwd packages/app run typecheck && bun --cwd packages/app run lint`
**Evidence:** Committed `f832e34ce` (`feat(app): add mobile platform hooks and transport injection`). Passed `bun run --cwd packages/lib test` (103 tests), `packages/app` focused suites (369 + 301 + 38 tests), `lint` and `typecheck` in `packages/{lib,components,app,i18n}`, and `typecheck` in `apps/{web,desktop}`. Independent code review scheduled in Stage 5. — iPad adaptive Shell, safe areas, WKWebView keyboard clearance, and touch polish

**Depends on:** None.
**Stage task:** `CLO-1155`
**Assignment:** Code thread (shared worktree, disjoint paths from Stage 1).

**This stage:** Fixes every iPad portrait/landscape layout, safe-area, touch, and iOS WKWebView software keyboard gap in `Shell`, `MobileShell`, `SplitView`, `SettingsLayout`, `SettingsDialog`, `Resizable`, and `auth-layout.css`, while preserving Desktop (`>= 960px`) identically.

- [x] Complete (`d4460288b`)
  - [x] Narrow `Shell` (`768-959px` iPad portrait) collapses the chat list into a slide-over drawer toggled from a persistent button in `TitleBand` without unmounting chat or mutating saved desktop sidebar widths
  - [x] `SidePanelLayout` adjusts `pageMinimum` when sidebar is collapsed so `Info`/`Terminal` fit side-by-side (`360 + 280 <= 716px`) and `useWindowFitsHalf` avoids overflow at `768-1205px`
  - [x] `SplitView` switches to single-column when `useCompactScreen() || (width > 0 && width < mainMinWidth + sidebarMinWidth)`
  - [x] `SettingsDialog` reduces overlay inset below `1024px` and `SettingsLayout` switches to compact list-then-page when container width `< 760px`
  - [x] `env(safe-area-inset-*)` applied cleanly to `Shell.module.css`, `TitleBand.module.css`, `SidePanelRail.module.css`, and `packages/styles/src/auth-layout.css`
  - [x] Single-owner `visualViewport` height/top tracking (`packages/lib/src/visualViewport.ts`) applied to `MobileShell` and `Shell` so iOS/iPadOS WKWebView software keyboards never cover the composer
  - [x] `@media (hover: none)` and `(pointer: coarse)` touch fallbacks added to `SidePanel.module.css`, `Resizable.module.css`, `features/agents/Screen.module.css`, `features/chats/RunningAgents.module.css`, `features/chats/ComposerBanner.module.css`, and `features/changes/PullRequestChip.module.css`

**Read**

- `AGENTS.md`, `DESIGN.md`, `/Users/bionic/.agents/skills/briefback/references/testing.md`
- `.briefback/capacitor-mobile-app/research/ipad-mobile-ux.md`
- `packages/components/src/Modal/ModalRoot.tsx` (reference `visualViewport` tracking pattern)

**Files**

- `packages/lib/src/visualViewport.ts` — create: single-owner `visualViewport` height/offset tracker helper + unit test
- `packages/lib/src/screenKeyboard.ts` — harden iPad floating keyboard / pointer transition edge cases + unit test
- `packages/app/src/shell/Shell.tsx`, `Shell.module.css` — narrow wide-shell (`768-959px`) collapsible overlay sidebar context, safe-area padding, `visualViewport` height binding
- `packages/app/src/shell/TitleBand.tsx`, `TitleBand.module.css` — persistent chats sidebar toggle button when sidebar is collapsible (`768-959px`), safe-area top inset
- `packages/app/src/shell/mobile/MobileShell.tsx`, `MobileShell.module.css` — `visualViewport` height/top binding
- `packages/app/src/shared/SidebarLayout.tsx`, `SidebarLayout.module.css` — overlay drawer presentation when host shell marks sidebar collapsible, keeping chat mounted and desktop widths intact
- `packages/app/src/features/sidePanel/SidePanelLayout.tsx`, `SidePanel.module.css`, `SidePanelRail.module.css`, `useWindowFitsHalf.ts` — safe `pageMinimum` with collapsed sidebar, `.sizeButton` `@media (hover: none)` visibility, safe-area bottom/top/right insets on rail
- `packages/app/src/features/settings/SettingsDialog.module.css` — smaller `--modal-overlay-inset` below `1024px`
- `packages/app/src/features/agents/Screen.module.css`, `features/chats/RunningAgents.module.css`, `features/chats/ComposerBanner.module.css`, `features/changes/PullRequestChip.module.css` — `@media (hover: none)` fallbacks
- `packages/components/src/SplitView/SplitView.tsx`, `SplitView.test.tsx` — container-width driven single-column fallback
- `packages/components/src/SettingsLayout/SettingsLayout.tsx`, `SettingsLayout.module.css`, `SettingsLayout.test.tsx` — measured container `< 760px` compact mode
- `packages/components/src/Resizable/Resizable.module.css` — wider hit target under `(pointer: coarse)`
- `packages/styles/src/auth-layout.css` — `env(safe-area-inset-*)` padding

**Done when:** Unit tests for `visualViewport`, `SplitView`, `SettingsLayout`, `Shell`, and `SidePanelLayout` pass, and lint + typecheck pass with zero regressions at desktop widths (`>= 960px`).
**Verify:** `bun --cwd packages/lib run test && bun --cwd packages/components run test src/SplitView/SplitView.test.tsx src/SettingsLayout/SettingsLayout.test.tsx && bun --cwd packages/app run test src/shell/Shell.test.tsx src/shell/TitleBand.test.tsx src/shell/mobile/MobileShell.test.tsx && bun --cwd packages/components run typecheck && bun --cwd packages/app run typecheck`
**Evidence:** Committed `d4460288b` (`feat(app): adapt shell for tablet portrait, safe areas, and touch`). Passed `packages/lib` (103 tests), `packages/components` (34 tests), `packages/app` (61 + 22 tests), `typecheck` across lib/components/app, Biome lint on all 30 files, and initial visual screenshots at phone/iPad/desktop sizes. Full visual & code review scheduled in Stage 5. — Scaffold `apps/mobile` Capacitor 9 package, native transport adapters, and monorepo wiring

**Depends on:** Stage 1 (`CLO-1156`).
**Stage task:** `CLO-1157`
**Assignment:** Code thread after Stage 1 lands.

**This stage:** Creates the `@clowdy/mobile` workspace package with Capacitor 9.2.1 + official MIT plugins, builds the explicit native HTTP/SSE/WebSocket adapters, multi-backend `MobileBackendsBridge` (Clowdy Cloud + self-hosted), platform plugin wiring, isolated `/preview-frame.html`, and integrates `apps/mobile` into all monorepo tooling and docs.

- [x] Complete (`abacc554e`)
  - [x] `apps/mobile/package.json`, `vite.config.ts`, `tsconfig.json`, `vitest.config.ts`, `capacitor.config.ts`, `src/index.html`, `src/main.tsx`, `src/App.tsx`, `src/base.css`, `src/public/preview-frame.html`
  - [x] `apps/mobile/src/native/clowdyNative.ts`, `nativeFetch.ts`, `nativeWebSocket.ts`, `mobileBackends.ts`, `platformBridge.ts` + thorough unit tests (62 tests passing across `nativeFetch.test.ts`, `nativeWebSocket.test.ts`, `mobileBackends.test.ts`, `platformBridge.test.ts`)
  - [x] Root `biome.json`, `.gitignore`, `scripts/cli.ts`, `scripts/licenses.ts` + `THIRD-PARTY-LICENSES.md`, `AGENTS.md`, `README.md`, `CHANGELOG.md` updated
  - [x] `bun install` succeeded cleanly under `minimumReleaseAge` (pinned `@capacitor/status-bar@9.0.3` and `@capacitor/filesystem@9.0.0`), `@clowdy/mobile` builds, tests, lints, and typechecks cleanly

**Read**

- `AGENTS.md`, `bunfig.toml`, `biome.json`, `scripts/cli.ts`, `scripts/licenses.ts`
- `.briefback/capacitor-mobile-app/research/capacitor-stack.md`, `backend-auth-networking.md`
- `apps/web/package.json`, `apps/web/vite.config.ts`, `apps/desktop/src/main/backends/signIn.ts`, `packages/app/src/features/backends/webBackends.ts`

**Files**

- `apps/mobile/**` — create new workspace package `@clowdy/mobile`
- `biome.json`, `.gitignore`, `scripts/cli.ts`, `scripts/licenses.ts`, `THIRD-PARTY-LICENSES.md`, `AGENTS.md`, `README.md`, `CHANGELOG.md` — monorepo integration

**Done when:** `bun --cwd apps/mobile run build`, `test`, `lint`, `typecheck` all pass with exit code 0 and `THIRD-PARTY-LICENSES.md` is current.
**Verify:** `bun --cwd apps/mobile run build && bun --cwd apps/mobile run test && bun --cwd apps/mobile run typecheck && bun --cwd apps/mobile run lint`
**Evidence:** Committed `abacc554e` (`feat(mobile): scaffold Capacitor 9 app and native transport layer`). Passed `bun install`, `bun run --cwd apps/mobile build`, `test` (62 tests), `typecheck`, `lint`, `bun run lint:root`, `tsc --noEmit -p scripts`, and `./clowdy licenses`. Independent code review scheduled in Stage 5. — Generate iOS/iPadOS and Android native projects, inline `ClowdyNative` plugins, and brand assets

**Depends on:** Stage 3 (`CLO-1157`).
**Stage task:** `CLO-1158`
**Assignment:** Code thread after Stage 3 lands.

**This stage:** Generates Capacitor 9 iOS (SwiftUI + SPM) and Android (AGP 9 + API 37) projects under `apps/mobile/ios` and `apps/mobile/android`, implements the inline Swift and Kotlin `ClowdyNative` plugins (HTTP/SSE/redirect-refusal/cancel, WebSocket with headers & negotiated subprotocol, Keychain/Keystore secret storage), configures full iPhone/iPad/Android multitasking, safe areas, edge-to-edge, deep links, network security, adaptive brand icons, and light/dark launch screens, and proves iOS/iPadOS compilation via `xcodebuild`.

- [x] Complete (`05c439c1f`)
  - [x] `apps/mobile/ios/` generated with SPM + SwiftUI, `ClowdyNativePlugin.swift`, `CustomBridgeViewController.swift`, updated `CapacitorView.swift`, `Info.plist`, `project.pbxproj` (`TARGETED_DEVICE_FAMILY = "1,2"`, `UIRequiresFullScreen = false`, all 4 iPad orientations, `clowdy://`, permissions), universal app icons & adaptive LaunchScreen
  - [x] `apps/mobile/android/` generated with AGP 9 + API 37, `ClowdyNativePlugin.kt`, `MainActivity.java`, `build.gradle` (OkHttp + ProGuard rules), `AndroidManifest.xml`, `network_security_config.xml`, `backup_rules.xml`, adaptive icons & AndroidX SplashScreen light/dark themes
  - [x] `bun run --cwd apps/mobile cap:sync` and `xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build` passed with exit code 0

**Read**

- `.briefback/capacitor-mobile-app/research/capacitor-stack.md`, `backend-auth-networking.md`
- `apps/mobile/src/native/clowdyNative.ts`, `apps/mobile/capacitor.config.ts`
- `assets/icon-light.svg`, `assets/icon-dark.svg`, `apps/desktop/build/icon.png`

**Files**

- `apps/mobile/ios/**` — generated Capacitor 9 iOS/iPadOS project + inline Swift plugin + icons/launch screen
- `apps/mobile/android/**` — generated Capacitor 9 Android project + inline Kotlin plugin + icons/splash/configs
- `apps/mobile/scripts/generate-assets.ts` (optional helper if needed to render icons/splash cleanly from brand assets)

**Done when:** Both native projects are cleanly configured, `cap sync` passes, and `xcodebuild -sdk iphonesimulator` compiles the universal iPhone+iPad Swift/SPM app cleanly.
**Verify:** `bun --cwd apps/mobile x cap sync && xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`
**Evidence:** Committed `05c439c1f` (`feat(mobile): add iOS, iPadOS, and Android Capacitor native projects`). Passed `apps/mobile` build, `cap:sync`, `xcodebuild -sdk iphonesimulator` (Swift 6 strict concurrency, exit 0), `bun run lint`, and `bun run lint:root`. Remaining environment limits: no local JDK/Android SDK for Gradle compilation and no iOS Simulator runtime image installed locally. Independent review scheduled in Stage 5. — Visual review, independent code review, integrated checks, and merge into `next`

**Depends on:** Stages 1, 2, 3, 4 (`CLO-1156`, `CLO-1155`, `CLO-1157`, `CLO-1158`).
**Stage task:** `CLO-1159`
**Assignment:** Visual review (`design` thread), independent code review (`review` thread), and final integration/delivery by coordinator.

**This stage:** Visually inspects rendered screenshots across iPhone, iPad portrait/landscape/Split View, and Desktop widths (fixing any layout/spacing/overflow defects), runs an independent code review across TypeScript, Swift, Kotlin, and monorepo configs (fixing valid findings), runs final integrated verification gates, commits cleanly by slice with attribution trailers, merges `kachurun/capacitor-mobile-app` into `next` in the main checkout (without touching unrelated dirty files), runs the full test suite on `next`, pushes `next`, and opens/updates the `next -> main` PR linked via `clowdy chat pr-link`.

- [x] Complete (`17a414d2e`, `1aa763415`, `85ea894e2`, `cc737d08f`)
  - [x] Visual review screenshots inspected at `390x844`, `375x667`, `844x390`, `820x1180`, `834x1194`, `1024x1366`, `1194x834`, `1366x1024`, `500x1024`, `1440x900` across Auth gate, Chat, Info, Changes, Files, Tasks, Terminal, SettingsDialog, and app icons — all 6 visual issues resolved (`1aa763415`, `85ea894e2`, `cc737d08f`)
  - [x] Independent code review completed across all 4 stages and all 8 findings fixed & re-verified (`17a414d2e`)
  - [x] Final integrated checks green on `kachurun/capacitor-mobile-app`: `apps/mobile` build, `cap:sync`, `xcodebuild -sdk iphonesimulator`, full monorepo `bun run lint` (15/15 packages + root), and `bun run typecheck` (15/15 packages + scripts)
  - [ ] Merge `kachurun/capacitor-mobile-app` into `next` (merge commit in main checkout), run full `bun run test` on `next`, push `next`, and open/update the `next -> main` PR linked with `clowdy chat pr-link`

**Verify:** Integrated lint, typecheck, affected Vitest suites, `cap sync`, `xcodebuild -sdk iphonesimulator`, visual screenshots, and full test suite after merge into `next`.
**Evidence:** Code review passed after `17a414d2e` (all 8 findings fixed, 72 mobile tests, `xcodebuild` exit 0). Visual review verified desktop `1440x900` unchanged and all 6 mobile/iPad visual findings resolved across `1aa763415`, `85ea894e2`, and `cc737d08f`. Final pre-merge `apps/mobile build`, `cap:sync`, `xcodebuild -sdk iphonesimulator`, `bun run lint` (15/15), and `bun run typecheck` (16/16) all exited 0. Merging into `next` and running full `bun run test` next.

**Verify:** `bun run lint`, `bun run typecheck`, affected package Vitest runs, `bun --cwd apps/mobile run build`, `bun --cwd apps/mobile x cap sync`, `xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build`, visual screenshots across iPhone/iPad/Desktop, and full `bun run test` after merging into `next`.
**Evidence:** Pending.
**Delivery:** Per user instruction, merge `kachurun/capacitor-mobile-app` into `next` in `/Users/bionic/WORK/My/@kachurun/clowdy` with a merge commit (preserving worktree/branch), push `next`, open or update the `next -> main` PR and link it with `clowdy chat pr-link`, and report outcome plus remaining device/Android verification limits.
