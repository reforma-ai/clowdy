import { randomBytes } from 'node:crypto';
import {
    discoverOAuthProtectedResourceMetadata,
    discoverOAuthServerInfo,
    exchangeAuthorization,
    extractWWWAuthenticateParams,
    refreshAuthorization,
    registerClient,
    startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';

import { conflict, invalid } from '../errors';
import { type McpAuthStore, normalizeMcpUrl, type StoredMcpAuth, type StoredMcpClientInfo } from './authStore';

import type { McpOAuthFinishInput, McpOAuthStartResult, McpServerAuthState, McpServerConfig } from '@clowdy/protocol';
import type {
    AuthorizationServerMetadata,
    OAuthClientInformationMixed,
} from '@modelcontextprotocol/sdk/shared/auth.js';

const PROBE_TIMEOUT_MS = 10_000;
const REFRESH_SKEW_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING_FLOWS = 64;

export interface McpOAuthFinishDetailedResult {
    auth: McpServerAuthState;
    serverId: string;
    projectId?: string;
}

interface PendingOAuthFlow {
    authOwnerKey: string;
    state: string;
    serverId: string;
    projectId?: string;
    serverUrl: string;
    redirectUri: string;
    codeVerifier: string;
    authorizationServerUrl: string;
    authorizationServerMetadata?: AuthorizationServerMetadata;
    clientInformation: StoredMcpClientInfo;
    resource?: string;
    scope?: string;
    resourceMetadataUrl?: string;
    expiresAt: number;
}

export function hasStaticAuthorizationHeader(headers: Record<string, string> | undefined): boolean {
    return Object.keys(headers ?? {}).some(name => name.toLowerCase() === 'authorization');
}

function stripAuthorizationHeader(headers: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers ?? {})) {
        if (key.toLowerCase() !== 'authorization') {
            out[key] = value;
        }
    }
    return out;
}

function toSdkClientInfo(client: StoredMcpClientInfo): OAuthClientInformationMixed {
    return {
        client_id: client.clientId,
        ...(client.clientSecret !== undefined && { client_secret: client.clientSecret }),
        ...(client.redirectUris && { redirect_uris: client.redirectUris }),
        ...(client.tokenEndpointAuthMethod && { token_endpoint_auth_method: client.tokenEndpointAuthMethod }),
    };
}

function isLoopbackRedirectUri(raw: string): boolean {
    try {
        const parsed = new URL(raw);
        return (
            parsed.protocol === 'http:' &&
            (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
        );
    } catch {
        return false;
    }
}

function cleanSingleLineError(error: unknown, fallback: string): string {
    const raw = error instanceof Error ? error.message : String(error ?? '');
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line) return fallback;
    return line.replace(/\.+$/, '').slice(0, 200);
}

/**
 * Coordinates MCP HTTP auth probing, OAuth 2.1 DCR + PKCE authorization flows, and single-flight token refresh
 * backed by `McpAuthStore`.
 */
export class McpOAuthManager {
    private readonly pending = new Map<string, PendingOAuthFlow>();
    private readonly inflightRefresh = new Map<string, Promise<string | undefined>>();
    private readonly inflightProbe = new Map<string, Promise<McpServerAuthState>>();
    private readonly asMetadataCache = new Map<string, AuthorizationServerMetadata>();

    constructor(
        private readonly store: McpAuthStore,
        private readonly fetchFn: typeof fetch = fetch,
        private readonly onAuthChanged?: (serverId: string, projectId?: string) => void
    ) {}

    authStateFor(
        server: Pick<McpServerConfig, 'id' | 'transport' | 'url' | 'headers'>,
        authOwnerKey = 'owner'
    ): McpServerAuthState | undefined {
        if (server.transport !== 'http' || !server.url || hasStaticAuthorizationHeader(server.headers)) {
            return undefined;
        }
        const key = this.probeKey(server.id, server.url, authOwnerKey);
        if (this.inflightProbe.has(key)) {
            return { status: 'checking' };
        }
        return this.store.authState(server.id, server.url, authOwnerKey);
    }

    hasAuthorizedTokens(
        server: Pick<McpServerConfig, 'id' | 'transport' | 'url' | 'headers'>,
        authOwnerKey = 'owner'
    ): boolean {
        if (server.transport !== 'http' || !server.url || hasStaticAuthorizationHeader(server.headers)) {
            return false;
        }
        return this.store.hasAuthorizedTokens(server.id, server.url, authOwnerKey);
    }

