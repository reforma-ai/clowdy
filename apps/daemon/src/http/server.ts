import {
    FS_VERSION_HEADER,
    MAX_TERMINAL_INPUT_BYTES,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    tokenFromTerminalProtocols,
} from '@clowdy/protocol';

import { CommandError, invalid, TooLargeError } from '../errors';
import { BodyTooLarge, declaredLength, JSON_BODY_LIMIT } from './body';
import { fsRoutes } from './fs-routes';
import { ALLOWED_HEADERS, isAllowedOrigin, isLoopbackHost, protocolMismatch, tokenMatches } from './guard';
import { remoteBrowserStreams } from './remoteBrowserStream';
import { bodyTooLarge, failure, forbidden, unauthorized } from './responses';
import { createRoutes } from './routes';
import { openTerminalStream, terminalRoutes, terminalSocket, terminalStreamId } from './terminals';

import type { Server, ServerWebSocket } from 'bun';
import type { BrowserConnection } from '../browser/broker';
import type { Services } from '../commands';
import type { BrowserOwnerSocketData, BrowserStreamSocketData } from './remoteBrowserStream';
import type { TerminalSocketData } from './terminals';

type SocketData = TerminalSocketData | { browser: true } | BrowserOwnerSocketData | BrowserStreamSocketData;

export interface ServerOptions {
    services: Services;
    version: string;
    startedAt: number;
    heartbeatMs?: number;
    /** Stops the daemon after the response to `POST /v1/shutdown` went out. */
    shutdown(): void;
    direct?: { host: string; port: number };
}

function decode(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        throw invalid('The path contains a malformed escape sequence');
    }
}

