# Backend auth and networking for a Capacitor mobile app

Research for the Capacitor app (iPhone, iPad, Android). Scope: how `apps/web`, the desktop app and the collaboration backend (`apps/daemon/src/backend`) authenticate, handle Origin and CORS, open WebSockets and SSE, and handle notifications. Each claim cites a file and line from the worktree at `kachurun/capacitor-mobile-app`.

## Core recommendation

Build the mobile app as a bundled UI (`@clowdy/mobile` on `@clowdy/app`) that talks to Clowdy backends through a **native transport**, not through the WebView's own network stack. Concretely:

1. **HTTP:** enable `CapacitorHttp` (`plugins.CapacitorHttp.enabled: true`). It patches `window.fetch`, so `packages/app`'s existing bearer code runs without changes. Native requests carry no `Origin`, and CORS does not apply.
2. **WebSockets:** a small native WebSocket plugin with headers (`Authorization` and `x-clowdy-backend-protocol: 1`), binary frames both ways. `CapacitorHttp` does not patch WebSocket, and the WebView's own WebSocket always sends an `Origin`, which the backend refuses.
3. **Sign-in:** the device grant (`/auth/desktop/start`, then the consent page, then `/auth/desktop/poll`) with the verification code, opened in the system browser sheet. No custom URL scheme and no loopback. Social sign-in works inside that consent page because `social.ts` already returns to `/desktop-authorize`.
4. **Storage:** the client credential (90 days, no refresh token) and the backend connections go to Keychain and Keystore, like the desktop's encrypted credentials.
5. **Preview frames:** the bundle serves `/preview-frame` locally, as `apps/desktop/src/main/protocol.ts` does, because the backend will not let a foreign origin frame it.

Backend changes are not needed for the core path. Mobile does need one: `BACKEND_MACHINE_PLATFORMS` only accepts `linux | darwin | windows` (`packages/protocol/src/backend.ts:208-209`). `/auth/desktop/start` validates `platform` with `z.enum` (`apps/daemon/src/backend/auth/schemas.ts`, `desktopStartSchema`), so sending `ios` or `android` fails with 400. Either extend the enum or omit `platform`.

## Blocking facts

These constrain the design. Each one rules out a direct WebView approach.

**B1. The backend sends no CORS headers and handles no preflight.**
- `grep access-control apps/daemon/src/backend` finds nothing. The `access-control-*` headers live in the local daemon (`apps/daemon/src/http/server.ts:229-260`, `ALLOWED_HEADERS` in `apps/daemon/src/http/guard.ts:8`) and in the desktop's workspace connection (`apps/desktop/src/main/backends/workspaceConnection.ts:831-882`). Neither one is the Cloud backend.
- No `OPTIONS` handling exists in `apps/daemon/src/backend/server.ts` or `apps/daemon/src/backend/http/`.
- Consequence: a WebView `fetch` from `capacitor://localhost` (iOS) or `https://localhost` (Android) with `Authorization` triggers a preflight that gets no `Access-Control-Allow-*` response. The request fails in the browser.

**B2. `/v1/*` refuses any request that carries an `Origin` other than the backend's own.**
- `originAllowed` (`apps/daemon/src/backend/http/guards.ts:115-135`) returns false when `Origin` is present and is not exactly `${protocol}//${url.host}`. It also refuses when `sec-fetch-site` is `cross-site`, which any `capacitor://` or `https://localhost` origin is.
- The gate in `apps/daemon/src/backend/server.ts:273-282` throws `forbidden` before the token is even read.
- A later check (`server.ts:314`) refuses any `Origin` on a non-client principal, so only a client token could be used with an Origin, and the gate above already stops it.
- So a WebView call with a foreign Origin gets 403, even with CORS headers added, unless `originAllowed` changes too.

**B3. `/auth/*` browser routes need the backend's own Origin, or none on GET.**
- `apps/daemon/src/backend/authHttp.ts:71-79`: for non-native routes, a supplied `Origin` must equal the backend origin. Without one, only a `GET` with `sec-fetch-site: same-origin` passes, so a POST without Origin (what `CapacitorHttp` sends) is refused too.
- The only native exception is `/auth/desktop/{start,poll,cancel}` (`authHttp.ts:37` and `:69-71`). It needs no `Origin` and `x-clowdy-backend-protocol: 1`. Those routes are the ones a native client uses.

