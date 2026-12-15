# MCP OAuth & Server Configuration

Clowdy supports `stdio` (local command) and `http` (Streamable HTTP) MCP servers configured globally in `~/.clowdy/.mcp.json`, per Space in `~/.clowdy/.mcp.json`, or per repository folder in `<folder>/.clowdy/.mcp.json`. Legacy `sse` servers are ignored with a warning when loading `.mcp.json`.

## Adding a server

In **Settings > MCPs**, the **Command or URL** field infers the transport automatically:

- Values starting with `http://` or `https://` configure a Streamable HTTP server with optional **Bearer token** and **Headers**.
- All other values parse as a `stdio` command and arguments (`parseCommandLine`) with optional **Environment variables**.

## How OAuth 2.1 works

1. **Auto-probing:** Any enabled `http` server without a static `Authorization` header is probed by `McpOAuthManager` (`POST` `initialize`, plus RFC 9728 Protected Resource Metadata check) when added or when `GET /v1/mcp` lists an unchecked server. A `401` or `403 insufficient_scope` challenge marks the server `unauthorized` (`Requires authorization`).
2. **Sign-in flow (local and remote daemons):**
   - Desktop main (`createMcpOAuthBroker`) binds an ephemeral `127.0.0.1:0` `/callback` listener.
   - Desktop sends `POST /v1/mcp/oauth/start` with `redirectUri` to the target daemon (directly or over `BackendDaemonTunnel`).
   - The target daemon runs RFC 9728 / RFC 8414 / OIDC discovery, Dynamic Client Registration (DCR), and S256 PKCE setup, returning `authorizeUrl` and `state`.
   - Desktop opens `authorizeUrl` in the system browser, verifies `state` on `/callback`, and relays `{ state, code }` to `POST /v1/mcp/oauth/finish` on the target daemon.
3. **Encrypted storage:** `McpAuthStore` seals `accessToken`, `refreshToken`, and `clientSecret` with `SecretBox` (`AES-256-GCM`) in `<configDir>/mcp-auth.json` + `<configDir>/mcp-auth.key`, keyed by `(serverId, normalizedUrl)`. Changing a server's URL, removing it, switching to `stdio`, or adding a static `Authorization` header clears stored OAuth state. Repo-committed `<folder>/.clowdy/.mcp.json` files never receive secrets.
4. **Reverse-proxy for ACP runs:** When `McpService.serversForProject` builds MCP configs for an agent session, OAuth-authorized servers are rewritten to `http://127.0.0.1:<port>/mcp/<secret>/<routeId>` served by `McpProxy`. The proxy attaches `Authorization: Bearer <token>`, refreshes tokens proactively (60s before expiry) or on upstream `401` (retrying `POST`/`PUT`/`DELETE` once), and marks the server `unauthorized` if the refresh token is rejected.

## Decisions

- **Reverse-proxy over static headers:** ACP sessions only accept `headers` at `session/new`; proxying keeps long-lived or multi-turn sessions working across token expirations. Revisit if ACP adds a dynamic auth callback.
- **DCR + loopback redirect first:** Works for servers supporting Dynamic Client Registration (such as Context7) without a hosted CIMD domain. Revisit if a required MCP server disables DCR and needs pre-registered `client_id` / `client_secret` or static CIMD hosting.
- **Settings-first UX:** Auth status and `Sign in` / `Sign out` / `Check` live in Settings > MCPs first; in-chat prompts for unauthorized MCP servers are deferred to a follow-up.