/** Binds 127.0.0.1 only; `port` 0 picks a free port. */
export function startServer({
    services,
    version,
    startedAt,
    heartbeatMs,
    shutdown,
    direct,
}: ServerOptions): Server<SocketData> {
    const { config } = services;
    const context = {
        services,
        version,
        startedAt,
        heartbeatMs,
        shutdown,
        keepOpen: (request: Request) => server.timeout(request, 0),
    };
    const routes = [...createRoutes(context), ...fsRoutes(context), ...terminalRoutes(context)];
    const remoteStreams = remoteBrowserStreams();

    async function route(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const candidates = routes.filter(candidate => candidate.pattern.test(url.pathname));

        // Bun's own limit is the largest of any route (an upload's), so the smaller ones are kept here: a body a route does not
        // read stays unread, and one it reads is cut off by the route (`readText`) when no length was declared.
        if (
            declaredLength(request) > Math.max(JSON_BODY_LIMIT, ...candidates.map(candidate => candidate.maxBody ?? 0))
        ) {
            return bodyTooLarge();
        }

        if (candidates.length === 0) {
            return failure('not_found', `No route ${url.pathname}`);
        }

        const match = candidates.find(candidate => candidate.method === request.method);

        if (!match) {
            return new Response(null, {
                status: 405,
                headers: { allow: candidates.map(candidate => candidate.method).join(', ') },
            });
        }

        if ((!match.open || direct) && !tokenMatches(request.headers.get('authorization'), config.token)) {
            return unauthorized();
        }

        try {
            const params = (match.pattern.exec(url.pathname) ?? []).slice(1).map(decode);

            return await match.handle(request, url, params);
        } catch (error) {
            if (error instanceof TooLargeError) {
                return failure(error.code, error.message, error.details, undefined, 413);
            }

            if (error instanceof BodyTooLarge) {
                return bodyTooLarge();
            }

            if (error instanceof CommandError) {
                return failure(error.code, error.message, error.details);
            }

            console.error(`[clowdy] ${request.method} ${url.pathname} failed:`, error);

            return failure('internal', 'The daemon failed to handle the request');
        }
    }

    /** `undefined` when the request became a WebSocket: Bun answers it then. */
    async function handle(request: Request, socketServer: Server<SocketData>): Promise<Response | undefined> {
        const origin = request.headers.get('origin');

        const host = request.headers.get('host');
        const directHost = direct && (direct.host.includes(':') ? `[${direct.host}]` : direct.host);
        if (!isLoopbackHost(host) && (!direct || (host !== `${directHost}:${direct.port}` && host !== directHost))) {
            return forbidden('The request was not addressed to an allowed host');
        }

        if (origin !== null && !isAllowedOrigin(origin, config.corsOrigins)) {
            return forbidden('This origin is not allowed');
        }

        // A terminal's stream is a WebSocket, which a page opens without CORS and without headers: the token comes as a subprotocol, and the origin was checked above.
        const pathname = new URL(request.url).pathname;
        if (pathname === '/v1/remote-browser-owner') {
            return remoteStreams.openOwner(
                request,
                socketServer as Server<BrowserOwnerSocketData>,
                config.token,
                !!direct
            );
        }
        if (pathname === '/v1/remote-browser-stream') {
            return remoteStreams.open(request, socketServer as Server<BrowserStreamSocketData>, config.token, !!direct);
        }
        if (pathname === '/v1/browser/control' && request.method === 'GET') {
            if (origin !== null) return forbidden('Browser control requires a desktop connection');
            const offered = request.headers.get('sec-websocket-protocol');
            const token = tokenFromTerminalProtocols(offered);
            if (
                !tokenMatches(
                    token === undefined ? request.headers.get('authorization') : `Bearer ${token}`,
                    config.token
                )
            )
                return unauthorized();
            if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
                return failure('invalid', 'Expected a WebSocket');
            const headers = offered?.split(',').some(part => part.trim() === 'clowdy.browser.v1')
                ? { 'sec-websocket-protocol': 'clowdy.browser.v1' }
                : undefined;
            return socketServer.upgrade(request, { data: { browser: true }, headers })
                ? undefined
                : failure('internal', 'The connection could not be upgraded');
        }
        const streamId = terminalStreamId(request, pathname);

        if (streamId !== undefined) {
            return openTerminalStream(
                request,
                socketServer as Server<TerminalSocketData>,
                services.terminals,
                config.token,
                streamId
            );
        }

        // The version of a file is a header a page may read only when it is exposed.
        const cors: Record<string, string> =
            origin === null
                ? {}
                : {
                      'access-control-allow-origin': origin,
                      'access-control-expose-headers': FS_VERSION_HEADER,
                      vary: 'Origin',
                  };

        if (request.method === 'OPTIONS') {
            return new Response(null, {
                status: 204,
                headers: {
                    ...cors,
                    'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
                    'access-control-allow-headers': ALLOWED_HEADERS,
                    'access-control-max-age': '600',
                },
            });
        }

        // The direct listener is reachable off the machine. Until the bearer is present it answers nothing else, not the
        // protocol it speaks and not whether a path exists. A browser preflight carries no bearer and was answered above.
        let response: Response;

        if (direct && !tokenMatches(request.headers.get('authorization'), config.token)) {
            response = unauthorized();
        } else if (protocolMismatch(request.headers.get(PROTOCOL_HEADER))) {
            response = failure('invalid', `This daemon speaks protocol major ${PROTOCOL_VERSION}`, {
                supported: PROTOCOL_VERSION,
            });
        } else {
            response = await route(request);
        }

        for (const [name, value] of Object.entries(cors)) {
            response.headers.set(name, value);
        }

        return response;
    }

    const terminal = terminalSocket(services.terminals);
    const browsers = new WeakMap<ServerWebSocket<SocketData>, BrowserConnection>();
    const server: Server<SocketData> = Bun.serve<SocketData>({
        hostname: direct?.host ?? '127.0.0.1',
        port: direct?.port ?? config.port,
        // Bun applies one limit to every route; the biggest body any of them takes (an upload) is what it may let in.
        maxRequestBodySize: Math.max(JSON_BODY_LIMIT, ...routes.map(candidate => candidate.maxBody ?? 0)),
        fetch: (request, socketServer) => handle(request, socketServer),
        websocket: {
            idleTimeout: 120,
            sendPings: true,
            maxPayloadLength: 4 * 1024 * 1024 + 32768,
            open(socket) {
                if ('environmentId' in socket.data)
                    return remoteStreams.ownerHandler.open?.(socket as ServerWebSocket<BrowserOwnerSocketData>);
                if ('session' in socket.data)
                    return remoteStreams.handler.open?.(socket as ServerWebSocket<BrowserStreamSocketData>);
                if ('terminalId' in socket.data) return terminal.open?.(socket as ServerWebSocket<TerminalSocketData>);
                const connection: BrowserConnection = {
                    send: message => {
                        if (socket.send(JSON.stringify(message)) <= 0)
                            throw new Error('Browser connection unavailable');
                    },
                    close: () => socket.close(1001, 'Browser connection replaced'),
                };
                browsers.set(socket, connection);
                services.browser.connect(connection);
            },
            message(socket, message) {
                if ('environmentId' in socket.data) {
                    if ((typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength) > 1024)
                        return socket.close(1009, 'Message too large');
                    return remoteStreams.ownerHandler.message?.(
                        socket as ServerWebSocket<BrowserOwnerSocketData>,
                        message
                    );
                }
                if ('session' in socket.data) {
                    if ((typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength) > 16384)
                        return socket.close(1009, 'Message too large');
                    return remoteStreams.handler.message?.(socket as ServerWebSocket<BrowserStreamSocketData>, message);
                }
                if ('terminalId' in socket.data) {
                    if (
                        (typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength) >
                        MAX_TERMINAL_INPUT_BYTES + 1024
                    )
                        return socket.close(1009, 'Message too large');
                    return terminal.message?.(socket as ServerWebSocket<TerminalSocketData>, message);
                }
                const connection = browsers.get(socket);
                if (!connection || typeof message !== 'string') return socket.close(1008, 'Invalid browser message');
                try {
                    const data = JSON.parse(message);
                    if (data && data.type === 'takeover' && typeof data.leaseId === 'string')
                        services.browser.takeover(connection, data.leaseId);
                    else if (
                        data &&
                        data.type === 'result' &&
                        typeof data.leaseId === 'string' &&
                        typeof data.actionId === 'string' &&
                        (data.error === undefined || (typeof data.error === 'string' && data.error.length <= 2048))
                    )
                        services.browser.reply(connection, data.leaseId, data.actionId, data.result, data.error);
                    else socket.close(1008, 'Invalid browser message');
                } catch {
                    socket.close(1008, 'Invalid browser message');
                }
            },
            drain(socket) {
                if ('session' in socket.data)
                    return remoteStreams.handler.drain?.(socket as ServerWebSocket<BrowserStreamSocketData>);
                if ('terminalId' in socket.data) terminal.drain?.(socket as ServerWebSocket<TerminalSocketData>);
            },
            close(socket, code, reason) {
                if ('environmentId' in socket.data)
                    return remoteStreams.ownerHandler.close?.(
                        socket as ServerWebSocket<BrowserOwnerSocketData>,
                        code,
                        reason
                    );
                if ('session' in socket.data)
                    return remoteStreams.handler.close?.(
                        socket as ServerWebSocket<BrowserStreamSocketData>,
                        code,
                        reason
                    );
                if ('terminalId' in socket.data)
                    terminal.close?.(socket as ServerWebSocket<TerminalSocketData>, code, reason);
                else {
                    const connection = browsers.get(socket);
                    if (connection) services.browser.disconnect(connection);
                    browsers.delete(socket);
                }
            },
        },
    });

    return server;
}
