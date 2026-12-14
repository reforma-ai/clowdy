# Clowdy MCP architecture and OAuth constraints

## Summary

Clowdy manages external MCP servers on each execution daemon (`McpService` + `McpSettings` in `apps/daemon/src/mcp/`) as static configurations (`stdio`, `http`, `sse`) stored in plaintext JSON (`~/.clowdy/.mcp.json` and Space-folder `<folder>/.clowdy/.mcp.json`), plus read/stub discovery of each provider's native config files (`providerConfigs.ts`). Unlike Reforma, Clowdy does not run an in-process LLM loop or maintain persistent MCP client connections to user servers: it spawns external ACP agent processes (`claude-agent-acp`, `codex-acp`, `cursor-agent acp`, OpenCode, Antigravity, Copilot, Grok, Hermes, etc.) and passes configured MCP servers as static `session/new` / `session/resume` / `session/load` / `session/fork` parameters (`mcpServers`) when the agent advertises `mcpCapabilities.http` / `sse`.

## How Clowdy's MCP stack works today

### 1. Protocol and configuration storage

- **Protocol types (`packages/protocol/src/mcp.ts`, `commands.ts`)**:
  - `MCP_TRANSPORTS = ['stdio', 'http', 'sse'] as const`
  - `McpServerConfig`: `{ id, name, transport, enabled, command?, args?, env?, url?, headers? }`. `McpServerEntry` adds `scope: 'global' | 'project'`, `projectId?`, `sourceFile?`, `folderName?`.
  - `mcpServerInputSchema` validates `http`/`https` URLs for `http`/`sse` transports and up to 100 `headers` entries (`max 16000` chars).