**B4. Browser cookies cannot cross into a Capacitor origin.**
- The session cookie is `HttpOnly; SameSite=Strict; Path=/auth/` (`apps/daemon/src/backend/auth/schemas.ts`, `buildAuthCookieNames`). It is never sent from a cross-site context, so a `capacitor://` WebView never gets it.
- The web client also needs `x-clowdy-proof` (a per-origin value stored in `localStorage`) and `x-clowdy-csrf` on POSTs (`apps/web/src/auth.ts:106-132`).

**B5. Live updates on Cloud are polled, not pushed.**
- No SSE or push endpoint serves Cloud task data. `packages/app/src/features/backends/taskSource.ts` polls every `POLL_INTERVAL_MS = 3000` (line 56) while the window is visible (`watch()`, lines 948-995).
- `packages/app/src/daemon/sse.ts` is a `text/event-stream` parser. It is used for the local daemon, not for Cloud.

**B6. The backend has no push delivery.**
- Nothing under `apps/daemon/src/backend` or `packages/protocol/src` sends Web Push, APNs or FCM. A search for `push`, `webpush`, `apns`, `fcm` and `firebase` finds only git-push and SSH-agent code.
- Notifications on the backend are email only (`apps/daemon/src/backend/mail.ts`, and `accounts.notifyLogin` on social sign-in).

**B7. The preview frame cannot be framed from another origin.**
- `PREVIEW_FRAME_POLICY` (`packages/protocol/src/previewFrame.ts`) sets `frame-ancestors 'self'`. `CONTENT_POLICY` in `apps/daemon/src/backend/web.ts` sets `frame-ancestors 'none'` for every other page.
- `packages/app/src/stream/OptionPreviews.tsx:258` uses `src={PREVIEW_FRAME_PATH}`. In a bundled UI this must resolve to the bundle's own copy, like `apps/desktop/src/main/protocol.ts:58`.

## 1. Default Cloud URL and self-hosted backends

**Where the Cloud URL lives.** `DEFAULT_CLOUD_BACKEND_URL = 'https://cloud.clowdy.app'` in `packages/protocol/src/backend.ts:23`. The desktop reads it in `apps/desktop/src/main/backends/index.ts:26-35` (`cloudBackendUrl`). That function prefers the environment variable `CLOWDY_CLOUD_URL`, then the build-time `__CLOWDY_CLOUD_URL__`, then the default. It is passed as `cloud: { name, url }` at line 95. The connection id is `CLOUD_BACKEND_CONNECTION_ID = 'cloud'` (`packages/app/src/bridge/backends.ts:253`).

**`apps/web` connects only to its own origin.** `WebWorkspace.tsx:55-58` builds the bridge with `origin: window.location.origin` and `initialSession`. `apps/web/src/auth.ts:120` calls relative `/auth/${path}`. The web app never names a Cloud URL.

**Desktop connects to Cloud plus optional self-hosted servers, in the main process.**
- The renderer does not call the network. `apps/desktop/src/preload/index.ts:69-99` exposes a `BackendsBridge` over IPC (`request`, `readBinary`, `signIn`, `signOut`, `ensureWorkspace`, `addRemote`, `openAdministration`).
- Each connection has `url`, an optional pinned `ca` (`apps/desktop/src/main/remote/browserCloudProxy.ts:38-39`), and a credential in an encrypted store (`apps/desktop/src/main/backends/secrets.ts`). Connections are saved in `connections.json` (`apps/desktop/src/main/backends/store.ts`).
- Backend URLs must be `https`, or `http` on loopback only (`browserCloudProxy.ts:62-66`).
- The web bridge (`packages/app/src/features/backends/webBackends.ts:109`, `createWebBackendsBridge`) takes one origin and one token. Its `addRemote` and `leave` exist on the bridge type, but the web client has one backend.

