# HTTP Routing and Zod Validation

## Summary

`server.ts` (2,394 lines) owns HTTP/WebSocket serving, security guards, rate limiting, `WorkerHub`, `/v1/*` route dispatch, and lifecycle (`startBackend`). `authHttp.ts` (689 lines) already separates browser `/auth/*` routes into `BackendAuthHttp`. Request body validation is currently split across ad-hoc checks in `server.ts` and service methods (`tasks.ts`, `machines.ts`, `memory.ts`, `settings.ts`, `invitations.ts`), whereas the main daemon (`apps/daemon/src/http/body.ts`) already uses `zod` (`^4.6.7`).

## How `server.ts` Works

### Guards & Request Pipeline (`listen()` → `fetch(request, server)`)

Requests flow through these ordered checks before reaching route handlers:

1. **Pre-read body size guard:** Checks `content-length` against `MAX_JSON_BODY` (256 KB), `MAX_IMPORT_JSON_BODY` (32 MB for `isSpaceImportRoute`), `MAX_ATTACHMENT_BYTES` (uploads), or `MAX_SPACE_ICON_BYTES` (512 KB), skipping `/v1/machines/:id/daemon/v1/*` and `.../ensure`.
2. **Rate limiting:** `browserAuth.limiter` (`BackendAuthRateLimiter` from `authHttp.ts`) throttles `credentialRoute` POSTs and `/auth/social/*/callback` by peer IP (`AUTH_RATE_PEER_LIMIT = 300` / 60s), and `/auth/social/start` by `SOCIAL_START_PEER_LIMIT`.
3. **Static web pages (`web.respond`):** Served before `/auth/*` and `/v1/*` guards for `GET`/`HEAD` on allowed hosts (non-WS).
4. **Browser auth (`/auth/*`):** Delegated to `browserAuth.respond(request, trustedProxy)` when `web` is enabled; calls `tunnel.sweep()` on non-GET.
5. **Host & Origin guards:** `hostAllowed(host)` checks loopback or `allowedHosts`. If `Origin` is present, requires browser mode enabled, `/v1/*` path, matching `host`, matching `expectedOrigin` / `configuredOrigin`, and `sec-fetch-site !== 'cross-site'`.
6. **Protocol header / WS subprotocol:** Requires `x-clowdy-backend-protocol: 1` (`BACKEND_PROTOCOL_VERSION`), or `browserWsProtocolOk` for browser WS upgrades (`/v1/interactive`, daemon tunnel `interactive`, `terminals/:id/stream`, `fs/watch-socket`), else returns `426 { error: 'protocol_mismatch' }`.
7. **Unauthenticated route:** `POST /v1/pair` (forbids `Origin`, rate-limits by `pair:${digest(code)}`).
8. **Bearer authentication:** Extracts token from `Authorization: Bearer ...` or `sec-websocket-protocol` (`tokenFromTerminalProtocols`), authenticates via `store.authenticate(tx, token)` (`401` on failure), and blocks `Origin` on non-client principals.
9. **Admin peer guard:** `actor.kind === 'admin'` requires `isLocalPeer` and no `forwarded`/`x-forwarded-*`/`x-real-ip` headers.
10. **Special/WS routes before `routes` table:**
    - `POST /v1/worker/github/delete-origin`
    - `GET /v1/workspace-worker/connect` (WS upgrade → `BackendDaemonTunnel`)
    - `POST /v1/machines/:id/spaces/:space/ensure` (serialized via `withEnsureLock`, `server.timeout(request, 160)`, Team GitHub clones via `EphemeralGitChannel`, then `tunnel.ensureSpace`)
    - `/v1/machines/:id/daemon/v1/*` (HTTP + WS `TunnelSocketBridge` → `BackendDaemonTunnel`)
    - `/v1/interactive` (WS `InteractiveSession` wrapping `dispatch`)
    - `POST /v1/client-trust/recovery`, `POST /v1/session/revoke`, `POST /v1/users/:id/setup`
    - `GET /v1/worker/connect` (WS upgrade → `WorkerHub`)
11. **`dispatch(request, token, machines)`:**
    - Handles binary/special routes: `POST .../github/execute`, `DELETE .../tasks/:task` (`withTaskFileEffects`), `POST .../tasks/:task/attachments` (`withTaskFileEffects`), `PUT`/`GET .../spaces/:space/icon`, `GET .../tasks/:task/attachments/:attachment`.
    - Matches `[method, pattern, route, scope?]` in `routes` (~70+ entries).
    - Auto-selects `store.db.read` for `GET` (unless `scope === 'write'`) and `store.db.write` for mutations.
    - Retries `NeedsSpaceInitError` on read transactions by running `tasks.initializeSpaceFor` in a write transaction.
    - Unwraps `AfterBackendCommit` outside the DB transaction.
    - `jsonResponse` gzips JSON bodies >= `GZIP_MIN_BYTES` (1024 B) when `Accept-Encoding` allows gzip.

