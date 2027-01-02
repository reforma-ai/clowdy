import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
    BACKEND_PROTOCOL_VERSION,
    INTERACTIVE_SUBPROTOCOL,
    MAX_ATTACHMENT_BYTES,
    MAX_INTEGRATION_EVENT_BYTES,
    MAX_ORGANIZATION_ROLES_BYTES,
    PROTOCOL_VERSION,
    TERMINAL_SUBPROTOCOL,
} from '@clowdy/protocol';
import { HOSTED_BROWSER_STREAM_REST, HOSTED_BROWSER_STREAM_SUBPROTOCOL } from '@clowdy/protocol/hostedBrowserStream';

import { isLoopbackHost } from '../../http/guard';
import { BackendError } from '../errors';
import { MAX_SPACE_ICON_BYTES } from '../store/spaceIcons';
import { AUTH_RATE_WINDOW_MS } from './rateLimit';
import { MAX_IMPORT_JSON_BODY, MAX_JSON_BODY } from './validation';

export const STATUS = {
    unauthorized: 401,
    forbidden: 403,
    invalid: 400,
    not_found: 404,
    conflict: 409,
    rate_limited: 429,
    too_large: 413,
} as const;

export const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
export const FS_WATCH_SUBPROTOCOL = 'clowdy.fs-watch.v1';

const GZIP_MIN_BYTES = 1024;
const FORWARDED_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip'];

export function isLoopbackAddress(address: string | undefined): boolean {
    if (!address) return false;
    const peer = address.replace(/%.*$/, '').toLowerCase();
    return peer === '::1' || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/.test(peer);
}

/**
 * A socket peer on this host: loopback, or one of the host's own addresses. The admin CLI reaches a TLS backend by the public name in
 * `endpoint.json`, which the host connects to from its own address, not from 127.0.0.1; a remote peer cannot present either.
 */
export function isLocalPeer(address: string | undefined, interfaces = networkInterfaces()): boolean {
    if (!address) return false;
    if (isLoopbackAddress(address)) return true;
    const peer = address.replace(/%.*$/, '').toLowerCase();
    const bare = peer.replace(/^::ffff:/, '');
    return Object.values(interfaces).some(list =>
        list?.some(entry => entry.address.toLowerCase() === peer || entry.address.toLowerCase() === bare)
    );
}

export const hasForwardedHeaders = (request: Request): boolean =>
    FORWARDED_HEADERS.some(name => request.headers.has(name));

export function forwardedClientIp(request: Request): string | undefined {
    const header = request.headers.get('x-forwarded-for');
    if (!header) return undefined;
    const parts = header.split(',');
    for (let i = parts.length - 1; i >= 0; i--) {
        const candidate = parts[i]!.trim();
        if (isIP(candidate)) return candidate;
    }
    return undefined;
}

export function peerAddress(request: Request, socketIp: string | undefined, trustProxy: boolean): string {
    if (trustProxy && isLoopbackAddress(socketIp)) {
        return forwardedClientIp(request) ?? socketIp ?? 'unknown';
    }
    return socketIp ?? 'unknown';
}

/**
 * What a peer is counted under: its IPv4 address, or the /64 network of an IPv6 one, since a single client may use any
 * address of its /64.
 */
export function ratePeer(address: string): string {
    const bare = address.replace(/%.*$/, '').toLowerCase();
    const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(bare)?.[1];
    if (mapped) return mapped;
    if (isIP(bare) !== 6) return bare;
    const [head = '', tail] = bare.split('::');
    const groups = head ? head.split(':') : [];
    if (tail !== undefined) {
        const rest = tail ? tail.split(':') : [];
        // A trailing dotted IPv4 part stands for two groups.
        const restLength = rest.length + (rest.at(-1)?.includes('.') ? 1 : 0);
        groups.push(...Array<string>(Math.max(0, 8 - groups.length - restLength)).fill('0'), ...rest);
    }
    return `${groups
        .slice(0, 4)
        .map(group => Number.parseInt(group, 16).toString(16))
        .join(':')}::/64`;
}

/** The /48 around an IPv6 `ratePeer`: one customer may hold as much. An IPv4 peer has none. */
export function rateNetwork(peer: string): string | undefined {
    return peer.endsWith('::/64') ? `${peer.split(':').slice(0, 3).join(':')}::/48` : undefined;
}