**Multi-backend model.** `packages/app/src/bridge/daemons.ts:7` (`enrolledDaemonId`) names a machine by `connectionId` and `machineId`. `packages/app/src/features/backends/backendsStore.ts:455-456` holds one `Backends` singleton per window. A mobile app will need the same shape: a list of connections, each with its own credential, and enrolled machines keyed by connection.

## 2. Auth protocols on `apps/daemon/src/backend`

### 2a. Browser `/auth/*` (cookies, proof, CSRF)

- **Login** (`/auth/login`, `apps/daemon/src/backend/auth/publicRoutes.ts:246`) creates a `browser_sessions` row that lasts **7 days** (`apps/daemon/src/backend/auth.ts:310`, `Date.now() + 7 * DAY`). It returns `{ backendId, userId, csrf, proof, expiresAt, apiToken }`.
- **Cookie:** `clowdy_<digest(backendId+origin)>`, `HttpOnly; SameSite=Strict; Path=/auth/; Max-Age=604800` (`authHttp.ts` `setSessionCookie`, and `auth/schemas.ts`).
- **Proof:** a random value. The server stores its digest. The client keeps the raw value in `localStorage['clowdy-session-proof']` and sends it as `x-clowdy-proof` (`apps/web/src/auth.ts:106-108`, `:165-167`). The session lookup needs the token digest, the proof digest and the origin together (`auth.ts:332-341`), so a stolen cookie alone is not enough.
- **CSRF:** `x-clowdy-csrf` on every POST. The server keeps up to 10 recent digests (`auth.ts:31-32`, `rotateSessionCsrf` at `:285-295`). It is checked in `authHttp.ts` `validateSession` (`:113-117`).
- **Origin and Fetch Metadata** (`authHttp.ts:71-79`): an Origin must equal the backend origin, computed from the request URL and `x-forwarded-proto` when proxied. A cross-site `sec-fetch-site` is refused.
- **Host:** `/auth/*` also checks `Host` against the allowed hosts (`apps/daemon/src/backend/server.ts:262-266`).
- **CORS:** none. The browser path is same-origin only.

### 2b. Native `/v1/*` (Bearer, protocol header, grant, revoke)

- **Bearer:** `Authorization: Bearer <token>` (`server.ts`, `headerToken`, around line 310). It is required on every route except `/v1/pair` (`server.ts:303-305`).
- **Protocol header:** `x-clowdy-backend-protocol: 1` on every request. Without it, the server answers `426 protocol_mismatch` (`server.ts:289-297`), unless the request is a browser WebSocket that passes `browserWsProtocolOk` (`guards.ts:153-176`). Every native client sends it (`apps/desktop/src/main/backends/client.ts:168`, `workspaceConnection.ts:1236`).
- **Origin on `/v1`:** `originAllowed` refuses any Origin that is not the backend's own (B2). Native clients send none, so they pass.
- **Token kinds:**
  - A client credential issued by the device grant. It expires **90 days** after issue (`apps/daemon/src/backend/auth.ts:648-650`, `UPDATE credential_lifecycle SET expiresAt = now + 90 DAY`). The SQL that checks it uses `expiresAt IS NULL OR expiresAt > now` (`auth.ts:459`, `:510`).
  - A browser session's `apiToken` (prefix `bs:`), bound to the session lifetime, capped at 10 per session (`auth.ts:31`, `:261-274`).
