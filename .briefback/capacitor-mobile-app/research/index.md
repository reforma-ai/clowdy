# Capacitor Mobile App Research Index

**Question & scope:** How to build a Capacitor mobile app (`apps/mobile`) for iPhone, iPad, and Android that matches or exceeds Clowdy's PWA experience, reusing `@clowdy/app` cleanly in the monorepo.

## Summary

1. **Networking & auth (`backend-auth-networking.md`):** Clowdy's collaboration backend (`apps/daemon/src/backend`) sends no CORS headers, handles no preflight `OPTIONS`, and rejects any foreign `Origin` or `sec-fetch-site: cross-site` on both `/v1/*` and WebSocket upgrades before reading auth credentials. Browser `/auth/*` cookies are `SameSite=Strict; Path=/auth/`. Therefore a bundled Capacitor UI **must** route backend HTTP traffic through native HTTP (`CapacitorHttp`, which sends no `Origin` header) and WebSocket traffic through a small native WebSocket plugin (sending `Authorization: Bearer <token>` and `x-clowdy-backend-protocol: 1` with no `Origin`). Sign-in reuses the existing device grant flow (`/auth/desktop/start` + system browser sheet + `/auth/desktop/poll`, omitting `platform` so existing `cloud.clowdy.app` and self-hosted backends accept it today with zero backend changes).
2. **iPad & native WebView UX (`ipad-mobile-ux.md`):** iPad portrait (768–834px) renders the desktop `Shell` (since `COMPACT_SCREEN_QUERY` is `<= 767px`), where fixed column minimums overflow (`580 + 280 + 52 = 912px`), `SplitView` forces two columns inside a ~488px panel, `SettingsDialog` leaves 328px of content width, and `Shell`/`TitleBand`/`SidePanelRail`/`auth-layout.css` lack `env(safe-area-inset-*)`. On iOS/iPadOS WKWebView, `interactive-widget=resizes-content` is ignored so the software keyboard covers the composer unless `visualViewport` height tracking is applied. External links, OAuth, Android hardware back, file downloads, status/navigation bar theming, and app resume/network wake need native bridges.
3. **Capacitor stack & monorepo (`capacitor-stack.md`):** Capacitor 9 (`9.2.1`) is the current stable major release (Node >= 24, MIT-licensed). iOS uses SwiftUI + Swift Package Manager exclusively (iOS 16.0+, works cleanly with local Xcode 27.3 / `iphonesimulator27.3` SDK, no CocoaPods drift). Android targets SDK 37 / AGP 9 / Java 21 with built-in `@capacitor/core` `SystemBars` for Android 15–17 edge-to-edge. Pin `@capacitor/status-bar@9.0.3` (8.3d old) to satisfy `bunfig.toml` `minimumReleaseAge`. Root `bunfig.toml` already sets `linker = "hoisted"`; run `cap` commands with `cwd = apps/mobile` and list every Capacitor plugin directly in `apps/mobile/package.json`.

## Topic pages

- [Backend auth and networking](backend-auth-networking.md) — CORS/Origin guards, `/auth/desktop/*` device grant, `/v1/*` native bearer & WebSocket headers, multi-backend support, attachments, preview frame, notifications
- [iPad and mobile UX parity](ipad-mobile-ux.md) — Viewport matrix across iPad sizes & Split View, `Shell` portrait overflow, `SplitView`, `SettingsLayout`, safe areas, touch fallbacks, iOS WKWebView keyboard, Android back button, links/downloads/haptics
- [Capacitor stack and monorepo setup](capacitor-stack.md) — Capacitor 9.2.1 + plugin versions & `minimumReleaseAge` check, iOS/iPadOS SPM + SwiftUI config, Android API 37 edge-to-edge config, Bun workspace integration

## Key files and modules

- `packages/app/src/root.ts` — `createWebRoot` cloud-only workspace bootstrap
- `packages/app/src/features/backends/` — `webBackends.ts`, `cloudWebAuth.ts`, `DesktopAuthGate.tsx`, `backendsStore.ts`
- `packages/app/src/daemon/` — `httpTransport.ts`, `interactiveSocket.ts`, `terminalStream.ts`, `hostedBrowserStream.ts`, `httpFileSystem.ts`, `registry.ts`
- `packages/app/src/shell/` — `AppShell.tsx`, `Shell.tsx`, `Shell.module.css`, `TitleBand.tsx`, `browserBack.ts`, `mobile/MobileShell.tsx`
- `packages/app/src/theme.ts` — theme state & system bar painting
- `packages/components/src/` — `Modal/`, `SettingsLayout/`, `Resizable/`
- `packages/lib/src/` — `compactScreen.ts`, `screenKeyboard.ts`, `backLayers.ts`
- `apps/daemon/src/backend/` — `server.ts`, `http/guards.ts`, `authHttp.ts`, `auth/schemas.ts`, `web.ts`
- `apps/desktop/src/main/backends/signIn.ts` — reference `DesktopSignIn` device grant flow
- `apps/web/vite.config.ts` — reference browser Vite pipeline

## Practical verification

- **Web & unit checks:** `bun run lint`, `bun run typecheck`, focused Vitest suites across `packages/lib`, `packages/components`, `packages/app`, `apps/web`, `apps/mobile`, plus `bun run build` for `@clowdy/mobile` and `cap sync`.
- **iOS / iPadOS native build:** `xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' CODE_SIGNING_ALLOWED=NO build` (Xcode 27.3 with `iphonesimulator27.3` SDK is installed locally).
- **Visual verification:** Headless Chromium screenshots against the fixture renderer (and built `@clowdy/mobile` app) across iPhone (`390x844`), iPad portrait (`820x1180`, `834x1194`), iPad landscape (`1194x834`, `1366x1024`), Split View (`500x1024`), and Desktop (`1440x900`) with `(pointer: coarse)` / `(hover: none)` emulation.

## Open questions and limits

- **No Android SDK / JDK locally:** Android Gradle compilation and emulator runtime cannot run on this Mac (only `adb` is installed); Android native code must be statically verified and built in CI or Android Studio.
- **No iOS Simulator runtime image installed locally:** `xcodebuild -sdk iphonesimulator` compiles the full Swift/SPM app binary cleanly, but `simctl list runtimes` is empty, so interactive iOS Simulator boot is unavailable on this machine without downloading a runtime image.
- **Server-side remote push (APNs/FCM):** Not implemented in `apps/daemon/src/backend`; local foreground/active notifications can be wired now, while server-side remote push belongs in a follow-up Backlog task.
- **Custom CA pinning for self-hosted backends:** Mobile relies on OS-installed trust profiles unless custom native TLS pinning is added later.
