import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { normalizeMcpUrl } from './authStore';

import type { McpServerConfig } from '@clowdy/protocol';
import type { Server } from 'bun';
import type { McpOAuthManager } from './oauth';

interface ProxyRoute {
    authOwnerKey: string;
    routeId: string;
    serverId: string;
    targetUrl: string;
    headers: Record<string, string>;
}

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
    'host',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'content-length',
    'authorization',
]);

const STRIPPED_RESPONSE_HEADERS = new Set([
    'connection',
    'keep-alive',
    'transfer-encoding',
    'content-length',
    'content-encoding',
]);

function constantTimeEquals(a: string, b: string): boolean {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length) return false;
    return timingSafeEqual(bufA, bufB);
}

function routeKeyFor(
    serverId: string,
    targetUrl: string,
    headers: Record<string, string>,
    authOwnerKey: string,
    routeSecret: Buffer
): string {
    const hash = createHmac('sha256', routeSecret)
        .update(JSON.stringify([authOwnerKey, serverId, targetUrl, Object.entries(headers).sort()]))
        .digest('base64url')
        .slice(0, 22);
    return hash;
}

/**
 * Per-daemon loopback HTTP reverse-proxy for OAuth-backed MCP servers.
 * ACP agent processes connect to `http://127.0.0.1:<port>/mcp/<token>/<routeId>`, while this proxy
 * attaches and transparently refreshes `Authorization: Bearer <token>` on every upstream request.
 */
export class McpProxy {
    private readonly secret = randomBytes(24).toString('hex');
    private readonly routeSecret = randomBytes(32);
    private readonly routes = new Map<string, ProxyRoute>();
    private server?: Server<undefined>;

    constructor(
        private readonly oauth: McpOAuthManager,
        private readonly fetchFn: typeof fetch = fetch
    ) {}

    get port(): number | undefined {
        return this.server?.port;
    }

    /** Registers or returns the local proxy URL for an OAuth-authorized HTTP MCP server. */
    proxyServer(server: McpServerConfig, authOwnerKey = 'owner'): McpServerConfig {
        if (server.transport !== 'http' || !server.url) return server;
        const targetUrl = normalizeMcpUrl(server.url);
        const customHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(server.headers ?? {})) {
            if (key.toLowerCase() !== 'authorization') {
                customHeaders[key] = value;
            }
        }

        const port = this.ensureListening();
        const routeId = routeKeyFor(server.id, targetUrl, customHeaders, authOwnerKey, this.routeSecret);
        this.routes.set(routeId, {
            authOwnerKey,
            routeId,
            serverId: server.id,
            targetUrl,
            headers: customHeaders,
        });

        return {
            ...server,
            url: `http://127.0.0.1:${port}/mcp/${this.secret}/${routeId}`,
            headers: undefined,
        };
    }

    stop(): void {
        this.routes.clear();
        if (this.server) {
            this.server.stop(true);
            this.server = undefined;
        }
    }

    private ensureListening(): number {
        if (this.server) return this.server.port!;
        this.server = Bun.serve({
            hostname: '127.0.0.1',
            port: 0,
            idleTimeout: 0,
            fetch: request => this.handle(request),
        });
        return this.server.port!;
    }

    private async handle(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const parts = url.pathname.split('/').filter(Boolean);
        // Expected: /mcp/<secret>/<routeId>
        if (parts.length !== 3 || parts[0] !== 'mcp' || !constantTimeEquals(parts[1]!, this.secret)) {
            return new Response('Not found', { status: 404 });
        }

        const route = this.routes.get(parts[2]!);
        if (!route) {
            return new Response('Unknown MCP proxy route', { status: 404 });
        }

        const token = await this.oauth.getAccessToken(route.serverId, route.targetUrl, route.authOwnerKey);
        if (!token) {
            return Response.json(
                {
                    jsonrpc: '2.0',
                    error: {
                        code: -32001,
                        message: 'Authentication required. Please sign in in Clowdy Settings > MCPs.',
                    },
                    id: null,
                },
                { status: 401 }
            );
        }

        const target = new URL(route.targetUrl);
        url.searchParams.forEach((value, key) => target.searchParams.append(key, value));
        const upstreamUrl = target.href;
        const canBufferRetry = request.method === 'POST' || request.method === 'DELETE' || request.method === 'PUT';
        const bodyBytes = canBufferRetry && request.body ? await request.arrayBuffer() : undefined;

        let upstream = await this.forward(upstreamUrl, request, route.headers, token, bodyBytes);
        if (upstream.status === 401) {
            const refreshed = await this.oauth.refreshAccessToken(
                route.serverId,
                route.targetUrl,
                token,
                route.authOwnerKey
            );
            if (refreshed) {
                await upstream.body?.cancel().catch(() => undefined);
                upstream = await this.forward(upstreamUrl, request, route.headers, refreshed, bodyBytes);
            }
        }

        const responseHeaders = new Headers();
        upstream.headers.forEach((value, key) => {
            if (!STRIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
                responseHeaders.append(key, value);
            }
        });

        return new Response(upstream.body, {
            status: upstream.status,
            statusText: upstream.statusText,
            headers: responseHeaders,
        });
    }

    private forward(
        upstreamUrl: string,
        request: Request,
        customHeaders: Record<string, string>,
        accessToken: string,
        bodyBytes: ArrayBuffer | undefined
    ): Promise<Response> {
        const headers = new Headers();
        request.headers.forEach((value, key) => {
            if (!HOP_BY_HOP_REQUEST_HEADERS.has(key.toLowerCase())) {
                headers.set(key, value);
            }
        });
        for (const [key, value] of Object.entries(customHeaders)) {
            headers.set(key, value);
        }
        headers.set('authorization', `Bearer ${accessToken}`);

        return this.fetchFn(upstreamUrl, {
            method: request.method,
            headers,
            ...(bodyBytes !== undefined
                ? { body: bodyBytes }
                : request.method !== 'GET' && request.method !== 'HEAD' && request.body
                  ? { body: request.body }
                  : {}),
        });
    }
}