    async probeServer(
        server: Pick<McpServerConfig, 'id' | 'transport' | 'url' | 'headers'>,
        projectId?: string,
        authOwnerKey = 'owner'
    ): Promise<McpServerAuthState> {
        if (server.transport !== 'http' || !server.url || hasStaticAuthorizationHeader(server.headers)) {
            return { status: 'none' };
        }
        const key = this.probeKey(server.id, server.url, authOwnerKey);
        const existingProbe = this.inflightProbe.get(key);
        if (existingProbe) return existingProbe;

        const running = this.runProbe(server, projectId, authOwnerKey).finally(() => {
            this.inflightProbe.delete(key);
        });
        this.inflightProbe.set(key, running);
        return running;
    }

    async startOAuth(input: {
        server: McpServerConfig;
        projectId?: string;
        redirectUri: string;
        authOwnerKey?: string;
    }): Promise<McpOAuthStartResult> {
        const { server, projectId, redirectUri, authOwnerKey = 'owner' } = input;
        if (server.transport !== 'http' || !server.url) {
            throw invalid('OAuth is only supported for HTTP MCP servers');
        }
        if (hasStaticAuthorizationHeader(server.headers)) {
            throw conflict('Remove the static Authorization header before signing in with OAuth');
        }
        if (!isLoopbackRedirectUri(redirectUri)) {
            throw invalid('OAuth redirect URI must use a loopback http://127.0.0.1 or http://localhost callback');
        }

        const serverUrl = normalizeMcpUrl(server.url);
        const challenge = await this.probeChallenge(serverUrl, server.headers);
        const discovered = await discoverOAuthServerInfo(serverUrl, {
            resourceMetadataUrl: challenge.resourceMetadataUrl,
            fetchFn: this.fetchFn,
        });

        const authorizationServerUrl = discovered.authorizationServerUrl;
        const metadata = discovered.authorizationServerMetadata;
        if (metadata) {
            this.asMetadataCache.set(authorizationServerUrl, metadata);
        }

        const issuer = metadata?.issuer ?? authorizationServerUrl;
        const scope = challenge.scope ?? discovered.resourceMetadata?.scopes_supported?.join(' ');
        const resource = discovered.resourceMetadata?.resource;
        const stored = this.store.get(server.id, serverUrl, authOwnerKey);

        let clientInformation =
            stored?.authorizationServerUrl === authorizationServerUrl &&
            stored.client &&
            stored.client.issuer === issuer &&
            stored.client.redirectUris?.includes(redirectUri)
                ? stored.client
                : undefined;

        if (!clientInformation) {
            if (metadata && !metadata.registration_endpoint) {
                throw invalid('This MCP server does not support dynamic OAuth client registration');
            }
            const registered = await registerClient(authorizationServerUrl, {
                metadata,
                scope,
                fetchFn: this.fetchFn,
                clientMetadata: {
                    client_name: 'Clowdy',
                    redirect_uris: [redirectUri],
                    grant_types: ['authorization_code', 'refresh_token'],
                    response_types: ['code'],
                    token_endpoint_auth_method: 'none',
                },
            });
            clientInformation = {
                clientId: registered.client_id,
                ...(registered.client_secret !== undefined && { clientSecret: registered.client_secret }),
                redirectUris: registered.redirect_uris?.map(String) ?? [redirectUri],
                ...(registered.token_endpoint_auth_method && {
                    tokenEndpointAuthMethod: registered.token_endpoint_auth_method,
                }),
                issuer,
            };
        }

        const state = randomBytes(24).toString('base64url');
        const { authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
            metadata,
            clientInformation: toSdkClientInfo(clientInformation),
            redirectUrl: redirectUri,
            scope,
            state,
            ...(resource && { resource }),
        });
        if (authorizationUrl.protocol !== 'https:' && authorizationUrl.protocol !== 'http:') {
            throw invalid('Authorization server returned an unsupported authorization URL');
        }

        this.pruneExpiredPending();
        if (this.pending.size >= MAX_PENDING_FLOWS) {
            const oldestKey = this.pending.keys().next().value;
            if (oldestKey) this.pending.delete(oldestKey);
        }