- **Daemon storage (`apps/daemon/src/mcp/settings.ts`, `service.ts`)**:
  - `McpSettings` persists global servers (`mcpServers`) and per-Space UI servers (`projects[projectId].mcpServers`) as plaintext JSON in `<configDir>/.mcp.json` (default `~/.clowdy/.mcp.json`, mode `0o600`).
  - `readFolderMcpServers` reads `<folder>/.clowdy/.mcp.json` across each folder in a Space (preferring an active worktree's `.clowdy/.mcp.json` if present, symlinks constrained inside the folder root).
  - Merge precedence (`serversForProject` / `enabledForProject`): enabled Global -> `<folder>/.clowdy/.mcp.json` (by name, `disabled: true` can suppress a global server) -> Space UI servers (`projects[projectId]`).
  - `FolderWatchers` (`150ms` debounce) watches `~/.clowdy/.mcp.json` and `<folder>/.clowdy` and emits `{ type: 'mcp.changed' }` SSE events (`packages/protocol/src/events.ts`), triggering Settings UI catalog refetches (`RootStore.ts` `mcpRevision`).
- **Provider native config discovery (`apps/daemon/src/mcp/providerConfigs.ts`)**:
  - `listProviderConfigs` reads (and `ensureProviderConfigFile` stubs) each installed provider's own config file (`~/.claude.json` / `.mcp.json`, `~/.codex/config.toml` / `.codex/config.toml`, `~/.cursor/mcp.json` or isolated `CURSOR_CONFIG_DIR/mcp.json`, `~/.copilot/mcp-config.json`, `opencode.json`, `~/.gemini/config/mcp_config.json`, `~/.grok/config.toml`, `~/.hermes/config.yaml`). Clowdy does not manage or inject tokens into those native files.

### 2. Daemon HTTP API, commands, and remote/enrolled daemons

- **Routes (`apps/daemon/src/http/routes.ts`)**:
  - `GET /v1/mcp?projectId=` -> `McpCatalog` (`servers`, `inheritedCount`, `providerConfigs`, `warnings`, `configPath`)
  - `POST /v1/mcp/provider-config` -> `{ path }`
  - `mcp.upsert`, `mcp.setEnabled`, `mcp.remove` execute via `POST /v1/commands` (`apps/daemon/src/commands/mcp.ts`).
  - All `/v1/mcp*` routes are in `OWNER_ONLY_ROUTES` (`routes.ts`).
- **Remote / enrolled daemons**:
  - `packages/protocol/src/backendWorkspace.ts` explicitly whitelists `mcp-list` (`GET /v1/mcp`, `ownerOnly: true`), `mcp-provider-config` (`POST /v1/mcp/provider-config`, `ownerOnly: true`), and `workspace-command` (`mcp.upsert`, `mcp.setEnabled`, `mcp.remove`, owner-only).
  - `SettingsDaemonScope` (`apps/desktop/src/renderer/features/settings/SettingsDaemonScope.tsx`) binds `PlaceTransportProvider` to either the local daemon (`root.transport`) or an enrolled remote daemon (`BackendDaemonTunnel` over WebSocket). Any new MCP OAuth endpoints must either go through `BackendWorkspaceOperation` allowlists on both peers (with `ownerOnly: true`) or handle remote daemons explicitly.

### 3. Passing MCP servers to ACP agents and providers

- **Run construction (`apps/daemon/src/runs/driver.ts`)**:
  - Before starting a turn/session, `driver.ts` calls `mcp.serversForProject(project, activeWorktree)` unless the delegation role sets `contextPolicy.mcpServers === false` (`omitOptionalMcp`).
  - `options.mcpServers` is passed into `EngineStartOptions` / `EngineForkOptions` (`apps/daemon/src/engine/types.ts`).
- **ACP translation (`apps/daemon/src/engine/acp/v1.ts` & `v2.ts`)**:
  - `acpMcpServers` combines Clowdy's internal `clowdy` stdio tool bridge (`bridge.ts`) with enabled `options.mcpServers`:
    - `stdio` -> `{ name, command, args, env: [{ name, value }] }` (v2 adds `type: 'stdio'`).
    - `http` -> included **only if** `mcpCapabilities?.http` is truthy (`{ type: 'http', name, url, headers: [{ name, value }] }`).
    - `sse` -> in `v1.ts`, included only if `mcpCapabilities?.sse` is truthy. **In `v2.ts` (`acpMcpServers`, lines 71–104), `sse` is completely omitted** even if `mcpCapabilities?.sse` is set.
  - `sessionRequest` attaches `mcpServers` on `session/new`, `session/resume`, `session/load`, and `session/fork`.
- **ACP protocol constraints**:
  - Once `session/new` / `session/resume` is sent, **the ACP agent process itself** opens the HTTP/SSE connection directly to `server.url` using the static `headers` array from `sessionRequest`. There is no dynamic per-request `Authorization` header callback between the ACP agent and Clowdy unless Clowdy proxies the HTTP server locally.
  - Some adapters have known MCP quirks documented in `.briefback/acp/research/tools-and-mcp.md` and `providers/`:
    - **Claude (`claude-agent-acp@0.115.1`, ACP v2)** and **Codex (`codex-acp@2.13.0`, ACP v2)**: advertise `mcpCapabilities.http` and `elicitation: true` (form elicitation only today: `clientCapabilities` sends `elicitation: { form: {} }`). Note: `codex-acp` does not await MCP startup by default (`_meta.mcpStartupAwaitTimeoutMs`); both Claude Code 2.1.325+ and Codex may probe `server/discover` before `initialize`.
    - **Cursor (`cursor-agent acp`, ACP v1)**: verified in `live-probe.md` to advertise `mcpCapabilities: { http: true, sse: true }`, though Cursor's docs note MCP servers may require on-disk approval (`mcp-approvals.json`).
    - **Pi (`pi-acp@0.0.35`, ACP v1)**: reportedly accepts `mcpServers` in ACP params without wiring them through.
    - **Others (`opencode`, `antigravity`, `copilot`, `grok`, `hermes`, `kimi`, `omp`)**: speak ACP v1; `mcpCapabilities.http` / `sse` per binary is not uniformly verified in code, and several (e.g. `hermes-text.ts`, `antigravity-text.ts`, `copilot-models.ts`) pass `mcpServers: []` for auxiliary text recipes.
  - **ACP error classification (`apps/daemon/src/engine/acp/failure.ts`)**: Currently maps `AUTH_REQUIRED` (`-32000`), `401`, and `unauthorized`/`not logged in` regexes to `not_logged_in` ("`<agent>` is not signed in..."), assuming the *agent provider* itself is signed out rather than an MCP server.

### 4. Desktop UI (`apps/desktop/src/renderer/features/settings/mcp/`)

- `McpSection.tsx` + `useMcp.ts` fetch `GET /v1/mcp` for `global` and every Space, and render `McpServerRow.tsx` + `McpProviderConfigRow.tsx`.
- `McpServerDialog.tsx` (`McpServerForm`) supports `stdio`, `http` (`Streamable HTTP`), and `sse`. For HTTP/SSE it only has a collapsible `"Add authorization"` section with a static `Bearer token` (`PasswordInput`, stored as `Authorization: Bearer <token>` in `headers`) and `Headers` textarea (`bearerAuthorization.ts`).
- `McpServerRow.tsx` shows `<transport>` or `<transport> + auth` chips when a static `Authorization: Bearer` header is present, plus `Edit`, `Remove`, and enable `Switch` (for `.clowdy/.mcp.json` entries, it shows an `"Open"` file link and hides edit/remove/toggle).
- There is currently no status probe, no `"Requires authorization"` state, no OAuth sign-in / disconnect action, and no in-chat MCP auth card.

## Reusable primitives already in Clowdy

1. **`@modelcontextprotocol/sdk` (`1.32.2`)**: Already in `apps/daemon/package.json` as a `devDependency` (used by `test/fake-acp-agent*.ts`). Its `dist/esm/client/auth.js` and `streamableHttp.js` / `sse.js` ship full OAuth helpers (`OAuthClientProvider`, RFC 9728 PRM discovery, RFC 8414/OIDC AS discovery, PKCE, DCR, CIMD `clientMetadataUrl`, `auth()`, token refresh). Moving it to `dependencies` adds zero new lockfile packages.
2. **Encryption at rest (`SecretBox`, `apps/daemon/src/engine/acp/secretBox.ts`)**: AES-256-GCM field-level sealing (`enc:v1:...`) with a `0600` 32-byte key file (`agents.key`) beside `agents.json`. A dedicated `mcp-auth.json` + `mcp-auth.key` (or extending `SecretBox`) avoids putting OAuth tokens into `~/.clowdy/.mcp.json` or repo-tracked `<folder>/.clowdy/.mcp.json`.
3. **Loopback OAuth listener & browser launch in Electron Main**:
   - `DesktopSignIn` (`apps/desktop/src/main/backends/signIn.ts`) already binds an ephemeral `127.0.0.1:0` HTTP server, validates `state`, serves a completion redirect/page, and launches the system browser via `shell.openExternal` (`apps/desktop/src/main/index.ts`).
   - `apps/desktop/src/main/index.ts` also handles `clowdy://` deep links (`apps/desktop/src/main/remote/`), though loopback `http://127.0.0.1:<port>/callback` is preferred by RFC 8252 / MCP DCR and avoids custom-scheme registration quirks across OSes and dev builds.
4. **Notification / reload pattern**: `mcp.changed` SSE events already push updates from `McpService` to the desktop store (`RootStore.ts`), which triggers `useMcp` to refetch `GET /v1/mcp`.

## Key architectural differences and constraints vs Reforma

| Dimension | Reforma | Clowdy | Impact on MCP OAuth design |
| --- | --- | --- | --- |
| **Agent execution** | In-process AI SDK (`@ai-sdk/mcp`) inside sandbox | External ACP agent processes (`claude-agent-acp`, `codex-acp`, `cursor-agent`, etc.) | Clowdy daemon does not execute MCP tool calls itself; ACP agents connect directly to `url` with `headers` from `session/new` / `session/resume`. |
| **Token delivery & mid-session refresh** | `wrapFetchWithAccessToken` injects/refreshes Bearer token on every HTTP call | `acpMcpServers` passes static `headers` once per session (`v2.ts` also drops `sse`) | Static `Authorization` header injected at turn start cannot refresh mid-turn or across `retainIdle()`/`send()` without either a local daemon HTTP reverse-proxy per OAuth server or session restart on expiry. |
| **Auth-required detection** | Live `McpConnectionManager` pool connects on boot/reload and catches `401` / `403` / PRM | No persistent MCP client pool in daemon; ACP agents absorb/fail MCP auth inside their own process | Daemon must either explicitly probe HTTP/SSE servers (e.g., on add/catalog load/turn preflight via `@modelcontextprotocol/sdk` or lightweight `initialize` + PRM probe) and/or surface runtime failures; `401` inside an ACP turn must not be misclassified as the *agent* being logged out (`failure.ts`). |
| **Public HTTPS domain / CIMD** | Hosted API (`backendDomain`) serves `GET /oauth/mcp-client.json` (CIMD) and fixed HTTPS callback | Local-first Desktop + Daemon (`127.0.0.1`); optional self-hosted/team backend may be offline or private | Loopback redirect `http://127.0.0.1:<port>/callback` works with DCR and pre-registered native clients, **but servers requiring CIMD (e.g., if DCR is off and no pre-registered client is configured) require a publicly reachable HTTPS URL** that Reforma's API provided and a standalone local daemon lacks. |
| **Remote / enrolled daemons** | Browser -> API -> Sandbox; API holds tokens and sits on public internet | Desktop UI (`SettingsDaemonScope`) can target a remote enrolled daemon over `BackendDaemonTunnel` | Browser (`shell.openExternal`) and `127.0.0.1` callback listener run on the **Desktop machine**, while MCP config, token storage, and (if private/corp network) MCP discovery/token exchange live on the **target daemon** — requiring a Desktop <-> Daemon relay (and `backendWorkspace.ts` route additions) similar to Reforma's `desktopLaunch`/`holdForDesktop` or PKCE relay. |
| **Config files in Git** | Custom MCPs stored in Postgres + encrypted `project_integration_secrets` | `<folder>/.clowdy/.mcp.json` is a project file (often committed to git); `~/.clowdy/.mcp.json` is plaintext | OAuth tokens and client registrations **must** live in an encrypted daemon secret store (`SecretBox`), keyed cleanly by server identity/URL/scope, never written into `.clowdy/.mcp.json`. |
| **Provider native configs** | Single sandbox runtime owns all MCPs | Users also have native provider MCPs (`~/.claude.json`, `~/.codex/config.toml`, etc.) | Need to decide whether Clowdy OAuth covers Clowdy-managed MCPs only or also detects/surfaces provider-native ones (or lets providers like Claude/Codex run their own native auth when configured there). |
