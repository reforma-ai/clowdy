import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { SecretBox } from '../engine/acp/secretBox';

import type { McpServerAuthState, McpServerAuthStatus } from '@clowdy/protocol';

export interface StoredMcpClientInfo {
    clientId: string;
    clientSecret?: string;
    redirectUris?: string[];
    tokenEndpointAuthMethod?: string;
    issuer?: string;
}

export interface StoredMcpTokens {
    accessToken: string;
    refreshToken?: string;
    tokenType: string;
    expiresAt?: number;
    scope?: string;
    issuer?: string;
}

export interface StoredMcpAuth {
    url: string;
    status: McpServerAuthStatus;
    detail?: string;
    checkedAt?: number;
    resourceMetadataUrl?: string;
    authorizationServerUrl?: string;
    resource?: string;
    scope?: string;
    client?: StoredMcpClientInfo;
    tokens?: StoredMcpTokens;
}

interface RawClientInfo {
    clientId: string;
    clientSecret?: string;
    redirectUris?: string[];
    tokenEndpointAuthMethod?: string;
    issuer?: string;
}

interface RawTokens {
    accessToken: string;
    refreshToken?: string;
    tokenType: string;
    expiresAt?: number;
    scope?: string;
    issuer?: string;
}

interface RawAuthEntry {
    url: string;
    status: McpServerAuthStatus;
    detail?: string;
    checkedAt?: number;
    resourceMetadataUrl?: string;
    authorizationServerUrl?: string;
    resource?: string;
    scope?: string;
    client?: RawClientInfo;
    tokens?: RawTokens;
}

interface RawAuthFile {
    version: 1;
    servers: Record<string, RawAuthEntry>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

export function normalizeMcpUrl(raw: string): string {
    const trimmed = raw.trim();
    try {
        const parsed = new URL(trimmed);
        parsed.hash = '';
        return parsed.href;
    } catch {
        return trimmed;
    }
}

function authKey(serverId: string, authOwnerKey: string): string {
    if (authOwnerKey === 'owner') return serverId;
    return `user:${createHash('sha256').update(authOwnerKey).digest('hex').slice(0, 24)}:${serverId}`;
}

/**
 * Persists per-server MCP OAuth probe results, dynamic client registrations, and tokens in `<configDir>/mcp-auth.json`,
 * sealing secrets with `SecretBox` (`<configDir>/mcp-auth.key`) so `.mcp.json` and repo `.clowdy/.mcp.json` files stay secret-free.
 */
export class McpAuthStore {
    readonly file: string;
    private readonly box: SecretBox;
    private cache?: Record<string, StoredMcpAuth>;

    constructor(configDir: string) {
        this.file = join(configDir, 'mcp-auth.json');
        this.box = new SecretBox(join(configDir, 'mcp-auth.key'));
    }

    get(serverId: string, url: string, authOwnerKey = 'owner'): StoredMcpAuth | undefined {
        const entry = this.load()[authKey(serverId, authOwnerKey)];
        if (!entry) return undefined;
        return entry.url === normalizeMcpUrl(url) ? entry : undefined;
    }

    hasAuthorizedTokens(serverId: string, url: string, authOwnerKey = 'owner'): boolean {
        const entry = this.get(serverId, url, authOwnerKey);
        return Boolean(entry?.tokens?.accessToken);
    }

    authState(serverId: string, url: string, authOwnerKey = 'owner'): McpServerAuthState | undefined {
        const entry = this.get(serverId, url, authOwnerKey);
        if (!entry) return undefined;
        if (entry.tokens?.accessToken) {
            return {
                status: 'authorized',
                ...(entry.checkedAt !== undefined && { checkedAt: entry.checkedAt }),
            };
        }
        return {
            status: entry.status,
            ...(entry.detail && { detail: entry.detail }),
            ...(entry.checkedAt !== undefined && { checkedAt: entry.checkedAt }),
        };
    }

    setEntry(serverId: string, url: string, patch: Omit<StoredMcpAuth, 'url'>, authOwnerKey = 'owner'): StoredMcpAuth {
        const map = this.load();
        const key = authKey(serverId, authOwnerKey);
        const normalizedUrl = normalizeMcpUrl(url);
        const next: StoredMcpAuth = {
            ...patch,
            url: normalizedUrl,
        };
        map[key] = next;
        this.save(map);
        return next;
    }

    updateEntry(
        serverId: string,
        url: string,
        updater: (existing: StoredMcpAuth | undefined) => StoredMcpAuth | undefined,
        authOwnerKey = 'owner'
    ): StoredMcpAuth | undefined {
        const map = this.load();
        const key = authKey(serverId, authOwnerKey);
        const normalizedUrl = normalizeMcpUrl(url);
        const current = map[key]?.url === normalizedUrl ? map[key] : undefined;
        const next = updater(current);
        if (next) {
            map[key] = { ...next, url: normalizedUrl };
        } else {
            delete map[key];
        }
        this.save(map);
        return map[key];
    }

    delete(serverId: string, authOwnerKey = 'owner'): boolean {
        const map = this.load();
        const key = authKey(serverId, authOwnerKey);
        if (!(key in map)) return false;
        delete map[key];
        this.save(map);
        return true;
    }

