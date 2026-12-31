# Mobile PWA Web Push Notifications Plan

- **Feature task:** `CLO-1280`
- **Branch / Checkout:** `/root/Clowdy/projects/clowdy` (`next`)
- **Status:** Complete

## Settled Decisions

1. **Mobile installed PWA only:** Web Push registration and Service Worker subscription are strictly gated to installed standalone mobile PWAs (`(display-mode: standalone)` or `navigator.standalone === true`, AND mobile touch / compact device). Regular browser tabs (desktop or mobile) and desktop browsers never register a push subscription or receive background browser notifications.
2. **Regular mobile browser tab UI:** When opened in a regular mobile browser tab (not installed as a PWA), Settings → Notifications shows a hint explaining how to install Clowdy to the Home Screen on iPhone (Safari Share → Add to Home Screen) and Android (browser menu → Add to Home screen / Install app), and also suggests installing the native mobile app with a link to GitHub Releases (`https://github.com/reforma-ai/clowdy/releases/tag/mobile`).
3. **Server VAPID keys:** Auto-generate an ECDSA P-256 VAPID keypair on first startup and persist it in the backend database (`web_push_keys`, singleton row `id = 1`, concurrency-safe across Postgres replicas via `ON CONFLICT DO NOTHING` + re-read), with optional env var overrides (`CLOWDY_BACKEND_VAPID_PUBLIC_KEY`, `CLOWDY_BACKEND_VAPID_PRIVATE_KEY`, `CLOWDY_BACKEND_VAPID_SUBJECT`). Zero extra npm dependencies (`node:crypto` + `fetch`, RFC 8291 `aes128gcm` + RFC 8292 VAPID ES256).
4. **Browser session binding:** Web Push registrations live in `web_push_registrations` keyed by `sessionId REFERENCES browser_sessions(id) ON DELETE CASCADE` (not `credential_lifecycle`, because web access tokens are short-lived and rotate on refresh). Signing out, revoking sessions, disabling an account, or session expiration automatically drops the registration.
5. **Safari iOS `userVisibleOnly` compliance:** Every `push` event in `/sw.js` MUST call `self.registration.showNotification(...)` inside `event.waitUntil(...)` (no silent data pushes, no foreground suppression inside the SW, preventing Safari's 3-strike subscription revocation). Deduplication and read-state clearing happen on the client side (`notifications.show` skips duplicate local alerts when Web Push is active; `notifications.remove` and opening a chat close matching notifications via `registration.getNotifications({ tag: chatId })`).

## Shared Contract (`packages/protocol/src/backend.ts`)

- `GET /v1/session/push` → `BackendPushConfigResponse`: `{ web: { active: boolean; vapidPublicKey?: string } }`
- `PUT /v1/session/push` → accepts `BackendSessionPushRegistration` (`BackendPushRegistration` for `identity.kind === 'desktop'` or `BackendWebPushRegistration` with `platform: 'web'`, `endpoint`, `p256dh`, `auth`, `locale`, `scope`, `replies`, `completionSound`, `attentionSound` for `identity.kind === 'browser'`), returns `{ active: boolean }`
- `DELETE /v1/session/push` → deletes push registration for current desktop credential or browser session, returns `{ ok: true }`
- Encrypted Web Push payload (`BackendWebPushPayload`): `{ title, body, kind, spaceName?, sound, data: { projectId, chatId, machineId }, eventId? }`

## Stages

### [x] Stage 1 (`CLO-1281`): Backend Web Push provider, VAPID persistence, and session push routes
- **Commit:** `2439491a8`
- **Owns:** `apps/daemon/src/backend/push/*`, `apps/daemon/src/backend/sqlite.ts`, `apps/daemon/src/backend/postgres/*`, `apps/daemon/src/backend/http/routes/usersAndAuth.ts`, `apps/daemon/src/backend/http/dispatch.ts`, `apps/daemon/src/backend/main.ts`, `apps/daemon/src/backend/server.ts`, `apps/daemon/server/README.md`, `apps/daemon/src/backend/README.md`, `apps/daemon/test/backend-push-web.test.ts` (and updated schema/push tests).
- **Details:**
  - Schema v51 in SQLite and PostgreSQL (`web_push_keys` + `web_push_registrations` referencing `browser_sessions(id) ON DELETE CASCADE`, migration v50 → v51, fresh init, and `TABLES` / `importSqlite.ts` consistency).
  - Pure `node:crypto` RFC 8291 (`aes128gcm` ECDH P-256 + HKDF-SHA256 + AES-128-GCM) + RFC 8292 (VAPID ES256 JWT) `WebPushProvider` with SSRF guard on endpoints (`https://` only, rejecting loopback/private/link-local hosts unless an explicit test endpoint override is set), 404/410 → `'gone'`, 429/5xx retry via `askTwice`, never logging endpoints/keys/titles.
  - VAPID loader: optional `CLOWDY_BACKEND_VAPID_PUBLIC_KEY` + `CLOWDY_BACKEND_VAPID_PRIVATE_KEY` + `CLOWDY_BACKEND_VAPID_SUBJECT` env vars (fail fast on partial/invalid config); otherwise auto-generate and persist in `web_push_keys` on DB open/startup. Subject defaults to configured `publicOrigin` (if `https://`) or `mailto:noreply@clowdy.app`.
  - `BackendPush` handles `registerWeb`, `unregisterWeb`, `webConfig()`, unions `web_push_registrations` into `activeMachines`, `forgetExpired`, and `send`, caps per-account web registrations (10 latest), and removes `'gone'` rows by `(sessionId, endpoint, updatedAt)`.
  - `GET /v1/session/push` returns `{ web: { active, vapidPublicKey? } }`; `PUT`/`DELETE /v1/session/push` support `identity.kind === 'browser'` for `platform: 'web'` (rejecting cross-kind registrations) and trigger `hub.syncPush`.
- **Checks:** `bun test` for new Web Push provider, VAPID persistence/env overrides, SQLite + Postgres schema v50→v51 migration, route auth, delivery/`gone` cleanup, plus daemon lint & typecheck.

### [x] Stage 2 (`CLO-1282`): Mobile PWA Service Worker, Web Push controller, and Notifications UI
- **Owns:** `apps/web/src/public/sw.js`, `apps/web/src/webPush.ts`, `apps/web/src/webPush.test.ts`, `apps/web/src/WebWorkspace.tsx`, `apps/web/src/WebWorkspace.test.tsx`, `packages/app/src/platform/mobileHooks.ts`, `packages/app/src/features/settings/NotificationsPage.tsx`, `packages/app/src/features/settings/NotificationsPage.test.tsx`, `packages/i18n/messages/desktop/{en,ru,es}.json` (plus rebuilt `packages/i18n/src/generated/`).
- **Details:**
  - `apps/web/src/public/sw.js`: classic Service Worker at root scope `/`. Handles `push` (parses `BackendWebPushPayload`, always calls `self.registration.showNotification` with `tag: chatId`, `icon: '/icons/icon-192.png'`, `badge: '/icons/icon-192.png'`, `silent: !sound`, `data`), `notificationclick` (closes notification, focuses existing window client and posts `{ type: 'clowdy-notification-click', projectId, chatId }`, or opens `/?notificationProject=...&notificationChat=...`), and `pushsubscriptionchange` (notifies open clients to resync).
  - `apps/web/src/webPush.ts`: `detectWebPushEnvironment()` distinguishing `'mobile-pwa'` (`standalone` + mobile/coarse pointer), `'mobile-browser'` (not standalone + mobile/coarse pointer, with OS hint `'ios' | 'android' | 'other'`), and `'unsupported'` (desktop or browser without Push/SW APIs). `WebPushController` only activates in `'mobile-pwa'` mode: registers `/sw.js`, fetches `GET /v1/session/push`, subscribes via `pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })` only after user grants permission, syncs `PUT /v1/session/push` on preference/locale changes, calls `DELETE /v1/session/push` on sign-out or permission loss, routes `notificationclick` messages and initial query params (`notificationProject`/`notificationChat`, stripped via `history.replaceState`), and clears notifications via `registration.getNotifications({ tag: chatId })`.
  - `packages/app/src/platform/mobileHooks.ts` & `NotificationsPage.tsx`:
    - In `'mobile-pwa'` mode: registers `MobileNotifications` hook so `NotificationsPage` shows the standard System notifications Allow / Enabled / Blocked row, and `notifyActivity.ts` skips duplicate local notifications while Web Push is active and clears read notifications via `remove`.
    - In `'mobile-browser'` mode: registers a `webPushInstallHint` hook (no `notifications` hook, so in-app toasts still work normally while the tab is open). `NotificationsPage` shows a clean card row/hint explaining how to add Clowdy to the Home Screen on iPhone and Android to get notifications, plus a `LinkButton` suggesting the native mobile app (`https://github.com/reforma-ai/clowdy/releases/tag/mobile`).
  - `packages/i18n`: add English, Russian, and Spanish strings (following AGENTS.md copy rules: no trailing periods on single-sentence UI text) and rebuild `@clowdy/i18n`.
- **Checks:** focused Vitest tests in `apps/web` and `packages/app`, `apps/web` build verifying `dist/sw.js`, lint & typecheck.

### [x] Stage 3 (`CLO-1283`): Integrate, visually verify, independent code review, and deliver
- **Depends on:** `CLO-1281`, `CLO-1282`
- **Details:**
  - Verify `apps/web` production build and `loadBackendWeb` serving `/sw.js` with `no-cache` and valid CSP.
  - Visually verify `NotificationsPage` in headless Chrome at mobile 390×844 (both regular mobile browser tab with install hint + mobile app link, and installed mobile PWA permission row, in light and dark themes).
  - Run an independent `review` thread across the entire diff; fix any valid findings.
  - Run integrated lint/typecheck/tests across `packages/protocol`, `apps/daemon`, `packages/app`, `apps/web`.
  - Commit cleanly by path on `next` (leaving unrelated dirty terminal files untouched) and push `next`.