- **Refresh:** there is no refresh token for native clients. The web client refreshes its `apiToken` by calling `POST /auth/session` (`sessionRoutes.ts:101-113`), which needs the cookie, the proof and the CSRF token. `webBackends.ts:165-181` (`refreshBearer`) calls that hook. The desktop, having no cookie, re-runs sign-in on 401 (`apps/desktop/src/main/backends/service.ts:2624-2625`, status `unauthorized`).
- **Revoke:** `POST /v1/session/revoke` (`server.ts:383-396`). It refuses any Origin, needs a client Bearer, and revokes the token and any machine connections it holds. The worker setup uses it (`apps/daemon/src/backend/worker/remoteSetup.ts:221`, `:337`). I did not trace the desktop's sign-out path to this route.
- **Device grant (`/auth/desktop/*`):**
  1. `POST /auth/desktop/start` (`publicRoutes.ts:77-79`) with `{ state, deviceName?, platform? }`. It returns `{ id, pollSecret, state, verificationCode, expiresAt, backendId }`. The transaction lasts **5 minutes** (`auth.ts:530`).
  2. The person opens the consent page on the backend (`/desktop-authorize`, referenced in `social.ts:207-211`), signs in there with the cookie session, and types the `verificationCode`. `POST /auth/desktop/authorize` (`sessionRoutes.ts:293`, body `{ id, state, consent: true, code }`).
  3. `POST /auth/desktop/grant` (`sessionRoutes.ts:299`, `auth.ts:595-614`) issues a one-time grant, bound to the state.
  4. `POST /auth/desktop/poll` (`publicRoutes.ts:81`) with `{ id, pollSecret, state, grant? }` returns the credential. The `pollSecret` stops a phishing link from completing someone else's sign-in (`auth.ts:592-593`).
  - The desktop also has a loopback mode (`apps/desktop/src/main/backends/signIn.ts:454-478`), which listens on `127.0.0.1` for the grant. Mobile should use the manual-code mode (`loopback: false`, `signIn.ts:77`).
- **Social login:**
  - `POST /auth/social/start` (`publicRoutes.ts:196-218`) returns a provider URL and sets a binder cookie (`Path=/auth/social/`, or `/` with `__Host-`).
  - The provider redirects to the backend's own `/auth/social/<id>/callback` (`social.ts:96-97`), which answers 303 to a web page (`social.ts:207-215`). Before `apps/web` gets a page there, it is the backend origin.
  - `POST /auth/social/exchange` (`publicRoutes.ts:220`) trades the `#social=<code>` handoff for a session, and needs the binder cookie from the same browser.
  - Social providers are offered only at the configured `publicOrigin` (`social.ts:83-91`). A flow started from the device grant returns to `/desktop-authorize` with `desktop` and `state` (`social.ts:209-211`). That is the path mobile can use. A custom-scheme return is not implemented.
- **CapacitorHttp:** a patched request sends no Origin, so the `/v1` gate passes. The device grant's `/auth/desktop/*` routes pass too. Other `/auth/*` routes do not (B3).

### 2c. WebSockets, SSE and enrolled-machine tunnels

- **Browser WebSocket:** a browser cannot set `Authorization`. The backend accepts the token in the `Sec-WebSocket-Protocol` header, as `terminalTokenProtocol(token)` next to the subprotocol name (`packages/protocol/src/terminals.ts:129-150`, `tokenFromTerminalProtocols`). That is only for routes `expectedBrowserWs` recognises (`guards.ts:137-151`): `/v1/interactive`, `/v1/machines/:id/daemon/v1/{terminals/:id/stream, projects/:id/fs/watch-socket, browser-stream, interactive}`. Cookies are not used. The `Origin` check happens first (`server.ts:273-282`), so a browser WebSocket from a Capacitor origin gets 403 before the token is read.
- **Native WebSocket:** `Authorization: Bearer` plus `x-clowdy-backend-protocol: 1`, with no `Origin`. `server.ts:289-299` skips the browser check when the protocol header is `1`, and `server.ts:313` takes the Bearer. Desktop uses this (`apps/desktop/src/main/remote/cloudSocket.ts:72`, `browserCloudProxy.ts:163`, Node `ws`).
- **Subprotocols in use:** `clowdy.terminal.v1` (`terminals.ts:129`), `clowdy.interactive.v…` (`packages/protocol/src/interactive.ts:36`), `clowdy.fs-watch.v1` (`guards.ts:29`), and `clowdy.browser.v1` (`.briefback/clo-281-browser-automation/research/cloud-browser-fixture/cloud-connector.ts:34`, a research file).
- **Worker and tunnel sockets:** `/v1/worker/connect` and `/v1/workspace-worker/connect` are worker-only (`server.ts:323-330`, `:401-408`). Enrolled machines are reached at `/v1/machines/:id/daemon/v1/*` through `TunnelSocketBridge` (`apps/daemon/src/backend/workspace/socket.ts`).
- **SSE:** none on the backend.

