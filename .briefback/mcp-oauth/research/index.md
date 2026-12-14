# MCP OAuth in Reforma and Clowdy — research index

**Question:** How does Reforma implement MCP authorization / OAuth (status detection, discovery/PKCE/DCR, token storage/refresh, UI flow, passing tokens to agents), and how does Clowdy's current MCP stack work so we know what is needed to add MCP OAuth support to Clowdy?

## Summary

Reforma implements full MCP OAuth 2.1 (RFC 9728 Protected Resource Metadata, RFC 8414 / OIDC Authorization Server discovery, S256 PKCE, CIMD, DCR, and admin pre-registered clients) across its hosted NestJS API (`apps/api`) and in-process sandbox MCP client pool (`apps/sandbox`, `@ai-sdk/mcp` + `@modelcontextprotocol/sdk`). It detects `"Log in required"` (`McpRuntimeStatus.unauthorized`) from HTTP `401` / `403 insufficient_scope` handshakes or tool failures and from RFC 9728 PRM probes after unauthenticated `initialize`, refreshes tokens lazily via an advisory-locked Postgres vault (`AES-256-GCM`), injects them per HTTP request via `wrapFetchWithAccessToken`, and supports both Settings `"Log in"` and an in-chat `McpAuth` approval card (using a `127.0.0.1:0` loopback listener + hold/redeem handoff on Desktop).

Clowdy already has static HTTP/SSE/stdio MCP management (`McpService` / `McpSettings` in `~/.clowdy/.mcp.json` and `<folder>/.clowdy/.mcp.json`), Desktop Settings UI (`apps/desktop/src/renderer/features/settings/mcp/`), AES-256-GCM `SecretBox` (`secretBox.ts`), an Electron loopback OAuth pattern (`DesktopSignIn` + `shell.openExternal`), and `@modelcontextprotocol/sdk@1.32.2` (currently a `devDependency` in `apps/daemon`) which bundles `client/auth.js`. However, Clowdy passes MCP servers as **static** `session/new` / `session/resume` headers to **external ACP agent processes** rather than running an in-process MCP client, has no public `backendDomain` for CIMD, and must support `.clowdy/.mcp.json` project files and remote/enrolled daemons over `BackendDaemonTunnel`.

## Topic pages

- [reforma-mcp-oauth.md](./reforma-mcp-oauth.md) — End-to-end Reforma flow: `unauthorized` detection, PRM/AS/CIMD/DCR/PKCE discovery, Web popup & Desktop loopback handoff, encrypted vault + refresh, per-request token injection, and in-chat `McpAuth`.
- [clowdy-mcp-architecture.md](./clowdy-mcp-architecture.md) — Clowdy's current MCP stack (`protocol`, `daemon`, `acp` v1/v2, `providers`, `desktop` UI, remote tunnel), reusable primitives, and architectural gaps/constraints.

## Key files and modules

### Reforma (`/Users/bionic/WORK/Reforma/reforma`)

- `apps/api/src/projects/integrations/mcp-oauth-client.ts` — RFC 9728/8414 discovery, PKCE, CIMD, DCR, code exchange, refresh
- `apps/api/src/projects/integrations/integrations-oauth.service.ts` — Signed OAuth state, desktop launch/hold/finish, logout, token refresh
- `apps/api/src/projects/integrations/integrations-oauth.controller.ts` — OAuth HTTP endpoints & `/oauth/mcp-client.json` CIMD
- `apps/api/src/projects/integrations/project-integrations.service.ts` — Encrypted vault, advisory-locked `ensureFreshOauthTokens`, `/runtime` stamping
- `apps/sandbox/src/chat/mcp-client/mcp-connection-manager.ts` — Pool lifecycle, `401`/`403` + PRM `unauthorized` detection
- `apps/sandbox/src/chat/mcp-client/mcp-oauth-prm.ts` — Unauthenticated-init RFC 9728 PRM probe
- `apps/sandbox/src/chat/mcp-client/sdk-mcp-transport.ts` — Per-request `Authorization` header wrapper around `StreamableHTTPClientTransport`
- `apps/sandbox/src/core/integrations/mcp-runtime-auth.ts` — In-memory token cache and 60s-skew refresh via API
- `apps/sandbox/src/chat/agent/tools/mcp-tools/McpAuth.ts` & `packages/components/src/chat/Tool/mcp-tools/McpAuth.tsx` — In-chat login approval card
- `apps/desktop/src/sign-in.ts` & `apps/front/src/admin/modals/projectSettings/integrations/shared/{integrationOauth,integrationStatus}.ts` — Desktop loopback listener & UI status/login actions

### Clowdy (`/Users/bionic/Clowdy/workspaces/clowdy/HEK88H0A/clowdy`)

