/** Transport protocols Clowdy can configure for an MCP server passed through ACP. */
export const MCP_TRANSPORTS = ['stdio', 'http'] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** Name reserved for Clowdy's own internal tool bridge MCP server. */
export const RESERVED_MCP_SERVER_NAME = 'clowdy';

/** A name an MCP server can have: letters, digits, underscores, and hyphens. */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Authorization state of an HTTP MCP server, tracked by the daemon without storing secrets in `.mcp.json`. */
export type McpServerAuthStatus = 'none' | 'checking' | 'authorized' | 'unauthorized' | 'error';

export interface McpServerAuthState {
    status: McpServerAuthStatus;
    detail?: string;
    checkedAt?: number;
}

/** One Clowdy-managed MCP server configuration. */
export interface McpServerConfig {
    id: string;
    name: string;
    transport: McpTransport;
    enabled: boolean;
    /** Executable or command name for `stdio` servers. */
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    /** Endpoint URL for `http` servers. */
    url?: string;
    headers?: Record<string, string>;
}

export type McpServerScope = 'global' | 'project';

/** One MCP server entry returned by `GET /v1/mcp` for a scope. */
export interface McpServerEntry extends McpServerConfig {
    scope: McpServerScope;
    projectId?: string;
    /** Path to the folder `.clowdy/.mcp.json` file when defined inside a Space folder. */
    sourceFile?: string;
    /** Short folder name when defined in a Space folder `.clowdy/.mcp.json`. */
    folderName?: string;
    /** Current OAuth / authorization probe state for `http` servers without static `Authorization` headers. */
    auth?: McpServerAuthState;
}

/** Input payload when creating or updating a Clowdy-managed MCP server. */
export interface McpServerInput {
    id?: string;
    name: string;
    transport: McpTransport;
    enabled?: boolean;
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
}

/** Summary of one MCP server declared in a provider's native config file. */
export interface McpProviderServer {
    name: string;
    transport?: McpTransport;
    /** Command line for stdio servers or URL for http servers. */
    detail?: string;
}

/** Request payload for `POST /v1/mcp/probe`. */
export interface McpProbeInput {
    id: string;
    projectId?: string;
}

/** Request payload for `POST /v1/mcp/oauth/start`. */
export interface McpOAuthStartInput {
    id: string;
    projectId?: string;
    redirectUri: string;
}

/** Response payload for `POST /v1/mcp/oauth/start`. */
export interface McpOAuthStartResult {
    authorizeUrl: string;
    state: string;
}

/** Request payload for `POST /v1/mcp/oauth/finish`. */
export interface McpOAuthFinishInput {
    state: string;
    code?: string;
    error?: string;
    errorDescription?: string;
}

/** Request payload for `POST /v1/mcp/oauth/sign-out`. */
export interface McpOAuthSignOutInput {
    id: string;
    projectId?: string;
}

/** Response payload for MCP auth mutations (`probe`, `oauth/finish`, `oauth/sign-out`). */
export interface McpAuthResult {
    auth: McpServerAuthState;
}

/** A provider's own MCP config file for the selected scope (global or Space folder). */
export interface McpProviderConfig {
    providerId: string;
    providerName: string;
    installed: boolean;
    path: string;
    exists: boolean;
    folderId?: string;
    folderPath?: string;
    description?: string;
    /** MCP servers currently declared in this config file. */
    servers?: McpProviderServer[];
}

/** What `GET /v1/mcp` returns for global scope or a Space (`projectId`). */
export interface McpCatalog {
    servers: McpServerEntry[];
    /** Number of enabled global servers inherited by runs in this Space (`0` for global scope). */
    inheritedCount: number;
    providerConfigs: McpProviderConfig[];
    warnings: string[];
    /** Path to Clowdy's user `mcp.json` config file (`~/.clowdy/mcp.json`). */
    configPath?: string;
}
