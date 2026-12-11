# Desktop restricted routed preview evidence

Implemented 2026-12-11 in the shared checkout; HEAD at final typecheck was `96d562d983866118bac508fc0e9e51d69df4c652`. Concurrent worker/protocol and renderer changes were present and left alone. No commit or PR was created by this thread.

## Contract and renderer seam

The optional `window.desktop.routedWorkspace.openPreview(requestId, name)` returns `{url}` for the current authorized selection. The renderer uses the existing `desktop.browser.command({type: 'new', url})` to open it in the browser panel. `requestId` is the same selection attempt ID used for `routedWorkspace.open`; a stale ID is refused. The selected workspace must negotiate `chat-preview-http`.

Main stores the ready binding and opens one dedicated PreviewConnection per selected workspace. Before opening it, main fetches the authorized chat server list, finds the configured name, validates its HTTP loopback URL, and pins SHA-256 of `new URL(entry.url).href` for the entire preview lifetime. The worker compares this digest against its independently resolved URL on every request. The returned protected URL preserves the configured pathname and query; it never uses the upstream host. Selection and preview-attempt guards reject a lookup superseded before completion. It sends only `POST /v1/spaces/:space/chats/:chat/preview` through that workspace's existing loopback adapter, with `{expectedPlace: {projectId, chatId, folderId, workspaceId}, expectedEndpoint, name, path}`. The worker independently resolves that exact chat/place and configured name on every request, including external listeners at the configured loopback port. The renderer cannot supply a destination, port, local IDs or backend credential.

The returned origin is `http://clowdy-preview-<256-bit random capability>.localhost:<port>`, listening on 127.0.0.1. Chromium resolves .localhost locally; programmatic tests connect directly to 127.0.0.1 with the exact Host header. Only that random Host and GET origin-form paths are admitted. Browser request policy recognizes these preview tabs and restricts navigation and network requests to their active dedicated origin. Stopped origins are marked inactive so an expired saved tab cannot reach a reused local port. Preview popups are refused. Responses add a self-only CSP, disable workers/frames/forms, strip cookies and redirects, and retain only content-type from upstream. No client headers or cookies are forwarded. No generic destination proxy is introduced.

Workspace switch, close, renderer navigation/destruction, offline and account revocation abort the adapter and all its previews. A second preview selection closes the prior preview. A missing capability or stale selection returns an explicit unavailable error. There is no local URL fallback.

## Checks

- `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends/previewConnection.test.ts src/main/backends/workspaceService.test.ts src/main/browser/browser.test.ts`: exit 0, 59 tests passed across three files, 8.70 seconds (final endpoint-pinning run)
- Desktop `bun run typecheck`: exit 0 after final changes, including scripts
- Desktop `bun run lint`: exit 0, four existing informational regex escape findings in unrelated browser observation fixture; final browser edit separately formatted with Biome
- `git diff --check`: exit 0 before final evidence write

New PreviewConnection tests exercise real HTTP listeners, exact Host and method refusal, cross-origin/WS policy, redirect rejection, cookie/header filtering, inactive-origin blocking and listener teardown. The closest prior fixture suite was WorkspaceService; its added preview scenario uses real backend/workspace HTTP adapters, verifies exact canonical expectedPlace/name/path, and proves old origin closure after selection replacement and sign-out. Browser policy is checked programmatically; actual Electron network/Chromium behavior was not exercised. Self-review checked popup bypass, saved origins, generation guards and secret boundaries.

## Limits

This is a bounded HTTP GET preview: the worker supports exact configured HTTP loopback upstreams only. HTTPS upstreams, redirects, authentication cookies, POST/forms, uploads, WebSocket upgrades and HMR are unsupported. CSP also blocks external assets/CDNs, nested frames and service workers. Absolute configured loopback asset URLs will not be rewritten and are blocked, so an app must use relative/same-origin URLs. Each response is buffered up to 16 MiB, with a 30-second desktop request bound; no streaming HTML or SSE claim. Unsupported or unavailable upstream requests display a failure rather than navigating elsewhere.

The dedicated browser-facing origin uses local HTTP even when the backend transport is TLS. This does not establish HTTPS/secure-context feature parity or live dev-server acceptance. No Electron startup, live host, restart, full suite, commit or PR was performed. Concurrent renderer integration can expose the seam above, but was not authored or verified as a UI flow by this thread.

## File hashes (SHA-256)

- `apps/desktop/src/main/backends/previewConnection.ts`: `3677b3cdf113beeb2b71a8b0d24998df0f162bb31c4c796672787a42fb5d75bf`
- `apps/desktop/src/main/backends/previewConnection.test.ts`: `1778ccbe98848df1e1c5887545b2bfadc67ee5cf12543a63c57092bb9c152dba`
- `apps/desktop/src/main/backends/routedWorkspace.ts`: `fe9a6f94d72dbafb9065a8e21d083f6381c24dddb148248a0f04a20f34fbb155`
- `apps/desktop/src/main/backends/workspaceService.test.ts`: `65696baaf7aefa325fd17b08a3e1ce1ed99e275f1b50ebeb17c1188ff614b650`
- `apps/desktop/src/main/browser/previewOrigin.ts`: `d7350a714367afcc02c68fd45a8145eccd9902bfeeec3bf129121c10872de33c`
- `apps/desktop/src/main/browser/browser.ts`: `4d8231e6bc8f2ae175336a7ff14f8bfb481499a16f77365fc405fe32acc68176`
- `apps/desktop/src/shared/routedWorkspace.ts`: `bf6b145536cd2843d735e25ef55543c225c33924e075c3d3002595221176f8ab`
- `apps/desktop/src/preload/index.ts`: `11159bc23fbbc01adee58416861273ea1da49da6185fb8b98995e12308ba2020`

## Endpoint pinning follow-up

The final focused run above includes exact configured URL digest, configured `/app/start?mode=dev` startup URL, and selection cancellation during a paused server lookup. Desktop typecheck and scoped Biome checks passed after the change (exit 0); diff whitespace check passed. The earlier desktop-wide lint passed before this follow-up; only the changed main and test files received the final scoped lint check. No Electron or live host was used. The renderer seam is unchanged.

## Native tab retirement follow-up

Preview-origin retirement now notifies BrowserViews in every window. Matching tabs close with `waitForBeforeUnload: false`, triggering the existing destroyed handler that removes the native container, cancels favicon work, clears annotations and repairs selection. Transport retirement cannot be vetoed by page before-unload handlers; it does not add reopen history. BrowserViews unregisters the observer on disposal. Preview tabs are excluded from saved snapshots and skipped when restoring older sessions, preserving non-preview selection indexes. A delayed attempt to create a tab for an already retired origin is refused before native tab allocation.

One targeted fixture command: `clowdy with-lock tests -- bun run --cwd apps/desktop test src/main/backends/previewConnection.test.ts`, exit 0, 3 tests passed. The retirement fixture verifies exact-origin removal, sibling preservation, repeated stop and listener unsubscribe; it simulates the tab registry rather than starting Electron. Desktop typecheck passed before the final small inactive-origin creation guard; final scoped Biome and diff checks passed after it. No wide test run, Electron startup, commit or PR. Native WebContents destruction itself remains unverified in a live app.
