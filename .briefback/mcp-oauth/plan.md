# MCP OAuth & Unified MCP Setup

> Keep this plan current during implementation.
> Check off tasks as their outcomes are completed.
> Check a stage only after done-when, verification, review, and commit
> (or staging per project rules).
> Record scope changes before leaving the stage.
> Record landed commits and their checks under the stage they implement.

**Goal:** Add OAuth 2.1 authentication (DCR + PKCE + loopback callback + encrypted token refresh proxy) for remote HTTP MCP servers in Settings > MCPs, drop legacy `sse`, and simplify the Add/Edit MCP dialog to a single Command-or-URL field.
**Approach:** `packages/protocol` drops `sse` and defines OAuth status plus `/v1/mcp/probe` and `/v1/mcp/oauth/*` owner-only routes (also tunneled through `BackendDaemonTunnel`). `apps/daemon` stores OAuth registrations/tokens in a `SecretBox` file, probes HTTP servers without manual `Authorization` headers, runs discovery/DCR/PKCE/refresh via `@modelcontextprotocol/sdk`, and exposes a loopback HTTP reverse-proxy for ACP runs; `apps/desktop` handles the `127.0.0.1:0` browser callback in main, replaces the transport selector with one `Command or URL` field, and renders `Sign in` / `Sign out` and auth status in `Settings > MCPs`.

**Decisions**

- Drop `sse` MCP transport completely across protocol, daemon, ACP v1, and desktop UI — MCP standardized on Streamable HTTP and ACP v2 already removed `sse`; revisit only if an essential legacy SSE-only integration appears.
- Use a per-daemon local HTTP reverse-proxy (`127.0.0.1:0`) for OAuth-enabled HTTP servers — ACP agents only take static `headers` at `session/new` and cannot refresh expiring tokens mid-session; revisit if ACP adds dynamic auth callbacks.
- Use simple OAuth 2.1 client identity first: Dynamic Client Registration (DCR) with `http://127.0.0.1:<port>/callback` loopback redirect, deferring CIMD and manual `client_id` / `client_secret` inputs — covers Context7 (`clerk.context7.com`) and standard OAuth MCP servers without requiring a public `backendDomain`; revisit when onboarding a server with DCR disabled.
- Support both local and enrolled remote daemons via Desktop loopback + daemon exchange (`Variant A`): Desktop main listens on `127.0.0.1:0` and opens the system browser, while the target daemon executes discovery, DCR, PKCE verification, token exchange, and `SecretBox` persistence over `BackendDaemonTunnel` — keeps secrets on the target daemon and works when the MCP server is only reachable from the remote machine's network.
- Auto-probe `http(s)` MCP URLs that do not specify a manual `Authorization` header (at save/catalog check) to detect `401` + OAuth metadata and show `Requires authorization` / `Sign in` in Settings > MCPs, while keeping a single `Command or URL` input in `McpServerDialog` (`http://`/`https://` shows headers/auth; commands show `env`).

**Reuse:** `SecretBox` (`apps/daemon/src/engine/acp/secretBox.ts`), `@modelcontextprotocol/sdk` `client/auth.js` (`apps/daemon/package.json`), `DesktopSignIn` loopback listener pattern (`apps/desktop/src/main/backends/signIn.ts`), `parseCommandLine` / `formatCommandLine` (`apps/desktop/src/renderer/features/settings/providers/commandLine.ts`), `SettingsDaemonScope` & `BackendDaemonTunnel` (`packages/protocol/src/backendWorkspace.ts`).

## Out of scope

- In-chat `McpAuth` banner, tool-call interception, or elicitation UI (deferred to a follow-up after Settings > MCPs + proxy are verified).
- Static CIMD hosting or manual `client_id` / `client_secret` form fields.
- OAuth management for provider-native MCP config files (`~/.claude.json`, `~/.codex/config.toml`, etc.).
- Legacy `sse` MCP transport compatibility.

## Stage 1 — Protocol contracts, SSE removal, and remote tunnel allowlist

**Depends on:** None.