### Error Mapping

`BackendError(code, detail?, messageDescriptor?)` maps via `STATUS`:
`unauthorized: 401`, `forbidden: 403`, `invalid: 400`, `not_found: 404`, `conflict: 409`, `rate_limited: 429` (adds `retry-after: 60`), `too_large: 413`.
Response JSON: `{ error: error.code, ...(error.detail && { message: error.detail }), ...(error.messageDescriptor && { messageDescriptor: error.messageDescriptor }) }`.

### Lifecycle (`startBackend`)

`startBackend(store, options)` instantiates `BackendAuth`, `BackendPublicAccounts`, `BackendAuthHttp`, `BackendGitHub`, `BackendInvitations`, `BackendProfiles`, `BackendMachines` (plus `hostedMachines` for `network`), `BackendClientTrust`, `BackendTasks`, `BackendTaskRetention`, `BackendSettingsService`, `BackendMemory`, `BackendDaemonTunnel`, and `WorkerHub`. It starts primary + optional `network` `Bun.serve` listeners, starts `retention.start(...)`, and wires `stop()` to close `tunnel`, `interactiveSockets`, HTTP servers, and `retention`.

## How `authHttp.ts` Separates Browser Auth

`BackendAuthHttp` (`authHttp.ts`, 689 lines) already isolates `/auth/*` from `server.ts`:
- Owns cookie parsing (`cookiesNamed`), `__Host-` / `SameSite=Strict` session cookies, `x-clowdy-proof`, `x-clowdy-csrf`, and `BackendAuthRateLimiter`.
- Uses its own streaming reader (4 KB cap, or 100 KB for `/auth/ai-members` and `/auth/profile`) and local `only(...keys)` / `string(key)` helpers.
- `server.ts` delegates `/auth/*` to `browserAuth.respond(request, trustedProxy)` and shares `browserAuth.limiter` across `/v1/*` credential routes.

## Zod Validation Migration Constraints

`apps/daemon/package.json` pins `"zod": "^4.6.7"`. `apps/daemon/src/http/body.ts` already provides `readJson(request, schema)` for the main daemon, but `backend/server.ts` has distinct contract requirements that a backend `zod` helper must preserve:

1. **Streaming byte limits before parsing:** `readBytes` / `readText` enforces `MAX_JSON_BODY` (256 KB) or `MAX_IMPORT_JSON_BODY` (32 MB) while streaming, throwing `BackendError('too_large')` (413) — not `BodyTooLarge` or 400.
2. **Empty body handling:** `server.ts` `readBody` returns `{}` when `text` is empty (some `POST` routes like `POST .../tasks/:task/archive` or `POST .../tasks/:task/claims` may receive an empty body).
3. **Exact `BackendError` contract:** Validation failures must throw `BackendError('invalid', detail?, messageDescriptor?)` (400) rather than `CommandError`. Existing tests may assert specific `error: 'invalid'` or `message` strings (e.g., `'An Organization needs its first administrator'`).
4. **Strict unknown-key rejection:** Many routes in `server.ts` (e.g. `POST /v1/organizations`, `POST /v1/spaces`, `PATCH /v1/spaces/:id`, `POST /v1/profile`, `POST /v1/spaces/transfer`, `POST /v1/machines/:id/spaces/:space/ensure`) explicitly reject unknown keys (`Object.keys(body).some(...) -> BackendError('invalid')`). Using `z.strictObject(...)` (or `.strict()`) preserves this behavior.
5. **Where validation lives:** Today some validation is in `server.ts` (`POST /v1/spaces`, `POST /v1/worker/github/delete-origin`, `ensure`), while most field validation is inside `tasks.ts`, `machines.ts`, `memory.ts`, and `settings.ts`. Moving request-shape parsing to `zod` schemas at the HTTP route boundary (or sharing schemas with `packages/protocol` where they already exist, like `aiMemberSchema`, `taskPriority`, `taskEstimate`) keeps domain services strongly typed.

## Relevant Files and Modules

- `apps/daemon/src/backend/server.ts` — HTTP/WS server, `WorkerHub`, `routes` table, `dispatch`, `startBackend`.
- `apps/daemon/src/backend/authHttp.ts` — `BackendAuthHttp`, `BackendAuthRateLimiter`.
- `apps/daemon/src/http/body.ts` — Existing `zod` `readJson` pattern in the main daemon.
- `packages/protocol/src/backend.ts` — Shared backend route/message types.
