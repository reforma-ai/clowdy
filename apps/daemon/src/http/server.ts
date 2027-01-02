import {
    browserDesktopMessageSchema,
    DESKTOP_TABS_MAX_MESSAGE_BYTES,
    DESKTOP_TABS_PATH,
    DESKTOP_TABS_SUBPROTOCOL,
    desktopTabsMessageSchema,
    FS_VERSION_HEADER,
    INTERACTIVE_SOCKET_PATH,
    MAX_TERMINAL_INPUT_BYTES,
    PROTOCOL_HEADER,
    PROTOCOL_VERSION,
    tokenFromTerminalProtocols,
} from '@clowdy/protocol';

import { type ActorContext, actingFor, actorChatOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { CommandError, errorMessage, ForbiddenError, invalid, TooLargeError, unavailable } from '../errors';
import { forgetTreeReads } from '../git/state';
import { BodyTooLarge, declaredLength, JSON_BODY_LIMIT } from './body';
import { fsRoutes } from './fs-routes';
import { followFsWatchSocket, isFsWatchSocket, openFsWatchSocket } from './fs-watch-socket';
import { ALLOWED_HEADERS, isAllowedOrigin, isLoopbackHost, protocolMismatch, tokenMatches } from './guard';
import { InteractiveSession } from './interactive-session';
import { daemonInteractiveHost, openInteractiveSocket } from './interactive-socket';
import { bodyTooLarge, failure, forbidden, unauthorized } from './responses';
import { createRoutes, type Route } from './routes';
import { openTerminalStream, terminalRoutes, terminalSocket, terminalStreamId } from './terminals';
import { routeChangesTrees } from './treeWrites';

import type { Server, ServerWebSocket } from 'bun';
import type { BrowserConnection } from '../browser/broker';
import type { DesktopTabsConnection } from '../browser/desktop-tabs';
import type { Services } from '../commands';
import type { FsWatchSocketData } from './fs-watch-socket';
import type { InteractiveSocketData } from './interactive-socket';
import type { TerminalSocketData } from './terminals';

type SocketData =
    | TerminalSocketData
    | FsWatchSocketData
    | InteractiveSocketData
    | { browser: true }
    | { desktopTabs: DesktopTabsConnection | undefined };

export interface ServerOptions {
    services: Services;
    version: string;
    startedAt: number;
    heartbeatMs?: number;
    /** Stops the daemon after the response to `POST /v1/shutdown` went out. */
    shutdown(): void;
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
}: ServerOptions): Server<SocketData> & { dispatch(request: Request, actor?: ActorContext): Promise<Response> } {
    const { config } = services;
    const token = config.token;
    /** Requests an interactive socket made: no connection of their own, so no idle timeout to lift. */
    const socketRequests = new WeakSet<Request>();
    const requestActors = new WeakMap<Request, ActorContext>();
    const context = {
        services,
        version,
        startedAt,
        heartbeatMs,
        shutdown,
        keepOpen: (request: Request) => {
            if (!socketRequests.has(request)) server.timeout(request, 0);
        },
        actorOf: (request: Request) => requestActors.get(request) ?? LOCAL_OWNER_ACTOR,
    };
    const routes: Route[] = [...createRoutes(context), ...fsRoutes(context), ...terminalRoutes(context)];

    /** `authenticated` for in-process dispatch and interactive sockets that checked the bearer when they opened. */
    async function route(request: Request, authenticated = false): Promise<Response> {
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

        if (!match.open && !authenticated && !tokenMatches(request.headers.get('authorization'), token)) {
            return unauthorized();
        }

        if (match.localOnly && authenticated) {
            return forbidden('Client confirmation codes are available only on the enrolled machine');
        }

        // What the lists of worktrees kept of the trees (`forgetTreeReads`) is not good after a request that may change one: the list the person asks for next shows the change.
        const changes = routeChangesTrees(match.method, url.pathname);

        if (changes) forgetTreeReads();

        try {
            const params = (match.pattern.exec(url.pathname) ?? []).slice(1).map(decode);

            const actor = context.actorOf(request);

            return await actingFor(actor.owner, () => match.handle(request, url, params), actorChatOwner(actor));
        } catch (error) {
            if (error instanceof TooLargeError) {
                return failure(error.code, error.message, error.details, undefined, 413, error.messageDescriptor);
            }

            if (error instanceof ForbiddenError) {
                return failure(error.code, error.message, error.details, undefined, 403, error.messageDescriptor);
            }

            if (error instanceof BodyTooLarge) {
                return bodyTooLarge();
            }

            if (error instanceof CommandError) {
                return failure(error.code, error.message, error.details, undefined, undefined, error.messageDescriptor);
            }

            // The client went away and took its question back: nobody waits for the answer, and nothing failed.
            if (!request.signal.aborted) {
                if (/^\/v1\/sudo\/requests\/[^/]+\/answer$/.test(url.pathname)) {
                    console.error(`[clowdy] ${request.method} ${url.pathname} failed: ${errorMessage(error)}`);
                } else {
                    console.error(`[clowdy] ${request.method} ${url.pathname} failed:`, error);
                }
            }

            return failure('internal', 'The daemon failed to handle the request');
        } finally {
            if (changes) forgetTreeReads();
        }
    }

    /** `undefined` when the request became a WebSocket: Bun answers it then. */
    async function handle(request: Request, socketServer: Server<SocketData>): Promise<Response | undefined> {
        const origin = request.headers.get('origin');

        const host = request.headers.get('host');
        if (!isLoopbackHost(host)) {
            return forbidden('The request was not addressed to an allowed host');
        }

        if (origin !== null && !isAllowedOrigin(origin, config.corsOrigins)) {
            return forbidden('This origin is not allowed');
        }

        // A terminal's stream is a WebSocket, which a page opens without CORS and without headers: the token comes as a subprotocol, and the origin was checked above.
        const pathname = new URL(request.url).pathname;
        if (isFsWatchSocket(request, pathname))
            return openFsWatchSocket(request, socketServer as Server<FsWatchSocketData>, services, token, heartbeatMs);
        if (pathname === '/v1/browser/control' && request.method === 'GET') {
            if (origin !== null) return forbidden('Browser control requires a desktop connection');
            const offered = request.headers.get('sec-websocket-protocol');
            const offeredToken = tokenFromTerminalProtocols(offered);
            if (
                !tokenMatches(
                    offeredToken === undefined ? request.headers.get('authorization') : `Bearer ${offeredToken}`,
                    token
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
        if (pathname === DESKTOP_TABS_PATH && request.method === 'GET') {
            if (origin !== null) return forbidden('Desktop browser tabs require a desktop connection');
            const offered = request.headers.get('sec-websocket-protocol');
            const offeredToken = tokenFromTerminalProtocols(offered);
            if (
                !tokenMatches(
                    offeredToken === undefined ? request.headers.get('authorization') : `Bearer ${offeredToken}`,
                    token
                )
            )
                return unauthorized();
            if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
                return failure('invalid', 'Expected a WebSocket');
            const headers = offered?.split(',').some(part => part.trim() === DESKTOP_TABS_SUBPROTOCOL)
                ? { 'sec-websocket-protocol': DESKTOP_TABS_SUBPROTOCOL }
                : undefined;
            return socketServer.upgrade(request, { data: { desktopTabs: undefined }, headers })
                ? undefined
                : failure('internal', 'The connection could not be upgraded');
        }
        if (pathname === INTERACTIVE_SOCKET_PATH && request.method === 'GET')
            return openInteractiveSocket(
                request,
                socketServer as Server<InteractiveSocketData>,
                token,
                interactiveSockets.size
            );
        const streamId = terminalStreamId(request, pathname);

        if (streamId !== undefined) {
            return openTerminalStream(
                request,
                socketServer as Server<TerminalSocketData>,
                services.terminals,
                token,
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

        let response: Response;

        if (protocolMismatch(request.headers.get(PROTOCOL_HEADER))) {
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
    const interactiveSockets = new Set<ServerWebSocket<SocketData>>();
    const interactiveHost = daemonInteractiveHost(services.store, request => {
        socketRequests.add(request);
        return route(request, true);
    });
    const server: Server<SocketData> = Bun.serve<SocketData>({
        hostname: '127.0.0.1',
        port: config.port,
        // Bun applies one limit to every route; the biggest body any of them takes (an upload) is what it may let in.
        maxRequestBodySize: Math.max(JSON_BODY_LIMIT, ...routes.map(candidate => candidate.maxBody ?? 0)),
        fetch: (request, socketServer) => handle(request, socketServer),
        websocket: {
            idleTimeout: 120,
            sendPings: true,
            maxPayloadLength: 4 * 1024 * 1024 + 32768,
            open(socket) {
                if ('interactive' in socket.data) {
                    const session = new InteractiveSession(
                        {
                            send: text => socket.send(text),
                            bufferedAmount: () => socket.getBufferedAmount(),
                            close: (code, reason) => socket.close(code, reason),
                        },
                        interactiveHost,
                        undefined,
                        'local-loopback'
                    );
                    socket.data.interactive = session;
                    interactiveSockets.add(socket);
                    session.open();
                    return;
                }
                if ('terminalId' in socket.data) return terminal.open?.(socket as ServerWebSocket<TerminalSocketData>);
                if ('fsWatch' in socket.data) {
                    void followFsWatchSocket(socket as ServerWebSocket<FsWatchSocketData>);
                    return;
                }
                if ('desktopTabs' in socket.data) {
                    const connection: DesktopTabsConnection = {
                        send: text => {
                            const sent = socket.send(text);
                            if (sent === 0 || sent < -1) throw unavailable('The Clowdy app disconnected');
                        },
                        close: (code = 1001, reason = 'Desktop tabs connection replaced') => socket.close(code, reason),
                    };
                    socket.data.desktopTabs = connection;
                    services.desktopTabs?.connect(connection);
                    return;
                }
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
                if ('interactive' in socket.data) return socket.data.interactive?.message(message);
                if ('fsWatch' in socket.data) return socket.close(1008, 'File watch is read only');
                if ('terminalId' in socket.data) {
                    if (
                        (typeof message === 'string' ? Buffer.byteLength(message) : message.byteLength) >
                        MAX_TERMINAL_INPUT_BYTES + 1024
                    )
                        return socket.close(1009, 'Message too large');
                    return terminal.message?.(socket as ServerWebSocket<TerminalSocketData>, message);
                }
                if ('desktopTabs' in socket.data) {
                    const connection = socket.data.desktopTabs;
                    if (!connection || typeof message !== 'string')
                        return socket.close(1008, 'Invalid desktop tabs message');
                    if (Buffer.byteLength(message) > DESKTOP_TABS_MAX_MESSAGE_BYTES)
                        return socket.close(1009, 'Message too large');
                    let raw: unknown;
                    try {
                        raw = JSON.parse(message);
                    } catch {
                        return socket.close(1008, 'Invalid desktop tabs message');
                    }
                    const parsed = desktopTabsMessageSchema.safeParse(raw);
                    if (!parsed.success) return socket.close(1008, 'Invalid desktop tabs message');
                    services.desktopTabs?.receive(connection, parsed.data);
                    return;
                }
                const connection = browsers.get(socket);
                if (!connection || typeof message !== 'string') return socket.close(1008, 'Invalid browser message');
                try {
                    const data = browserDesktopMessageSchema.safeParse(JSON.parse(message));
                    if (!data.success) return socket.close(1008, 'Invalid browser message');
                    if (data.data.type === 'hello') services.browser.hello(connection, data.data);
                    else if (data.data.type === 'native-computer-result')
                        services.browser.nativeReply(connection, data.data.actionId, data.data.result, data.data.error);
                    else if (data.data.type === 'state')
                        services.browser.state(connection, data.data.leaseId, data.data.state);
                    else {
                        const { leaseId, actionId, result, error } = data.data;
                        services.browser.reply(connection, leaseId, actionId, result, error);
                    }
                } catch {
                    socket.close(1008, 'Invalid browser message');
                }
            },
            drain(socket) {
                if ('interactive' in socket.data) return socket.data.interactive?.drain();
                if ('terminalId' in socket.data) terminal.drain?.(socket as ServerWebSocket<TerminalSocketData>);
            },
            close(socket, code, reason) {
                if ('interactive' in socket.data) {
                    interactiveSockets.delete(socket);
                    socket.data.interactive?.closedBySocket();
                    return;
                }
                if ('fsWatch' in socket.data) {
                    void socket.data.fsWatch.cancel().catch(() => undefined);
                    return;
                }
                if ('terminalId' in socket.data)
                    terminal.close?.(socket as ServerWebSocket<TerminalSocketData>, code, reason);
                else if ('desktopTabs' in socket.data) {
                    const connection = socket.data.desktopTabs;
                    socket.data.desktopTabs = undefined;
                    if (connection) services.desktopTabs?.disconnect(connection);
                } else {
                    const connection = browsers.get(socket);
                    if (connection) services.browser.disconnect(connection);
                    browsers.delete(socket);
                }
            },
        },
    });

    return Object.assign(server, {
        dispatch(request: Request, actor: ActorContext = LOCAL_OWNER_ACTOR): Promise<Response> {
            socketRequests.add(request);
            requestActors.set(request, actor);
            return route(request, true);
        },
    });
}