## 3. Options for Capacitor

Reference: the current desktop connects from the main process, not the renderer. A mobile native layer should mirror that: a Capacitor plugin with the `BackendsBridge` contract, so the WebView never holds the bearer.

### Option 1: bundled UI, direct native `/v1/*` (recommended)

- **Shape:** `@clowdy/mobile` bundles `@clowdy/app`. Requests go through `CapacitorHttp` (fetch) and a native WebSocket plugin. Sign-in uses the device grant in the system browser sheet (`@capacitor/browser`; the current Capacitor docs show `openInSystemBrowser` in `@capacitor/inappbrowser`, which uses SFSafariViewController on iOS and Custom Tabs on Android, so check which package the project uses).
- **Backend changes:** none for the core path. Extend the platform enum (B-section above). Serve the preview frame from the bundle.
- **CORS and Origin:** none needed because native requests send no Origin. Do not use WebView `fetch` or WebView `WebSocket`, which both fail (B1, B2, B3).
- **CapacitorHttp limits to check on a device:**
  - Binary responses (attachments, `GET .../attachments/:attachment`, `readBinary`) are returned through the bridge in encoded form, so a large file costs memory and time. The Capacitor docs say complex types must be serialized as base64 for requests (`HttpOptions.data`), and the same applies to responses.
  - Streaming bodies do not stream. Nothing on Cloud uses SSE, so the risk is small.
  - Verify the `fetch` options the app uses (`redirect: 'error'`, `AbortSignal`) are honored by the patched fetch.
- **Self-hosted with a self-signed CA:** the desktop pins a CA per connection (`ca` in `BackendConnection`). `CapacitorHttp` uses system trust. The CA would need to be installed on the device or pinned in the native layer.
- **Native WebSocket plugin:** needed for terminal, interactive, file watch, hosted browser and tunnel sockets. It must send and receive binary frames, send the Bearer and the protocol header, and close cleanly. It is custom work, since the Capacitor core has no WebSocket with headers.
- **Storage:** Keychain (iOS) and Keystore (Android) for each connection's credential, behind the same interface as `apps/desktop/src/main/backends/secrets.ts`.
- **Pros:** no backend work for the core path, one code path for every connection, offline shell, native features available, no App Store wrapper concern.
- **Cons:** custom WebSocket plugin; binary transfer cost; the sign-in code path differs from the web's cookie flow (it is the same as desktop's, which is good).

### Option 1b: bundled UI, WebView network with backend CORS

- Adds `access-control-*` headers and an OPTIONS handler, an allowlist of `capacitor://localhost` and `https://localhost`, and changes to `originAllowed` (`guards.ts:115-135`). It must also drop the `sec-fetch-site: cross-site` refusal for those origins.
- WebSockets still need a guard change, because the browser sends its Origin and `sec-fetch-site` on the upgrade.
- The allowlist is a security surface on every backend, including self-hosted ones.
- **Verdict:** more backend work and a wider attack surface than Option 1, with the same WebSocket problem. Not recommended.

### Option 2: bundled UI, cookie session on the server origin

- Would need `credentials: 'include'`, cookies with `SameSite=None; Secure`, CORS with credentials, an Origin allowlist in `authHttp.ts:71-79`, and the proof and CSRF flows to work cross-origin.
- WKWebView and Android WebView may block third-party cookies.
- The `/auth/*` browser contract (B3, B4) is built around the same-origin page. It is a poor fit.
- **Verdict:** not recommended. The only gain is reuse of the web's login, register and invitation pages inside the bundle, and those can be opened in the system browser instead.

### Option 3: thin wrapper that loads the backend URL