export function createHostChecker(hostname: string, allowedHosts: string[]): (host: string | null) => boolean {
    const hosts = new Set(
        [...allowedHosts, ...(LOOPBACK.has(hostname) ? [] : [hostname])].map(host => host.toLowerCase())
    );
    return (host: string | null) => {
        if (isLoopbackHost(host)) return true;
        if (!host) return false;
        const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '');
        return hosts.has(name.toLowerCase());
    };
}

export function originAllowed(
    request: Request,
    url: URL,
    options: { browserEnabled: boolean; trustedProxy: boolean; configuredOrigin?: string }
): boolean {
    const suppliedOrigin = request.headers.get('origin');
    if (suppliedOrigin === null) return true;
    const forwardedProto = options.trustedProxy
        ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
        : undefined;
    const protocol = forwardedProto === 'https' ? 'https:' : url.protocol;
    const expectedOrigin = `${protocol}//${url.host}`;
    return !(
        !options.browserEnabled ||
        !url.pathname.startsWith('/v1/') ||
        request.headers.get('host') !== url.host ||
        suppliedOrigin !== expectedOrigin ||
        (options.configuredOrigin && suppliedOrigin !== options.configuredOrigin) ||
        request.headers.get('sec-fetch-site') === 'cross-site'
    );
}

export function expectedBrowserWs(pathname: string): { subprotocol: string; queryProtocol: number } | undefined {
    if (pathname === '/v1/interactive')
        return { subprotocol: INTERACTIVE_SUBPROTOCOL, queryProtocol: BACKEND_PROTOCOL_VERSION };
    const match = /^\/v1\/machines\/[^/]+\/daemon\/v1\/(.+)$/.exec(pathname);
    if (!match) return undefined;
    const rest = match[1]!;
    if (rest === 'interactive') return { subprotocol: INTERACTIVE_SUBPROTOCOL, queryProtocol: PROTOCOL_VERSION };
    if (/^terminals\/[^/]+\/stream$/.test(rest))
        return { subprotocol: TERMINAL_SUBPROTOCOL, queryProtocol: PROTOCOL_VERSION };
    if (/^projects\/[^/]+\/fs\/watch-socket$/.test(rest))
        return { subprotocol: FS_WATCH_SUBPROTOCOL, queryProtocol: PROTOCOL_VERSION };
    if (HOSTED_BROWSER_STREAM_REST.test(rest))
        return { subprotocol: HOSTED_BROWSER_STREAM_SUBPROTOCOL, queryProtocol: PROTOCOL_VERSION };
    return undefined;
}

export function browserWsProtocolOk(
    request: Request,
    url: URL,
    options: {
        isWsUpgrade: boolean;
        suppliedOrigin: string | null;
        offeredProtocols: string[];
        expectedWs: { subprotocol: string; queryProtocol: number } | undefined;
    }
): boolean {
    const protocolHeader = request.headers.get('x-clowdy-backend-protocol');
    const expectedSubprotocol = options.expectedWs?.subprotocol;
    const hasExpectedSubprotocol =
        expectedSubprotocol !== undefined && options.offeredProtocols.includes(expectedSubprotocol);
    const queryProtocol = url.searchParams.get('protocol');
    return (
        options.isWsUpgrade &&
        options.suppliedOrigin !== null &&
        protocolHeader === null &&
        options.expectedWs !== undefined &&
        (queryProtocol === null || queryProtocol === String(options.expectedWs.queryProtocol)) &&
        (queryProtocol === String(options.expectedWs.queryProtocol) || hasExpectedSubprotocol)
    );
}

/** Space imports and memory imports (up to `MEMORY_LIMITS.notes` full notes) carry more than an ordinary request. */
export const isSpaceImportRoute = (method: string, pathname: string): boolean =>
    method === 'POST' && /^\/v1\/(?:spaces\/[^/]+\/(?:memory\/)?|memory\/)import$/.test(pathname);

const isTaskAttachmentUploadRoute = (method: string, pathname: string): boolean =>
    method === 'POST' && /^\/v1\/spaces\/[^/]+\/tasks\/[^/]+\/attachments$/.test(pathname);

/** A whole list of roles with their instructions, which is checked against its own limit when it is saved. */
const isRolesRoute = (method: string, pathname: string): boolean =>
    (method === 'PUT' && /^\/v1\/organizations\/[^/]+\/roles$/.test(pathname)) ||
    (method === 'POST' && pathname === '/v1/roles/import');

