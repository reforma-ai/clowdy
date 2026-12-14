# Reforma MCP OAuth implementation

## Summary

Reforma runs an in-process MCP client pool (`McpConnectionManager` using `@ai-sdk/mcp` + `@modelcontextprotocol/sdk`'s `StreamableHTTPClientTransport`) inside each project sandbox, backed by a centralized NestJS API (`apps/api`) with PostgreSQL, Redis, and a public HTTPS `backendDomain`. Because the API has a public domain, it acts as the OAuth client (with Client ID Metadata Document, Dynamic Client Registration, or admin pre-registered clients), encrypts and stores tokens in Postgres, and feeds short-lived Bearer tokens into the sandbox via `/runtime` and `/auth/token` refresh calls.

## End-to-end flow

### 1. Probe, connect, and "requires authorization" detection

Reforma surfaces `McpRuntimeStatus.unauthorized` (rendered in the UI as `"Log in required"`) from four places in `apps/sandbox`:

1. **Handshake failure (`401` / `403 insufficient_scope`)** — `McpConnectionManager.handshake` (`apps/sandbox/src/chat/mcp-client/mcp-connection-manager.ts`) connects with `createSdkMcpTransport`, which wraps `fetch` via `wrapFetchWithAccessToken` (`sdk-mcp-transport.ts`) to inject `Authorization: Bearer <token>` per request from `getMcpAccessToken(serverId)`. If `createMCPClient` or `client.tools()` fails and `readMcpErrorSignal(error)` walks `.cause` chains to find `401`, `UnauthorizedError`, or `403` with `insufficient_scope` (and the server does not already use custom non-Authorization header credentials via `expectsHeaderCredential`), `markUnauthorized(serverId, signal.scope)` sets `status = McpRuntimeStatus.unauthorized` and `oauthRequired = true`, retaining any challenged `scope`.
2. **Lazy-auth MCPs (RFC 9728 PRM on successful unauthenticated init)** — Some servers (noted in code as Google Drive) let `initialize` and `tools/list` succeed without a Bearer token. When `resolved.transport === 'http'`, `!expectsHeaderCredential(resolved)`, and `!(await getMcpAccessToken(serverId))`, `McpConnectionManager.handshake` calls `probeOauthProtectedResource(resolved.url)` (`apps/sandbox/src/chat/mcp-client/mcp-oauth-prm.ts`). It fetches `/.well-known/oauth-protected-resource<path>` then `/.well-known/oauth-protected-resource` (3s timeout, `redirect: 'manual'`). If `authorization_servers` has an entry, it calls `markUnauthorized(serverId, challenge.scope)` while keeping the live tool catalog entries (`catalogOffers`) visible on the UI card.
3. **Runtime tool call / resource read failure** — `wrapMcpTool` and `readResource` catch execution errors and run `readMcpErrorSignal`; on `401` or `403 insufficient_scope`, they call `markUnauthorized(serverId, signal.scope)` and emit `statusListener`.
4. **Deferred auth (Composio)** — Catalog integrations with `composio` have no MCP URL until a session exists; `integrations-sync.ts` (`mcpConnection`) marks them `McpRuntimeStatus.unauthorized` when `!hasOauthSession(...)`.

Note: On initial custom MCP creation/patch (`createCustom` / `prepareCustomPatch` in `apps/api/src/projects/integrations/project-integrations.service.ts`), `probeCustomMcp` (`custom-mcp-probe.ts`) only runs best-effort `initialize`, `tools/list`, `resources/list`, and `resources/templates/list` (ignoring non-2xx responses) to cache static tool schemas; it does not set an auth status itself.

### 2. UI status and sign-in trigger

- **Catalog sync**: `integrations-sync.ts` listens to `McpConnectionManager.onStatusChange`, rebuilds `PluginCatalogIntegration` rows (`connection: McpRuntimeStatus`, `signedIn?: boolean`, `scope?: string`, `tools?: McpToolCatalogEntry[]`), and calls `refreshPluginsCatalog()`.
- **Settings UI**: `integrationStatus.ts` (`integrationStatusTone`, `integrationNeedsLogin`, `integrationCanLogout`, `useIntegrationAuthActions`) shows `"Log in required"` (`warning` tag) and a `"Log in"` button whenever `installed && enabled && live?.mcp && live.connection === McpRuntimeStatus.unauthorized` (unless a required API key secret is missing). Note that Reforma does not gate OAuth login on manifest metadata — `assertEnabledOauth` allows sign-in for any enabled HTTP MCP and relies on discovery to decide whether the server speaks OAuth.
- **In-chat approval card (`McpAuth`)**:
  - When the model calls `CallDynamicTool` on an unauthorized MCP server (`apps/sandbox/src/chat/agent/tools/mcp-tools/helpers.ts`), it throws `'Unauthorized. Call McpAuth to authorize, then retry.'`.
  - The model calls the `McpAuth` dynamic tool (`apps/sandbox/src/chat/agent/tools/mcp-tools/McpAuth.ts`), whose `needsApproval` returns `true` when the server status is `unauthorized`.
  - The frontend renders `McpAuth.tsx` (`packages/components/src/chat/Tool/mcp-tools/McpAuth.tsx`) as an `IntegrationActionCard` (`Skip` / `Login`).
  - Clicking `Login` calls `ChatProvider.tsx` (`onIntegrationLogin`), which runs `loginIntegration(...)`, waits up to `LOGIN_WAIT_MS` for `row.connection !== McpRuntimeStatus.unauthorized` via catalog refresh, and then submits `{ id: approvalId, approved: true }` so `McpAuth.execute` returns the refreshed tool catalog.

### 3. OAuth discovery, client registration, and PKCE

Implemented in `apps/api/src/projects/integrations/mcp-oauth-client.ts` (`discoverMcpOAuth`), guarded by `isAllowedMcpUrl` + `publicFetch` (SSRF protection blocking private/loopback/local hosts):

1. **Protected Resource Metadata (RFC 9728)**: Sends `GET` to `mcpUrl` (`Accept: application/json, text/event-stream`), parses `WWW-Authenticate` for `resource_metadata` and `scope`, then probes `[www.resourceMetadata, <origin>/.well-known/oauth-protected-resource<path>, <origin>/.well-known/oauth-protected-resource]`. Validates that `authorization_servers` is present and `metadata.resource` (if declared) shares origin and path-prefix with `mcpUrl` (`coversResource`).
2. **Authorization Server Metadata (RFC 8414 / OIDC)**: Requires `https:` issuer. For `custom` integrations (`cst_*`), enforces **same-site check** (`siteOf(issuer) === siteOf(mcpUrl)` using `tldts` `getDomain`) so a hostile custom MCP cannot point to a trusted provider's issuer. Fetches `/.well-known/oauth-authorization-server` and `/.well-known/openid-configuration` (with path variants), verifies `metadata.issuer === issuer`, checks `isSafeEndpoint` (`https:` + public) for `authorization_endpoint`, `token_endpoint`, and `registration_endpoint`, and requires `code_challenge_methods_supported` to include `S256` (`supportsPkceS256`).
3. **Client registration resolution (`resolveRegistration`)** in priority order:
   - **Stored registration** (`oauthClients.get(issuer)` in `oauth-clients.service.ts`, keyed by `(canonicalIssuer, environment)` in Postgres `i_oauth_clients`): returns pre-registered or cached DCR credentials. For `custom` MCPs, `allowPreRegistered = false` so a user-supplied URL never borrows admin pre-registered credentials.
   - **CIMD (Client ID Metadata Document)**: If `as.client_id_metadata_document_supported === true` and `cimdUrlReachableByAuthorizationServer` (non-loopback `backendDomain`), uses `client_id = <backendDomain>/oauth/mcp-client.json` (`GET /oauth/mcp-client.json` serves `CimdDocument` with `redirect_uris: [<backendDomain>/integrations/oauth/callback]`, `token_endpoint_auth_method: 'none'`).
   - **DCR (RFC 7591)**: If `registration_endpoint` is present, `POST`s `{ client_name: 'Reforma', redirect_uris: [redirectUri], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', application_type: 'web' }` and caches `{ clientId, clientSecret? }` via `oauthClients.putDcr(issuer, created)` (first-writer-wins on duplicate key).
4. **Scopes and state**: Computes `unionScopes(previouslyGrantedIfSameIssuerAndResource, extraScope, discoveredScopes)`. Generates 32-byte `S256` PKCE (`createPkce`) and HMAC-SHA256-signed state (`OauthState` containing `projectId`, `integrationId`, `userId`, `browser` cookie hash, `nonce`, `ts`, `verifier`, `issuer`, `resource`, `clientId`, `tokenEndpoint`, `issRequired`, `scopes`, and optional `desktop` return target; 5-minute TTL). Builds `authorizeUrl` with `resource` (RFC 8707).

### 4. Browser launch and callback (Web vs Electron Desktop)

- **Web flow**:
  - `GET /projects/:projectId/integrations/:integrationId/auth` sets an `oauthBrowserCookie` (path `/integrations`), returns `{ url }`.
  - Frontend opens a centered popup (`window.open(..., 'integration-oauth', ...)`).
  - Provider redirects to `GET /integrations/oauth/callback`. API verifies HMAC state, expiry, `matchesOauthBrowser` cookie, and RFC 9207 `iss` (when `issRequired` or present), exchanges code for tokens (`exchangeCode` with `code_verifier`, `redirect_uri`, `resource`, optional `client_secret`), saves tokens to the encrypted vault, notifies the sandbox (`notifier.notify(..., { op: 'upsert', id })`), and redirects to `/oauth/integration-callback/` (`apps/front/pages/oauth/integration-callback/index.html`), which `postMessage`s `{ type: 'oauth:success' | 'oauth:error' }` to `window.opener` and closes.
- **Desktop flow** (system browser + loopback listener + hold/redeem):
  - Frontend calls `GET .../auth?desktop=1`. API returns a signed 120s one-time `ticket` URL (`<backendDomain>/integrations/oauth/launch?ticket=...`, `desktop-handoff.ts`).
  - Frontend calls `window.desktop.connectIntegration(launchUrl)` -> Electron IPC `desktop:connect-integration` -> `signIn.connect` (`apps/desktop/src/sign-in.ts`), which verifies origin/path, starts an ephemeral loopback HTTP server on `127.0.0.1:0` (`GET /callback`), appends `&port=<port>&state=<state>` to the launch URL, and calls `shell.openExternal`.
  - Browser hits `/integrations/oauth/launch`, API redeems the ticket once (`redis.setNx`), sets the browser cookie, runs `oauth.start(...)` with `desktop: { port, state }`, and redirects to the authorization server.
  - On `/integrations/oauth/callback`, because `payload.desktop` is set, the API does **not** immediately save tokens to the project (the browser session might belong to a different user). Instead, it encrypts `{ kind: 'mcp', state, code }` in Redis under an HKDF key derived from a random 256-bit `code` (`holdForDesktop`, 120s TTL) and redirects the browser to `http://127.0.0.1:<port>/callback?state=...&code=...`.
  - Electron's loopback listener serves a `"Back to Reforma"` page (with a `reforma://` link), closes, and returns `{ ok: true, code }` to the renderer.
  - Renderer calls `POST /integrations/oauth/desktop/finish` (`{ handoff: code }`) with the desktop user's JWT; API redeems from Redis (`takeFromDesktop`), verifies `flow.state.userId === userId`, exchanges the auth code for tokens, persists them, and notifies the sandbox.

### 5. Token storage, refresh, and passing tokens to agents

- **Storage**: Tokens are stored inside the per-(project, integration) encrypted vault row (`project_integration_secrets`, AES-256-GCM via `IntegrationsCipherService` with key-id thumbprint and rotating key list `INTEGRATIONS_VAULT_KEYS`) under `vault.fields`: `oauthAccessToken`, `oauthRefreshToken`, `oauthExpiresAt`, `oauthClientId`, `oauthTokenEndpoint`, `oauthResource`, `oauthIssuer`, `oauthScopes`. `oauthClientSecret` lives separately in `i_oauth_clients`.
- **Startup/sync injection**: When `IntegrationsSandboxNotifier` notifies the sandbox (`POST` upsert), `reconcileIntegrations()` fetches `GET /projects/:projectId/integrations/runtime` (`ProjectIntegrationsService.runtime()`), which injects `Authorization: Bearer <accessToken>`, `expiresAt`, and `integrationId` into `runtime.auth[serverId]`. Note that `applyIntegrationAuth` explicitly strips `Authorization` from static disk config headers so `Authorization` stays in memory (`runtimeAuth` in `mcp-runtime-auth.ts`) and is fetched per-request by `wrapFetchWithAccessToken` -> `getMcpAccessToken(serverId)`.
- **Lazy refresh**: `getMcpAccessToken(serverId)` checks `expiresAt - 60_000 > Date.now()`. When expiring, it deduplicates inflight refreshes per `serverId` and calls `GET /projects/:projectId/integrations/:integrationId/auth/token` (sandbox JWT). The API acquires a PostgreSQL advisory lock (`withProjectLock`), re-reads the vault, and if expired and `refreshToken` exists, calls `refreshTokens(...)` and updates the vault. If no refresh token exists, it clears the OAuth fields and returns 404; if refresh fails due to a transient error, it keeps the vault row but returns 404 (`clearAccessToken` in sandbox drops the cached token so the UI returns to `"Log in required"`).
- **Agent usage**: Agents do not receive raw OAuth tokens in prompts or config files. Tool calls flow through AI SDK `Tool` wrappers (`mcp-connection-manager.ts`) inside the sandbox process, which call the MCP server over `StreamableHTTPClientTransport` with `wrapFetchWithAccessToken`.

### 6. Disconnect and re-auth

- `DELETE /projects/:projectId/integrations/:integrationId/auth` (`logout`) clears OAuth fields (and deletes Composio account/session if applicable) from the vault and notifies the sandbox, which triggers `McpConnectionManager.reload(..., { retryUnauthorized: true })`. Because `lostOauthSession` detects that `oauthRequired` was true and `getMcpAccessToken` is now empty, it restarts the handshake, transitions back to `unauthorized` (`McpRuntimeStatus.unauthorized`), and updates the UI.
- Changing a custom MCP's URL origin in `prepareCustomPatch` (`mcpOrigin(body.config) !== mcpOrigin(existing.config)`) wipes the entire vault (`{}`) so secret headers and OAuth tokens are never leaked to a different host.

## Relevant files and modules

- `apps/api/src/projects/integrations/mcp-oauth-client.ts` — RFC 9728 PRM, RFC 8414/OIDC AS discovery, PKCE, CIMD, DCR, `authorizeUrl`, `exchangeCode`, `refreshTokens`
- `apps/api/src/projects/integrations/integrations-oauth.service.ts` — OAuth state HMAC signing, start/launch/callback/finishDesktop/logout/issueAccessToken
- `apps/api/src/projects/integrations/integrations-oauth.controller.ts` — HTTP routes including `/oauth/mcp-client.json`, `/integrations/oauth/launch`, `/integrations/oauth/callback`, `/integrations/oauth/desktop/finish`
- `apps/api/src/projects/integrations/oauth-clients.service.ts` — Postgres storage for pre-registered and DCR `clientId`/`clientSecret`
- `apps/api/src/projects/integrations/project-integrations.service.ts` — Encrypted vault read/write, `ensureFreshOauthTokens` with advisory lock, `runtime()` auth stamping
- `apps/api/src/projects/integrations/crypto/integrations-cipher.service.ts` — AES-256-GCM vault cipher
- `apps/api/src/projects/integrations/mcp-url-allowlist.ts` — Outbound SSRF URL validation
- `apps/api/src/users/auth/desktop-login/desktop-handoff.ts` — Launch ticket signing/redemption and Redis AES-GCM desktop hold
- `apps/desktop/src/ipc.ts`, `apps/desktop/src/sign-in.ts` — Electron `desktop:connect-integration` IPC and `127.0.0.1:0` loopback listener
- `apps/sandbox/src/chat/mcp-client/mcp-connection-manager.ts` — In-process `@ai-sdk/mcp` pool, `401`/`403` and PRM detection, `McpRuntimeStatus.unauthorized`
- `apps/sandbox/src/chat/mcp-client/mcp-oauth-prm.ts` — Sandbox-side RFC 9728 PRM probe after unauthenticated init
- `apps/sandbox/src/chat/mcp-client/sdk-mcp-transport.ts` — `StreamableHTTPClientTransport` wrapper with per-request `wrapFetchWithAccessToken`
- `apps/sandbox/src/core/integrations/mcp-runtime-auth.ts` — In-memory `runtimeAuth`, `getMcpAccessToken`, 60s skew refresh against API
- `apps/sandbox/src/core/integrations/integrations-sync.ts` — Reconciles plugins, publishes live MCP catalog status
- `apps/sandbox/src/chat/agent/tools/mcp-tools/McpAuth.ts`, `packages/components/src/chat/Tool/mcp-tools/McpAuth.tsx` — In-chat `McpAuth` approval card
- `apps/front/src/admin/modals/projectSettings/integrations/shared/{integrationOauth,integrationStatus}.ts`, `apps/front/src/editor/chat/ChatProvider.tsx` — UI login/logout, status chips, and post-login retry