- **Shape:** `server.url` (or a native shell page that navigates) points the WebView at `https://cloud.clowdy.app` or a self-hosted URL. The WebView's origin then equals the backend's, so every browser-contract flow works unchanged: cookies, proof, CSRF, WebSocket Origin, preview frames. No backend changes.
- **Offline:** none. The app needs the network to show anything.
- **App Store:** a wrapper that only shows a remote website is a risk under App Review Guideline 4.2 (minimum functionality). I did not re-check the current wording. Pick native features (push, Keychain, share) to show it is more than a website.
- **Native plugin access:** Capacitor injects its bridge only into origins it is allowed to load (`server.url` and `allowNavigation`, from the Capacitor config docs, not re-verified in this session). Opening a self-hosted URL at runtime needs its host allowlisted. A wildcard allowlist exposes native plugins to any site, so it should not be used.
- **Self-hosted switching:** `server.url` is fixed at build time. Runtime switching means a native picker page that navigates, plus per-host allowlisting.
- **OAuth inside WKWebView:** Google and similar providers refuse sign-in in embedded web views (their own policy). Social sign-in would have to open the system browser, which the backend page does not do on its own. SFSafariViewController or Custom Tabs (through the Browser plugin) would be required, and the backend would need to know it is inside the shell.
- **Verdict:** the fastest path and the least code, but it weakens the App Store position and makes offline, plugin exposure and self-hosted switching harder. Useful as a fallback, not as the main design.

## 4. Special endpoints and features

**Attachments.**
- Upload: `POST /v1/spaces/:space/tasks/:task/attachments`, query `name?`, `sourceAttachmentId?` (`packages/protocol/src/backend.ts:738-741`). Body limit `MAX_ATTACHMENT_BYTES` (`apps/daemon/src/backend/http/guards.ts:182-194`).
- Download: `GET .../attachments/:attachment`, returns `ArrayBuffer` (`backend.ts:743`).
- Attach and delete: `POST .../attach` and `DELETE` (`backend.ts:744-745`).
- Mobile: upload and download both move binary. With Option 1 this runs through `CapacitorHttp` and base64, so check size and time on a real device.

**Preview frames.** See B7. `PREVIEW_FRAME_PATH = '/preview-frame'` (`packages/protocol/src/previewFrame.ts:9`). The backend serves it with `PREVIEW_FRAME_POLICY` (`web.ts:107-120`), and the desktop serves a local copy (`apps/desktop/src/main/protocol.ts:58`, and `vite.config.ts:98-100` in development). The mobile bundle must serve its own copy.

**Avatars and Gravatar.**
- The backend stores an avatar kind (`gaze`, `gravatar`, `upload`). Gravatar's URL is built as `https://gravatar.com/avatar/<digest>?d=404` (`apps/daemon/src/backend/profiles.ts:160-167`).
- The web CSP allows `img-src ... https://gravatar.com` (`web.ts:55`).
- The client renders Gaze locally and loads Gravatar or upload URLs (`packages/app/src/features/backends/UserAvatar.tsx:15-21`). Mobile needs the same URL allowance in the bundle's CSP, and images are not subject to CORS.

**Push and local notifications.**
- Backend: no push (B6). Adding it means a device-token registration route, a sender with APNs and FCM credentials (new dependencies, so `THIRD-PARTY-LICENSES.md` changes), and a source of turn-completion or attention events. I did not trace how the backend learns about turn completion today. It may not know directly.
- Desktop notifications are local Electron code (`packages/app/src/features/notifications/`: `notifyActivity.ts`, `notificationToast.tsx`). `.briefback/notifications/plan.md` describes a macOS bridge; Stage 1's "native notifications open the relevant chat" is still unchecked. There is no mobile plan.
- Capacitor's `@capacitor/push-notifications` plugin is the natural client side, if the backend gains the sender.

**Client trust notices.**
- Routes: `GET/POST /v1/client-trust/*` (`packages/protocol/src/backend.ts:951-962`). Requests expire after 10 minutes with 5 match attempts (`apps/daemon/src/backend/clientTrust.ts:14-15`).
- The web bridge refuses the physical-code routes (`webBackends.ts:28-33`: `/v1/client-trust/physical-requests` and `/v1/client-trust/physical-code`). The `localClientTrust` capability is only for the local daemon (`packages/app/src/daemon/channelConfig.ts:31-33`).
- Mobile should use the request, code and confirm routes (`ClientTrustNotice.tsx`) and treat physical-code as unavailable.