**This stage:** Removes `sse` from the shared MCP transport contract and adds typed OAuth auth-status metadata and owner-only HTTP route definitions so both daemon and desktop build against one shared contract, including enrolled remote daemons over `BackendDaemonTunnel`.

- [x] Complete
  - [x] Remove `'sse'` from `MCP_TRANSPORTS` and update protocol schemas/tests
  - [x] Add `McpServerAuthState` (or equivalent status union) on `McpServerEntry` and `McpOAuthStartResult` / request schemas in `packages/protocol`
  - [x] Register `/v1/mcp/probe`, `/v1/mcp/oauth/start`, `/v1/mcp/oauth/finish`, and `/v1/mcp/oauth/sign-out` in `ROUTES` and `backendWorkspace.ts` (`ownerOnly: true`)

**Read**

- `.briefback/mcp-oauth/research/clowdy-mcp-architecture.md` — current protocol types, remote allowlist rules, and constraints
- `packages/protocol/src/commands.ts` — `mcpServerInputSchema` and `mcp.*` command schemas
- `packages/protocol/src/backendWorkspace.ts` — `SHAPES` route allowlist pattern and `ownerOnly` tests

**Files**

- `packages/protocol/src/mcp.ts` — `MCP_TRANSPORTS`, `McpServerEntry`, OAuth status & start/finish/probe types
- `packages/protocol/src/commands.ts` — `mcpServerInputSchema` error messages (HTTP URLs only)
- `packages/protocol/src/commands.test.ts` — replace `'sse'` test case with `'http'`
- `packages/protocol/src/api.ts` — `ROUTES` entries for `/v1/mcp/probe` and `/v1/mcp/oauth/*`
- `packages/protocol/src/backendWorkspace.ts` — `SHAPES` entries (`ownerOnly: true`) for new MCP OAuth/probe HTTP routes
- `packages/protocol/src/backendWorkspace.test.ts` — classify/ownerOnly coverage for the new routes

**Done when:** `@clowdy/protocol` exports `stdio`/`http` only plus all MCP OAuth/probe route shapes, and its typecheck and tests pass.
**Verify:** `bun run --cwd packages/protocol typecheck && bun run --cwd packages/protocol test`
**Commits:** `8af988f3f` feat(protocol): drop sse and add mcp oauth routes (`checked: typecheck, 14 test files / 422 tests, biome check`).

## Stage 2 — Daemon OAuth store, probing, flow endpoints, and HTTP reverse-proxy

**Depends on:** Stage 1.

**This stage:** Implements the daemon-side OAuth 2.1 lifecycle using `@modelcontextprotocol/sdk`, keeps all OAuth client registrations and tokens encrypted in `SecretBox` (`<configDir>/mcp-auth.json`), rejects legacy `sse` entries, probes HTTP servers without manual `Authorization` headers, and routes OAuth-backed MCP traffic for ACP sessions through a per-daemon loopback reverse-proxy that refreshes tokens per request.

- [x] Complete
  - [x] Promote `@modelcontextprotocol/sdk` to `dependencies` in `apps/daemon/package.json` and update `THIRD-PARTY-LICENSES.md` via `./clowdy licenses`
  - [x] Reject legacy `'sse'` in `McpSettings` (`parseEntry` warning) and remove `sse` handling in `apps/daemon/src/engine/acp/v1.ts`
  - [x] Implement encrypted `McpAuthStore` (`SecretBox` in `<configDir>/mcp-auth.json` + `.key`) keyed by `(serverId, normalizedUrl)` with token/registration invalidation when URL changes or server is removed
  - [x] Implement `McpOAuthManager` (RFC 9728/8414 discovery, DCR, S256 PKCE state store, code exchange, single-flight `refresh_token`, and HTTP `401` + PRM auth probing)
  - [x] Implement per-daemon loopback HTTP reverse-proxy (`127.0.0.1:0`) injecting/refreshing `Authorization: Bearer` headers and wire it into `McpService.serversForProject` / `runs/driver.ts` (`acpMcpServers` in `v1.ts` & `v2.ts`) for OAuth servers
  - [x] Add `/v1/mcp/probe`, `/v1/mcp/oauth/start`, `/v1/mcp/oauth/finish`, `/v1/mcp/oauth/sign-out` routes in `apps/daemon/src/http/routes.ts` and clean shutdown in `apps/daemon/src/daemon.ts` (`McpService.stop()` already called on shutdown)