    private load(): Record<string, StoredMcpAuth> {
        if (this.cache) return this.cache;
        if (!existsSync(this.file)) {
            this.cache = {};
            return this.cache;
        }
        try {
            const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
            if (!isRecord(parsed) || !isRecord(parsed.servers)) {
                this.cache = {};
                return this.cache;
            }
            const out: Record<string, StoredMcpAuth> = {};
            for (const [id, raw] of Object.entries(parsed.servers)) {
                const decoded = this.decodeEntry(raw);
                if (decoded) out[id] = decoded;
            }
            this.cache = out;
            return out;
        } catch {
            this.cache = {};
            return this.cache;
        }
    }

    private decodeEntry(raw: unknown): StoredMcpAuth | undefined {
        if (!isRecord(raw) || typeof raw.url !== 'string' || typeof raw.status !== 'string') {
            return undefined;
        }
        const entry: StoredMcpAuth = {
            url: raw.url,
            status: raw.status as McpServerAuthStatus,
            ...(typeof raw.detail === 'string' && { detail: raw.detail }),
            ...(typeof raw.checkedAt === 'number' && { checkedAt: raw.checkedAt }),
            ...(typeof raw.resourceMetadataUrl === 'string' && { resourceMetadataUrl: raw.resourceMetadataUrl }),
            ...(typeof raw.authorizationServerUrl === 'string' && {
                authorizationServerUrl: raw.authorizationServerUrl,
            }),
            ...(typeof raw.resource === 'string' && { resource: raw.resource }),
            ...(typeof raw.scope === 'string' && { scope: raw.scope }),
        };

        if (isRecord(raw.client) && typeof raw.client.clientId === 'string') {
            const clientSecret =
                typeof raw.client.clientSecret === 'string' ? this.box.open(raw.client.clientSecret) : undefined;
            if (typeof raw.client.clientSecret !== 'string' || clientSecret !== undefined) {
                entry.client = {
                    clientId: raw.client.clientId,
                    ...(clientSecret !== undefined && { clientSecret }),
                    ...(Array.isArray(raw.client.redirectUris) && {
                        redirectUris: raw.client.redirectUris.filter((u): u is string => typeof u === 'string'),
                    }),
                    ...(typeof raw.client.tokenEndpointAuthMethod === 'string' && {
                        tokenEndpointAuthMethod: raw.client.tokenEndpointAuthMethod,
                    }),
                    ...(typeof raw.client.issuer === 'string' && { issuer: raw.client.issuer }),
                };
            }
        }

        if (isRecord(raw.tokens) && typeof raw.tokens.accessToken === 'string') {
            const accessToken = this.box.open(raw.tokens.accessToken);
            const refreshToken =
                typeof raw.tokens.refreshToken === 'string' ? this.box.open(raw.tokens.refreshToken) : undefined;
            if (accessToken) {
                entry.tokens = {
                    accessToken,
                    ...(refreshToken !== undefined && { refreshToken }),
                    tokenType: typeof raw.tokens.tokenType === 'string' ? raw.tokens.tokenType : 'Bearer',
                    ...(typeof raw.tokens.expiresAt === 'number' && { expiresAt: raw.tokens.expiresAt }),
                    ...(typeof raw.tokens.scope === 'string' && { scope: raw.tokens.scope }),
                    ...(typeof raw.tokens.issuer === 'string' && { issuer: raw.tokens.issuer }),
                };
            } else if (entry.status === 'authorized') {
                entry.status = 'unauthorized';
                entry.detail = 'Saved authorization could not be read; sign in again';
            }
        }

        return entry;
    }

    private save(map: Record<string, StoredMcpAuth>): void {
        this.cache = map;
        const servers: Record<string, RawAuthEntry> = {};
        for (const [id, entry] of Object.entries(map)) {
            const raw: RawAuthEntry = {
                url: entry.url,
                status: entry.status,
                ...(entry.detail && { detail: entry.detail }),
                ...(entry.checkedAt !== undefined && { checkedAt: entry.checkedAt }),
                ...(entry.resourceMetadataUrl && { resourceMetadataUrl: entry.resourceMetadataUrl }),
                ...(entry.authorizationServerUrl && { authorizationServerUrl: entry.authorizationServerUrl }),
                ...(entry.resource && { resource: entry.resource }),
                ...(entry.scope && { scope: entry.scope }),
            };
            if (entry.client) {
                raw.client = {
                    clientId: entry.client.clientId,
                    ...(entry.client.clientSecret !== undefined && {
                        clientSecret: this.box.seal(entry.client.clientSecret),
                    }),
                    ...(entry.client.redirectUris && { redirectUris: entry.client.redirectUris }),
                    ...(entry.client.tokenEndpointAuthMethod && {
                        tokenEndpointAuthMethod: entry.client.tokenEndpointAuthMethod,
                    }),
                    ...(entry.client.issuer && { issuer: entry.client.issuer }),
                };
            }
            if (entry.tokens) {
                raw.tokens = {
                    accessToken: this.box.seal(entry.tokens.accessToken),
                    ...(entry.tokens.refreshToken !== undefined && {
                        refreshToken: this.box.seal(entry.tokens.refreshToken),
                    }),
                    tokenType: entry.tokens.tokenType,
                    ...(entry.tokens.expiresAt !== undefined && { expiresAt: entry.tokens.expiresAt }),
                    ...(entry.tokens.scope && { scope: entry.tokens.scope }),
                    ...(entry.tokens.issuer && { issuer: entry.tokens.issuer }),
                };
            }
            servers[id] = raw;
        }

        const dir = dirname(this.file);
        mkdirSync(dir, { recursive: true });
        const temp = join(dir, `.mcp-auth.${process.pid}.${Date.now()}.tmp`);
        const payload: RawAuthFile = { version: 1, servers };
        writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
        renameSync(temp, this.file);
    }
}