- `packages/protocol/src/mcp.ts`, `commands.ts`, `api.ts`, `events.ts`, `backendWorkspace.ts` — MCP schemas, routes, `mcp.changed` event, remote tunnel allowlist (`ownerOnly`)
- `apps/daemon/src/mcp/{service,settings,providerConfigs}.ts` — `.mcp.json` persistence, `.clowdy/.mcp.json` reader, file watchers, provider config discovery
- `apps/daemon/src/engine/acp/{v1,v2}.ts` — `acpMcpServers` static header injection (note: `v2.ts` drops `sse`)
- `apps/daemon/src/runs/driver.ts` — Resolves `mcp.serversForProject(...)` into `EngineStartOptions`
- `apps/daemon/src/engine/acp/secretBox.ts` — Existing AES-256-GCM secret storage (`agents.json` / `agents.key`)
- `apps/desktop/src/renderer/features/settings/mcp/{McpSection,McpServerRow,McpServerDialog,useMcp,bearerAuthorization}.tsx` — MCP settings UI (with `SettingsDaemonScope` for remote daemons)
- `apps/desktop/src/main/backends/signIn.ts` — Existing `127.0.0.1:0` loopback OAuth callback pattern

## Open questions for Grill

1. **Token delivery & refresh across ACP sessions**: Should Clowdy (a) inject `Authorization: Bearer <token>` into ACP static `headers` at session start (refreshing before each turn/resume, accepting that long-lived idle sessions or multi-hour turns could expire mid-session), or (b) run a lightweight per-daemon loopback HTTP/SSE reverse-proxy (`http://127.0.0.1:<port>/mcp/<serverId>`) that ACP agents connect to while the daemon attaches/refreshes `Authorization` headers per request (also solving `v2.ts` SSE omission or Cursor/Codex header quirks)?
2. **Client identity without a public server (CIMD vs DCR vs manual/pre-registered)**: Without a hosted public `backendDomain`, Clowdy can use DCR + `http://127.0.0.1:<port>/callback` out of the box. How should Clowdy handle MCP servers that require **CIMD** (e.g., static metadata URL on `clowdy.dev`?) or disallow DCR without pre-registered `client_id` / `client_secret` (advanced fields in `McpServerDialog`)?
3. **Where `"Requires authorization"` probing happens & UX scope**: Should Clowdy probe HTTP/SSE servers proactively (when added/edited, on Settings > MCPs open, or on daemon startup) to show `"Requires authorization"` and a `"Sign in"` action in Settings, and do we also want an in-chat authorization prompt (e.g., pre-turn check or an internal `clowdy` MCP tool / elicitation / run failure banner) when an active chat hits an unauthenticated or expired MCP server?
4. **Remote / enrolled daemon OAuth topology**: When configuring MCPs on an enrolled remote daemon via `SettingsDaemonScope`, should the Desktop app run the system browser + `127.0.0.1:<port>` loopback listener locally and relay `{ code, state }` (or PKCE finish) over `BackendDaemonTunnel` so the remote daemon performs discovery/exchange and stores tokens in its own `SecretBox`?
5. **Token storage keying & `.clowdy/.mcp.json` behavior**: Repo-committed `<folder>/.clowdy/.mcp.json` files cannot hold OAuth tokens. Should OAuth state/tokens live in a daemon-local encrypted store (`SecretBox` in `~/.clowdy/mcp-auth.json` + `.key`), and how should keys handle server URL changes, global vs per-Space overrides, and switching between static Bearer headers and OAuth?
6. **ACP agent compatibility & SSE on v2**: Which ACP providers actually honor `mcpServers` `http`/`sse` + `headers` in practice (e.g. Claude, Codex, Cursor vs OpenCode/Antigravity/Copilot/Pi), should `v2.ts` `acpMcpServers` also forward `sse` (or bridge via proxy), and what happens if an ACP agent itself has built-in OAuth handling vs failing on `401`?
7. **Token-mode vs `Authorization` conflict & SSRF rules**: On a local daemon, users may point MCPs at `http://localhost:...` or private LAN servers (unlike Reforma's public SaaS, which blocks private/loopback URLs via `isAllowedMcpUrl`). Should local-daemon OAuth allow `http://localhost` / `127.0.0.1` / private LAN MCP endpoints while requiring HTTPS for non-loopback OAuth issuers/endpoints?

## Assumptions and limits

- Findings were gathered by reading source files and existing `.briefback/acp/research/` notes in both repositories; no code was modified and no live OAuth flows or ACP agent sessions were executed.
- Individual ACP adapter internals (`@agentclientprotocol/claude-agent-acp`, `@agentclientprotocol/codex-acp`, `cursor-agent`, etc.) were not inspected line-by-line for how each binary handles HTTP `401` challenges or custom `Authorization` headers on `session/new`.