**Read**

- `.briefback/mcp-oauth/research/reforma-mcp-oauth.md` — RFC 9728/8414 discovery, `401`/`403` detection, refresh locking details
- `apps/daemon/src/engine/acp/secretBox.ts` — `SecretBox` AES-256-GCM encryption usage
- `apps/daemon/src/mcp/settings.ts` — `McpSettings`, `parseEntry`, `serverId`
- `apps/daemon/src/mcp/service.ts` — `McpService`, `catalog`, `serversForProject`, `announce`
- `apps/daemon/src/runs/driver.ts` — `serversForProject` call site
- `apps/daemon/src/engine/acp/v1.ts` & `v2.ts` — `acpMcpServers`

**Files**

- `apps/daemon/package.json` — move `@modelcontextprotocol/sdk` to `dependencies`
- `THIRD-PARTY-LICENSES.md` — regenerate if production deps change (`./clowdy licenses`)
- `apps/daemon/src/mcp/authStore.ts` — create: encrypted OAuth token & DCR registration vault (`SecretBox`), separate from plaintext `.mcp.json`
- `apps/daemon/src/mcp/oauth.ts` — create: `@modelcontextprotocol/sdk` `OAuthClientProvider`, discovery/DCR/PKCE start & finish, single-flight refresh, and HTTP auth probing
- `apps/daemon/src/mcp/proxy.ts` — create: loopback HTTP reverse-proxy for OAuth-backed MCP servers (cannot join `service.ts` without bloating catalog management)
- `apps/daemon/src/mcp/settings.ts` — warn/ignore legacy `'sse'` in `parseEntry`
- `apps/daemon/src/mcp/service.ts` — integrate `McpAuthStore`, `McpOAuthManager`, `McpProxy`, catalog `auth` status, auto-probe on HTTP upsert without `Authorization`, and `serversForProject` proxy rewriting
- `apps/daemon/src/engine/acp/v1.ts` — remove `sse` branch in `acpMcpServers`
- `apps/daemon/src/http/routes.ts` — register `/v1/mcp/probe` and `/v1/mcp/oauth/*` endpoints under owner-only auth
- `apps/daemon/src/daemon.ts` — instantiate/close `McpProxy` cleanly with daemon lifecycle
- `apps/daemon/test/mcp-service.test.ts` & `apps/daemon/test/mcp-oauth.test.ts` (create) — unit/integration tests with mock OAuth AS + MCP `401` server, token refresh, proxy forwarding, and URL-change invalidation

**Done when:** Daemon detects `401` + OAuth on an HTTP MCP server (like `https://mcp.context7.com/mcp/oauth`), completes PKCE + DCR exchange into `SecretBox`, refreshes expired tokens via the loopback proxy, and passes the proxy URL to ACP sessions while `mcp-service.test.ts` and `mcp-oauth.test.ts` pass.
**Verify:** `bun run --cwd apps/daemon typecheck && bun test apps/daemon/test/mcp-service.test.ts apps/daemon/test/mcp-oauth.test.ts --timeout 20000`
**Commits:** `43e5a3176` feat(daemon): add mcp oauth store, probing, and proxy; `ee3df7c61` fix(daemon): handle mcp oauth probe, proxy, and cleanup edge cases (`checked: daemon typecheck, mcp-service.test.ts + mcp-oauth.test.ts + acp-mcp.test.ts 15/15 pass, biome check`).

## Stage 3 — Desktop loopback OAuth handler, unified MCP dialog, and Settings > MCPs UI

**Depends on:** Stage 2.

**This stage:** Wires the Electron main-process `127.0.0.1:0` OAuth callback listener for both local and remote daemons, replaces the Add/Edit MCP dialog transport dropdown with a single `Command or URL` input (`http(s)` shows headers/auth; commands show `env`), and displays auth status plus `Sign in` / `Sign out` / `Check` actions in Settings > MCPs.