const isIconUploadRoute = (method: string, pathname: string): boolean =>
    method === 'PUT' && /^\/v1\/(?:spaces|organizations)\/[^/]+\/icon$/.test(pathname);

export const isLargeBodyRoute = (method: string, pathname: string): boolean =>
    /^\/v1\/machines\/[^/]+\/(?:spaces\/[^/]+\/automations\/)?daemon\/v1\//.test(pathname) ||
    (method === 'POST' && /^\/v1\/machines\/[^/]+\/spaces\/[^/]+\/ensure$/.test(pathname));

export const INTEGRATION_EVENTS_ROUTE = /^\/v1\/integrations\/([^/]+)\/events$/;

export function bodyLimitForRoute(method: string, pathname: string): number {
    if (isSpaceImportRoute(method, pathname)) return MAX_IMPORT_JSON_BODY;
    if (isTaskAttachmentUploadRoute(method, pathname)) return MAX_ATTACHMENT_BYTES;
    if (isIconUploadRoute(method, pathname)) return MAX_SPACE_ICON_BYTES;
    if (INTEGRATION_EVENTS_ROUTE.test(pathname)) return MAX_INTEGRATION_EVENT_BYTES;
    if (isRolesRoute(method, pathname)) return MAX_ORGANIZATION_ROLES_BYTES + 1024;
    return MAX_JSON_BODY;
}

export const isCredentialRateLimitedRoute = (method: string, pathname: string): boolean =>
    (method === 'POST' &&
        (pathname.startsWith('/auth/') ||
            pathname === '/v1/pair' ||
            pathname === '/v1/pairings' ||
            pathname === '/v1/controller-pairings/redeem' ||
            /^\/v1\/users(?:\/[^/]+\/(?:credentials|setup))?$/.test(pathname))) ||
    // A provider callback spends a one-time state and calls the provider: counted per peer as well.
    /^\/auth\/social\/[^/]+\/callback$/.test(pathname);

export function acceptsGzip(request: Request): boolean {
    const header = request.headers.get('accept-encoding');
    if (!header) return false;
    let gzipQ: number | undefined;
    let starQ: number | undefined;
    for (const part of header.split(',')) {
        const [rawCoding, ...params] = part.split(';');
        const coding = rawCoding?.trim().toLowerCase();
        if (!coding) continue;
        let q = 1;
        for (const param of params) {
            const [key, value] = param.split('=');
            if (key?.trim().toLowerCase() === 'q' && value !== undefined) {
                const parsed = Number(value.trim());
                if (Number.isFinite(parsed)) q = parsed;
            }
        }
        if (coding === 'gzip' || coding === 'x-gzip') {
            gzipQ = Math.max(gzipQ ?? 0, q);
        } else if (coding === '*') {
            starQ = q;
        }
    }
    return (gzipQ ?? starQ ?? 0) > 0;
}

export function jsonResponse(request: Request, data: unknown, init?: ResponseInit): Response {
    const json = JSON.stringify(data);
    if (json === undefined) {
        return new Response(null, { status: init?.status ?? 200, headers: init?.headers });
    }
    const headers = new Headers(init?.headers);
    headers.set('content-type', 'application/json; charset=utf-8');
    const raw = Buffer.from(json, 'utf8');
    if (raw.byteLength >= GZIP_MIN_BYTES) {
        if (!headers.get('vary')?.toLowerCase().includes('accept-encoding')) headers.append('vary', 'Accept-Encoding');
        if (acceptsGzip(request)) {
            const compressed = Bun.gzipSync(raw);
            headers.set('content-encoding', 'gzip');
            return new Response(compressed, { status: init?.status ?? 200, headers });
        }
    }
    return new Response(raw, { status: init?.status ?? 200, headers });
}

export function errorResponse(error: unknown): Response {
    if (error instanceof BackendError) {
        return Response.json(
            {
                ...error.fields,
                error: error.code,
                ...(error.detail && { message: error.detail }),
                ...(error.messageDescriptor && { messageDescriptor: error.messageDescriptor }),
            },
            {
                status: STATUS[error.code],
                ...(error.code === 'rate_limited' && {
                    headers: { 'retry-after': String(AUTH_RATE_WINDOW_MS / 1000) },
                }),
            }
        );
    }
    console.error('Backend request failed', error instanceof Error ? error.name : 'unknown');
    return Response.json({ error: 'internal' }, { status: 500 });
}