**Organization and account settings.**
- The bridge type is `WebAuthBridge` (`packages/app/src/bridge/webAuth`). In the web, it wraps `/auth/*` (`apps/web/src/WebWorkspace.tsx:84-108`) with the session proof and CSRF.
- On the desktop, `createCloudWebAuth` (`packages/app/src/features/backends/cloudWebAuth.ts:20-52`) exposes the same contract over `/v1/*` with a Bearer token, and `assertActive()` checks the connection's backend, user and URL first. That is the pattern mobile needs.
- Administration: `openAdministration(id, scope)` is on the desktop bridge (`apps/desktop/src/preload/index.ts:73`), and it opens the browser. Mobile can do the same through the system browser sheet. The org admin route is `ORG_ADMIN_ROUTE` (`WebWorkspace.tsx:25`).

## Open trade-offs

1. **WebSocket plugin:** Option 1 needs a custom native WebSocket plugin with headers and binary frames. It is the largest piece of new native code. A simpler option, Option 3, avoids it by running in the same origin.
2. **Binary transfer through `CapacitorHttp`:** attachment size limits and memory on iPad and low-end Android need a device test before committing.
3. **Self-hosted CA pinning:** the desktop pins a CA per connection. Mobile needs either device-level trust (MDM or a user-installed CA) or native pinning in the plugin.
4. **Platform enum:** `BACKEND_MACHINE_PLATFORMS` needs `ios` and `android` (or `undefined` for now). This is a protocol change that older daemons and backends may not accept, so the `since` versioning rules apply.
5. **Client credential lifetime:** 90 days with no refresh token. Expiry means a new sign-in. Whether a longer-lived or refreshable mobile credential is wanted is a product decision, and it touches the backend's session model.
6. **Push:** a real gap. It needs a backend sender, device registration, event sources, APNs and FCM credentials, and a privacy decision on what a push says.
7. **App Store position:** Option 1 is a native app with a bundled UI, which is the safer review position. Option 3 is at risk under Guideline 4.2 and needs a native feature set to justify it.
8. **Unverified:** the exact behavior of `CapacitorHttp` with `redirect`, `AbortSignal` and binary responses; the `allowNavigation` details of Option 3; whether the desktop's sign-out calls `/v1/session/revoke`; how the backend learns about turn completion for push.

## Files read

- `AGENTS.md`, `BRIEFBACK.md`, `GITFLOW.md` (project rules).
- `apps/web/src/App.tsx`, `apps/web/src/WebWorkspace.tsx`, `apps/web/src/auth.ts`.
- `packages/app/src/features/backends/` (`webBackends.ts`, `backendsStore.ts`, `cloudWebAuth.ts`, `DesktopAuthGate.tsx`, `taskSource.ts`, `profiles`-related UI).
- `packages/app/src/daemon/` (`channelConfig.ts`, `transport.ts`, `sse.ts`, `terminalStream.ts`, `interactiveSocket.ts`, `hostedBrowserStream.ts`, `httpFileSystem.ts`).
- `apps/desktop/src/main/backends/` (`index.ts`, `signIn.ts`, `service.ts`, `client.ts`, `workspaceConnection.ts`, `secrets.ts`, `store.ts`), `apps/desktop/src/preload/index.ts`, `apps/desktop/src/main/remote/browserCloudProxy.ts`, `apps/desktop/src/main/protocol.ts`.
- `apps/daemon/src/backend/` (`server.ts`, `authHttp.ts`, `auth.ts`, `auth/schemas.ts`, `auth/publicRoutes.ts`, `auth/sessionRoutes.ts`, `http/guards.ts`, `social.ts`, `clientTrust.ts`, `profiles.ts`, `web.ts`, `workspace/socket.ts`).
- `apps/daemon/src/http/server.ts` and `guard.ts` (local daemon CORS, for contrast).
- `packages/protocol/src/` (`backend.ts`, `previewFrame.ts`, `terminals.ts`, `interactive.ts`).
- `packages/app/src/features/notifications/`, `.briefback/notifications/plan.md`.
- Capacitor docs via Context7: `CapacitorHttp` and `HttpOptions`, and the Browser or InAppBrowser `openInSystemBrowser`.

Findings only. No code changed, no commit made.