        this.pending.set(state, {
            authOwnerKey,
            state,
            serverId: server.id,
            projectId,
            serverUrl,
            redirectUri,
            codeVerifier,
            authorizationServerUrl,
            authorizationServerMetadata: metadata,
            clientInformation,
            ...(resource && { resource }),
            ...(scope && { scope }),
            ...(challenge.resourceMetadataUrl && { resourceMetadataUrl: challenge.resourceMetadataUrl.toString() }),
            expiresAt: Date.now() + PENDING_TTL_MS,
        });

        return {
            authorizeUrl: authorizationUrl.toString(),
            state,
        };
    }

    async finishOAuth(input: McpOAuthFinishInput, authOwnerKey = 'owner'): Promise<McpServerAuthState> {
        return (await this.finishOAuthDetailed(input, authOwnerKey)).auth;
    }

    async finishOAuthDetailed(
        input: McpOAuthFinishInput,
        authOwnerKey = 'owner'
    ): Promise<McpOAuthFinishDetailedResult> {
        this.pruneExpiredPending();
        const flow = this.pending.get(input.state);
        if (!flow || flow.authOwnerKey !== authOwnerKey) {
            throw invalid('The OAuth sign-in session expired or was not recognized');
        }
        this.pending.delete(input.state);

        if (input.error) {
            const detail = cleanSingleLineError(input.errorDescription || input.error, 'Authorization was cancelled');
            const nextStatus: McpServerAuthState = {
                status: input.error === 'access_denied' ? 'unauthorized' : 'error',
                detail,
                checkedAt: Date.now(),
            };
            this.store.updateEntry(
                flow.serverId,
                flow.serverUrl,
                existing => {
                    const { tokens: _tokens, ...rest } = existing ?? {};
                    return {
                        ...rest,
                        url: flow.serverUrl,
                        status: nextStatus.status,
                        detail,
                        checkedAt: nextStatus.checkedAt,
                        authorizationServerUrl: flow.authorizationServerUrl,
                        ...(flow.resourceMetadataUrl && { resourceMetadataUrl: flow.resourceMetadataUrl }),
                        ...(flow.resource && { resource: flow.resource }),
                        ...(flow.scope && { scope: flow.scope }),
                        client: flow.clientInformation,
                    };
                },
                authOwnerKey
            );
            this.onAuthChanged?.(flow.serverId, flow.projectId);
            throw invalid(detail);
        }

        const code = input.code?.trim();
        if (!code) {
            throw invalid('Authorization code is required');
        }

        const tokens = await exchangeAuthorization(flow.authorizationServerUrl, {
            metadata: flow.authorizationServerMetadata,
            clientInformation: toSdkClientInfo(flow.clientInformation),
            authorizationCode: code,
            codeVerifier: flow.codeVerifier,
            redirectUri: flow.redirectUri,
            ...(flow.resource && { resource: flow.resource }),
            fetchFn: this.fetchFn,
        });

        const now = Date.now();
        const issuer = flow.authorizationServerMetadata?.issuer ?? flow.authorizationServerUrl;
        this.store.setEntry(
            flow.serverId,
            flow.serverUrl,
            {
                status: 'authorized',
                checkedAt: now,
                authorizationServerUrl: flow.authorizationServerUrl,
                ...(flow.resourceMetadataUrl && { resourceMetadataUrl: flow.resourceMetadataUrl }),
                ...(flow.resource && { resource: flow.resource }),
                ...(flow.scope && { scope: flow.scope }),
                client: flow.clientInformation,
                tokens: {
                    accessToken: tokens.access_token,
                    ...(tokens.refresh_token && { refreshToken: tokens.refresh_token }),
                    tokenType: tokens.token_type || 'Bearer',
                    ...(typeof tokens.expires_in === 'number' && { expiresAt: now + tokens.expires_in * 1000 }),
                    ...(tokens.scope && { scope: tokens.scope }),
                    issuer,
                },
            },
            authOwnerKey
        );
        this.onAuthChanged?.(flow.serverId, flow.projectId);
        return {
            auth: { status: 'authorized', checkedAt: now },
            serverId: flow.serverId,
            ...(flow.projectId && { projectId: flow.projectId }),
        };
    }

    signOut(
        server: Pick<McpServerConfig, 'id' | 'url'>,
        projectId?: string,
        authOwnerKey = 'owner'
    ): McpServerAuthState {
        const now = Date.now();
        if (!server.url) {
            this.store.delete(server.id, authOwnerKey);
            return { status: 'none', checkedAt: now };
        }
        const normalizedUrl = normalizeMcpUrl(server.url);
        const existing = this.store.get(server.id, normalizedUrl, authOwnerKey);
        if (!existing) {
            return { status: 'none', checkedAt: now };
        }
        this.store.setEntry(
            server.id,
            normalizedUrl,
            {
                status: 'unauthorized',
                detail: 'Sign in required',
                checkedAt: now,
                ...(existing.resourceMetadataUrl && { resourceMetadataUrl: existing.resourceMetadataUrl }),
                ...(existing.authorizationServerUrl && { authorizationServerUrl: existing.authorizationServerUrl }),
                ...(existing.resource && { resource: existing.resource }),
                ...(existing.scope && { scope: existing.scope }),
                ...(existing.client && { client: existing.client }),
            },
            authOwnerKey
        );
        this.onAuthChanged?.(server.id, projectId);
        return { status: 'unauthorized', detail: 'Sign in required', checkedAt: now };
    }

    deleteServerAuth(serverId: string, authOwnerKey = 'owner'): void {
        this.store.delete(serverId, authOwnerKey);
    }

    async getAccessToken(serverId: string, serverUrl: string, authOwnerKey = 'owner'): Promise<string | undefined> {
        const entry = this.store.get(serverId, serverUrl, authOwnerKey);
        if (!entry?.tokens?.accessToken) return undefined;

        const { expiresAt, refreshToken } = entry.tokens;
        if (expiresAt === undefined || expiresAt - Date.now() > REFRESH_SKEW_MS) {
            return entry.tokens.accessToken;
        }
        if (!refreshToken) {
            return entry.tokens.accessToken;
        }

        return this.refreshAccessToken(serverId, serverUrl, entry.tokens.accessToken, authOwnerKey);
    }

    async refreshAccessToken(
        serverId: string,
        serverUrl: string,
        failedAccessToken?: string,
        authOwnerKey = 'owner'
    ): Promise<string | undefined> {
        const normalizedUrl = normalizeMcpUrl(serverUrl);
        const current = this.store.get(serverId, normalizedUrl, authOwnerKey);
        if (
            failedAccessToken &&
            current?.tokens?.accessToken &&
            current.tokens.accessToken !== failedAccessToken &&
            (current.tokens.expiresAt === undefined || current.tokens.expiresAt - Date.now() > REFRESH_SKEW_MS)
        ) {
            return current.tokens.accessToken;
        }

        const key = this.probeKey(serverId, normalizedUrl, authOwnerKey);
        const existing = this.inflightRefresh.get(key);
        if (existing) return existing;

        const task = this.executeRefresh(serverId, normalizedUrl, authOwnerKey).finally(() => {
            this.inflightRefresh.delete(key);
        });
        this.inflightRefresh.set(key, task);
        return task;
    }

    private async runProbe(
        server: Pick<McpServerConfig, 'id' | 'transport' | 'url' | 'headers'>,
        projectId?: string,
        authOwnerKey = 'owner'
    ): Promise<McpServerAuthState> {
        const serverUrl = normalizeMcpUrl(server.url!);
        const now = Date.now();
        const existing = this.store.get(server.id, serverUrl, authOwnerKey);
        let token = existing?.tokens?.accessToken
            ? await this.getAccessToken(server.id, serverUrl, authOwnerKey)
            : undefined;

        try {
            let response = await this.sendInitialize(serverUrl, server.headers, token);
            if (response.status === 401 && token) {
                const refreshed = await this.refreshAccessToken(server.id, serverUrl, token, authOwnerKey);
                if (refreshed) {
                    await response.body?.cancel().catch(() => undefined);
                    token = refreshed;
                    response = await this.sendInitialize(serverUrl, server.headers, refreshed);
                }
            }
            await response.body?.cancel().catch(() => undefined);

            if (response.status === 401 || (response.status === 403 && this.hasInsufficientScope(response))) {
                const { resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
                const info = await discoverOAuthServerInfo(serverUrl, {
                    resourceMetadataUrl,
                    fetchFn: this.fetchFn,
                }).catch(() => undefined);

                if (info?.authorizationServerMetadata) {
                    this.asMetadataCache.set(info.authorizationServerUrl, info.authorizationServerMetadata);
                }

                const state: McpServerAuthState = {
                    status: 'unauthorized',
                    detail: 'Sign in required',
                    checkedAt: now,
                };
                this.store.setEntry(
                    server.id,
                    serverUrl,
                    {
                        status: 'unauthorized',
                        detail: state.detail,
                        checkedAt: now,
                        ...(resourceMetadataUrl && { resourceMetadataUrl: resourceMetadataUrl.toString() }),
                        ...(info?.authorizationServerUrl && { authorizationServerUrl: info.authorizationServerUrl }),
                        ...(info?.resourceMetadata?.resource && { resource: info.resourceMetadata.resource }),
                        ...((scope ?? info?.resourceMetadata?.scopes_supported?.join(' ')) && {
                            scope: scope ?? info?.resourceMetadata?.scopes_supported?.join(' '),
                        }),
                        ...(existing?.client && { client: existing.client }),
                    },
                    authOwnerKey
                );
                this.onAuthChanged?.(server.id, projectId);
                return state;
            }

            if (response.ok) {
                if (token) {
                    const state: McpServerAuthState = { status: 'authorized', checkedAt: now };
                    this.store.updateEntry(
                        server.id,
                        serverUrl,
                        entry =>
                            entry ? { ...entry, status: 'authorized', detail: undefined, checkedAt: now } : undefined,
                        authOwnerKey
                    );
                    this.onAuthChanged?.(server.id, projectId);
                    return state;
                }

                // Some servers allow unauthenticated initialize while advertising RFC 9728 Protected Resource Metadata.
                const resourceMeta = await discoverOAuthProtectedResourceMetadata(
                    serverUrl,
                    undefined,
                    this.fetchFn
                ).catch(() => undefined);
                if (resourceMeta?.authorization_servers?.length) {
                    const state: McpServerAuthState = {
                        status: 'unauthorized',
                        detail: 'Sign in required',
                        checkedAt: now,
                    };
                    this.store.setEntry(
                        server.id,
                        serverUrl,
                        {
                            status: 'unauthorized',
                            detail: state.detail,
                            checkedAt: now,
                            authorizationServerUrl: resourceMeta.authorization_servers[0],
                            ...(resourceMeta.resource && { resource: resourceMeta.resource }),
                            ...(resourceMeta.scopes_supported?.length && {
                                scope: resourceMeta.scopes_supported.join(' '),
                            }),
                            ...(existing?.client && { client: existing.client }),
                        },
                        authOwnerKey
                    );
                    this.onAuthChanged?.(server.id, projectId);
                    return state;
                }

                // Persist `'none'` so `catalog()`'s `autoProbe` does not re-probe open servers in a loop.
                this.store.setEntry(server.id, serverUrl, { status: 'none', checkedAt: now }, authOwnerKey);
                this.onAuthChanged?.(server.id, projectId);
                return { status: 'none', checkedAt: now };
            }

            const detail = `Server returned HTTP ${response.status}`;
            const state: McpServerAuthState = { status: 'error', detail, checkedAt: now };
            this.store.updateEntry(
                server.id,
                serverUrl,
                entry => ({
                    ...entry,
                    url: serverUrl,
                    status: 'error',
                    detail,
                    checkedAt: now,
                }),
                authOwnerKey
            );
            this.onAuthChanged?.(server.id, projectId);
            return state;
        } catch (error) {
            const detail = cleanSingleLineError(error, 'Could not reach the MCP server');
            const state: McpServerAuthState = { status: 'error', detail, checkedAt: now };
            this.store.updateEntry(
                server.id,
                serverUrl,
                entry => ({
                    ...entry,
                    url: serverUrl,
                    status: 'error',
                    detail,
                    checkedAt: now,
                }),
                authOwnerKey
            );
            this.onAuthChanged?.(server.id, projectId);
            return state;
        }
    }

    private async executeRefresh(
        serverId: string,
        normalizedUrl: string,
        authOwnerKey: string
    ): Promise<string | undefined> {
        const entry = this.store.get(serverId, normalizedUrl, authOwnerKey);
        if (!entry?.tokens?.refreshToken || !entry.client || !entry.authorizationServerUrl) {
            this.markExpired(serverId, normalizedUrl, entry, authOwnerKey);
            return undefined;
        }

        try {
            let metadata = this.asMetadataCache.get(entry.authorizationServerUrl);
            if (!metadata) {
                const info = await discoverOAuthServerInfo(normalizedUrl, {
                    ...(entry.resourceMetadataUrl && { resourceMetadataUrl: new URL(entry.resourceMetadataUrl) }),
                    fetchFn: this.fetchFn,
                }).catch(() => undefined);
                metadata = info?.authorizationServerMetadata;
                if (metadata) {
                    this.asMetadataCache.set(entry.authorizationServerUrl, metadata);
                }
            }

            const refreshed = await refreshAuthorization(entry.authorizationServerUrl, {
                metadata,
                clientInformation: toSdkClientInfo(entry.client),
                refreshToken: entry.tokens.refreshToken,
                ...(entry.resource && { resource: entry.resource }),
                fetchFn: this.fetchFn,
            });

            const now = Date.now();
            this.store.setEntry(
                serverId,
                normalizedUrl,
                {
                    ...entry,
                    status: 'authorized',
                    detail: undefined,
                    checkedAt: now,
                    tokens: {
                        accessToken: refreshed.access_token,
                        refreshToken: refreshed.refresh_token ?? entry.tokens.refreshToken,
                        tokenType: refreshed.token_type || entry.tokens.tokenType || 'Bearer',
                        ...(typeof refreshed.expires_in === 'number' && {
                            expiresAt: now + refreshed.expires_in * 1000,
                        }),
                        ...(refreshed.scope && { scope: refreshed.scope }),
                        ...(entry.tokens.issuer && { issuer: entry.tokens.issuer }),
                    },
                },
                authOwnerKey
            );
            return refreshed.access_token;
        } catch {
            this.markExpired(serverId, normalizedUrl, entry, authOwnerKey);
            return undefined;
        }
    }

    private markExpired(
        serverId: string,
        normalizedUrl: string,
        existing: StoredMcpAuth | undefined,
        authOwnerKey: string
    ): void {
        if (!existing) return;
        this.store.setEntry(
            serverId,
            normalizedUrl,
            {
                status: 'unauthorized',
                detail: 'Authorization expired; sign in again',
                checkedAt: Date.now(),
                ...(existing.resourceMetadataUrl && { resourceMetadataUrl: existing.resourceMetadataUrl }),
                ...(existing.authorizationServerUrl && { authorizationServerUrl: existing.authorizationServerUrl }),
                ...(existing.resource && { resource: existing.resource }),
                ...(existing.scope && { scope: existing.scope }),
                ...(existing.client && { client: existing.client }),
            },
            authOwnerKey
        );
        this.onAuthChanged?.(serverId);
    }

    private async probeChallenge(
        serverUrl: string,
        headers: Record<string, string> | undefined
    ): Promise<{ resourceMetadataUrl?: URL; scope?: string }> {
        try {
            const res = await this.sendInitialize(serverUrl, headers);
            await res.body?.cancel().catch(() => undefined);
            if (res.status === 401 || res.status === 403) {
                return extractWWWAuthenticateParams(res);
            }
        } catch {
            // Best-effort challenge probe; fall back to well-known discovery on serverUrl.
        }
        return {};
    }

    private probeKey(serverId: string, serverUrl: string, authOwnerKey: string): string {
        return JSON.stringify([authOwnerKey, serverId, normalizeMcpUrl(serverUrl)]);
    }

    private async sendInitialize(
        serverUrl: string,
        customHeaders: Record<string, string> | undefined,
        bearerToken?: string
    ): Promise<Response> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
        try {
            const headers: Record<string, string> = {
                ...stripAuthorizationHeader(customHeaders),
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                ...(bearerToken && { authorization: `Bearer ${bearerToken}` }),
            };
            return await this.fetchFn(serverUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 'clowdy-probe',
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-03-26',
                        capabilities: {},
                        clientInfo: { name: 'clowdy', version: '1.0.0' },
                    },
                }),
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timer);
        }
    }

    private hasInsufficientScope(response: Response): boolean {
        const params = extractWWWAuthenticateParams(response);
        return params.error === 'insufficient_scope' || Boolean(params.resourceMetadataUrl);
    }

    private pruneExpiredPending(): void {
        const now = Date.now();
        for (const [key, flow] of this.pending) {
            if (flow.expiresAt <= now) {
                this.pending.delete(key);
            }
        }
    }
}
