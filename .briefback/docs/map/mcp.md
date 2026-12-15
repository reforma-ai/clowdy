# MCP & OAuth

**Status:** verified 2026-12-14 @ a87cedf31

## What it is

Clowdy-managed MCP server configuration (`stdio` commands and `http` endpoints), OAuth 2.1 browser authorization with encrypted token storage, and per-daemon loopback reverse-proxying for ACP agent sessions. See [../mcp/oauth.md](../mcp/oauth.md) for how the OAuth flow and proxy work.

## Why this shape

- **Drop `sse` transport:** MCP standardized on Streamable HTTP and ACP v2 removed `sse`; legacy `"type": "sse"` entries in `.mcp.json` are ignored with a warning. Revisit only if an essential legacy SSE-only integration cannot migrate.
- **Per-daemon loopback HTTP reverse-proxy (`McpProxy`):** ACP agents only accept static `headers` at `session/new`; proxying OAuth-authorized servers lets the daemon attach and single-flight refresh `Authorization: Bearer` tokens mid-session. Revisit if ACP adds dynamic auth callbacks.
- **DCR + loopback redirect (`http://127.0.0.1:<port>/callback`) first:** Avoids requiring a public `backendDomain` for CIMD or manual `client_id` / `client_secret` fields. Revisit when onboarding a server with Dynamic Client Registration disabled.
- **Desktop loopback + daemon exchange (`Variant A`):** Desktop main opens the system browser and captures the callback on `127.0.0.1:0`, while the target daemon (local or enrolled via `BackendDaemonTunnel`) executes discovery, DCR, PKCE verification, token exchange, and `SecretBox` storage.
- **Unified Command-or-URL form + auto-probe:** One input infers `http` (`https://` / `http://`) vs `stdio` (`parseCommandLine`); `http` servers without a static `Authorization` header are probed automatically for `401` + OAuth metadata in Settings > MCPs (in-chat auth prompts deferred).

## Owners

- **Protocol contract & tunnel allowlist:** `packages/protocol/src/mcp.ts` (`MCP_TRANSPORTS`, `McpServerEntry`, `McpServerAuthState`), `packages/protocol/src/commands.ts` (`mcpServerInputSchema`), `packages/protocol/src/api.ts` (`ROUTES`), `packages/protocol/src/backendWorkspace.ts` (`SHAPES`, `ownerOnly: true`)
- **Daemon storage, OAuth, & proxy:** `apps/daemon/src/mcp/settings.ts` (`McpSettings`, `readFolderMcpServers`), `apps/daemon/src/mcp/authStore.ts` (`McpAuthStore` + `SecretBox`), `apps/daemon/src/mcp/oauth.ts` (`McpOAuthManager`), `apps/daemon/src/mcp/proxy.ts` (`McpProxy`), `apps/daemon/src/mcp/service.ts` (`McpService`), `apps/daemon/src/http/routes.ts`
- **Desktop loopback & Settings UI:** `apps/desktop/src/main/mcpOAuth.ts` (`createMcpOAuthBroker`), `apps/desktop/src/main/ipc.ts`, `apps/desktop/src/preload/index.ts`, `apps/desktop/src/shared/bridge.ts`, `apps/desktop/src/renderer/daemon/{transport,httpTransport,fixtureTransport,config}.ts`, `apps/desktop/src/renderer/features/settings/mcp/{McpServerDialog,McpServerRow,McpSection,useMcp}.tsx`

## Connected to

- `apps/daemon/src/runs/driver.ts` (`surroundings` -> `mcp.serversForProject`) and `apps/daemon/src/engine/acp/{v1,v2}.ts` (`acpMcpServers`)
- `apps/daemon/src/engine/acp/secretBox.ts` (`SecretBox`)
- `apps/desktop/src/renderer/features/settings/SettingsDaemonScope.tsx` (`useTargetTransport` for local vs enrolled remote daemons)
- Provider-native configs (`apps/daemon/src/mcp/providerConfigs.ts`): read/stubbed for Settings display only; Clowdy does not manage or inject OAuth tokens into provider-native files

## If you change this

- **Hits:** `packages/protocol/src/backendWorkspace.ts` (`SHAPES` + `BACKEND_WORKSPACE_LIVE_OPERATIONS`) whenever adding/changing `/v1/mcp/*` routes; `apps/desktop/src/renderer/daemon/{httpTransport,fixtureTransport,config}.ts` when changing `Transport`; `apps/daemon/src/mcp/authStore.ts` if changing `McpServerEntry` IDs or URL normalization.
- **Does not hit:** `apps/daemon/src/mcp/providerConfigs.ts` (provider-native config discovery) and `apps/desktop/src/main/backends/signIn.ts` (backend account sign-in, which shares the loopback pattern but has separate endpoints).

## State of parts

- **live:** Global `~/.clowdy/.mcp.json`, per-Space `.clowdy/.mcp.json`, OAuth probing/DCR/PKCE/refresh, `McpProxy`, unified Command-or-URL dialog, Settings > MCPs `Sign in` / `Sign out` / `Check`.
- **leftover:** None.
- **ghost:** None (in-chat MCP auth cards and CIMD/manual `client_id` inputs are not implemented yet).
