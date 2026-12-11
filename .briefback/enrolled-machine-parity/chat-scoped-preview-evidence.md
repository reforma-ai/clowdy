# Configured loopback preview backend

Implemented under the user's local-parity decision: a full-trust readable chat may preview its configured loopback endpoint even when another process owns the port. OS listener ownership is not required. No renderer/main edits were made here.

## Contract coordinated on board

Negotiated `chat-preview-http`: POST `/v1/workspace-sessions/:session/spaces/:space/chats/:backendChat/preview`, strict JSON `{expectedPlace,expectedEndpoint,name,path}`. `path` is bounded origin-form beginning with `/`; authority form, backslashes, fragments, whitespace/control characters and extra fields are refused. The client supplies no upstream method, URL, host, port, headers or command.

Desktop agent confirmed consumption of this exact contract on the board, using a dedicated origin, self-only CSP and no client credential forwarding. That desktop enforcement is separate work and was not verified here.

Existing session owner/grant, readable backend chat, canonical machine and worker peer checks apply before dispatch and response. Worker uses the shared canonical context and stale expectedPlace check, reads native worktree launch configuration (with existing checkout fallback), and selects only the configured entry name. It permits only HTTP URLs whose host is exactly localhost, 127.0.0.1 or [::1], with no userinfo. Fetching uses node:http and a literal loopback IP; localhost uses IPv4, with no DNS or environment proxy and no automatic retry. IPv6-only services should configure [::1] explicitly.

The upstream method is GET. No redirects are followed: 3xx is an explicit unavailable response. Cookies, authorization and caller headers are never forwarded. Response bytes are binary-safe, bounded at 16 MiB and buffered before checking current context and configured URL again. Only content type and no-store cache policy are returned. Existing credited session/worker framing carries bytes and aborts in-flight requests on revocation/peer loss; there is no durable request/outbox replay.

HTTPS, HMR/WebSocket upgrades, non-GET methods, cookie-based sessions and compressed upstream responses are explicitly unsupported in this slice. Accept-Encoding is identity; a server that ignores it is refused. Preview does not start or stop a service. Configured local links and externally owned loopback listeners are accepted, matching the user's decision. This does not sandbox the configured application's behavior.

## Endpoint lifetime pin

`expectedEndpoint` is required lowercase 64-character SHA-256 hex of `new URL(authorizedServer.url).href`, encoded as UTF-8 with no salt. Main derives and retains it from the authorized server list for the connection lifetime. Worker independently hashes its native-configured canonical URL before dialing and after buffering the response. It selects no destination. Editing the endpoint makes old connections fail with conflict; a new authorized fingerprint is needed. The focused test proves no request reaches a replacement endpoint under the old hash, a fresh hash works, and a config edit while a response is held refuses that response. Missing/malformed hashes fail schema validation. The exact contract was posted on the board for main.

## Focused evidence

`bun test ./test/backend-chats.test.ts --timeout 20000 -t 'configured routed preview'` from apps/daemon: 1 passed, 22 assertions, exit 0.

A real disposable backend/enrolled worker and routed worktree reads a native launch entry pointing at a separate Bun HTTP server. Binary bytes including NUL survive; Set-Cookie is omitted; a redirect to another loopback origin never reaches that server; caller host/path injection and stale workspace fail; HTTPS and nonloopback config fail; a changed configured endpoint reaches only its new loopback address; scoped session creation fails; granted access works; grant revocation cancels an in-flight slow response and refuses later requests. Private/wrong-machine checks reuse centralized session/chat authorization but were not separately repeated in this focused scenario. Legacy-peer exclusion is structural through the unchanged base negotiation set.

Protocol typecheck and six-file scoped Biome passed. Daemon typecheck exits 1 with known outside-path errors in browser-electron tests and imported desktop transport/filesystem types; no changed-path diagnostics. Grouped source critical review passed with no concrete authorization, destination or revocation defect. No broader tests, Electron, live host, restart, commit or PR.

Tested base `96d562d983866118bac508fc0e9e51d69df4c652` plus current uncommitted SHA-256 (endpoint amendment):

```text
723a25e0765660884c3433e401d8dbc420b12cc09a319ed8b99f22fc1605f747  packages/protocol/src/backendWorkspace.ts
590a0c2c708e9b0a89943a3a25f0fdf11886c9ddd9122ac8af1e4d709a03cc88  apps/daemon/src/backend/worker/preview.ts
db5efdcee6aed5f778af19c52e51aed81164f5461fd8d009965aabf1e9753fee  apps/daemon/test/backend-chats.test.ts
```