- [x] Complete
  - [x] Add Electron main loopback OAuth helper (`127.0.0.1:0` callback server + `shell.openExternal`) exposed via preload IPC for MCP OAuth
  - [x] Add `probeMcp`, `startMcpOAuth`, `finishMcpOAuth`, `signOutMcp` to `Transport`, `httpTransport.ts`, `fixtureTransport.ts`, and `config.ts`
  - [x] Simplify `McpServerForm` (`McpServerDialog.tsx`): remove `TRANSPORTS` select and separate Command/Arguments/URL inputs; add single `Command or URL` field auto-detecting `http://`/`https://` (`http` + Bearer/Headers) vs command (`stdio` via `parseCommandLine` + Environment variables)
  - [x] Update `McpServerRow.tsx`, `McpSection.tsx`, `useMcp.ts`, and i18n strings (`packages/i18n`): render auth state (`Requires authorization`, `Signed in`, `Checking`, error), trigger `Sign in` (including optional/immediate probe after saving an HTTP URL without manual `Authorization`), and support `Sign out` / `Retry` across local and `SettingsDaemonScope` remote daemons

**Read**

- `apps/desktop/src/main/backends/signIn.ts` — loopback `127.0.0.1:0` server, HTML completion page, `state` verification pattern
- `apps/desktop/src/main/index.ts` & `apps/desktop/src/preload/index.ts` — IPC channel registration and preload bridge
- `apps/desktop/src/renderer/features/settings/providers/commandLine.ts` — `parseCommandLine` / `formatCommandLine`
- `apps/desktop/src/renderer/features/settings/mcp/McpSection.test.tsx` & `apps/desktop/src/renderer/daemon/mcpTransport.test.ts` — existing MCP test coverage
- `packages/components/AGENTS.md` & `AGENTS.md` — UI component rules and no-trailing-period single-sentence copy rule

**Files**

- `apps/desktop/src/main/mcpOAuth.ts` (create: loopback `127.0.0.1:0` OAuth callback + `shell.openExternal` helper) & `apps/desktop/src/main/index.ts`
- `apps/desktop/src/preload/index.ts` & `apps/desktop/src/shared/bridge.ts` — preload IPC bridge for `mcpOAuthCallback`
- `apps/desktop/src/renderer/daemon/{transport,httpTransport,fixtureTransport,config}.ts` — MCP OAuth/probe transport methods
- `apps/desktop/src/renderer/features/settings/mcp/{McpServerDialog,McpServerRow,McpSection,useMcp}.tsx` (and `.css`) — unified `Command or URL` form + OAuth status & actions
- `packages/i18n/messages/*.json` — new UI strings (remember single-sentence strings end without a period)
- `apps/desktop/src/renderer/features/settings/mcp/McpSection.test.tsx` & `apps/desktop/src/renderer/daemon/mcpTransport.test.ts` — cover unified dialog parsing, `sse` removal, OAuth sign-in/sign-out, and remote daemon scope

**Done when:** Users can add `https://mcp.context7.com/mcp/oauth` or `npx ...` through one `Command or URL` field, see `Requires authorization`, click `Sign in` to complete browser OAuth (on local or remote daemon), see `Signed in`, and `McpSection.test.tsx` + `mcpTransport.test.ts` + Desktop typecheck pass.
**Verify:** `bun run --cwd apps/desktop typecheck && bun run --cwd apps/desktop test src/renderer/features/settings/mcp/McpSection.test.tsx src/renderer/daemon/mcpTransport.test.ts`
**Commits:** `a87cedf31` feat(desktop): add mcp oauth flow and unified command or url dialog (`checked: ipc.test.ts + mcpOAuth.test.ts + mcpTransport.test.ts + McpSection.test.tsx 49/49 pass, biome check; desktop typecheck had 2 pre-existing errors in MachinesPage.test.tsx and RemoteControlDialogs.tsx, 0 in mcp files`).
