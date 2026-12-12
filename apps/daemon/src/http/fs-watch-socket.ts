import { tokenFromTerminalProtocols } from '@clowdy/protocol';

import { type ActorContext, assertProjectAccess, LOCAL_OWNER_ACTOR } from '../actor';
import { resolvePlace } from '../domain/places';
import { requireProject } from '../domain/projects';
import { CommandError } from '../errors';
import { tokenMatches } from './guard';
import { failure, unauthorized } from './responses';

import type { Server, ServerWebSocket } from 'bun';
import type { Services } from '../commands';

const PROTOCOL = 'clowdy.fs-watch.v1';
const HIGH_WATER_BYTES = 1024 * 1024;
const ROUTE = /^\/v1\/projects\/([^/]+)\/fs\/watch-socket$/;

export interface FsWatchSocketData {
    fsWatch: ReadableStreamDefaultReader<Uint8Array>;
}

export function isFsWatchSocket(request: Request, pathname: string): boolean {
    return request.method === 'GET' && ROUTE.test(pathname);
}

/** Host and origin have already been checked. A socket carries the bearer in its subprotocol. */
export async function openFsWatchSocket(
    request: Request,
    server: Server<FsWatchSocketData>,
    services: Services,
    token: string,
    heartbeatMs?: number,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): Promise<Response | undefined> {
    const offered = request.headers.get('sec-websocket-protocol');
    const bearer = tokenFromTerminalProtocols(offered);

    if (!tokenMatches(bearer === undefined ? request.headers.get('authorization') : `Bearer ${bearer}`, token))
        return unauthorized();
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket')
        return failure('invalid', 'Expected a WebSocket');
    if (!offered?.split(',').some(part => part.trim() === PROTOCOL))
        return failure('invalid', 'Expected the file watch protocol');

    const url = new URL(request.url);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
        const projectId = decodeURIComponent(ROUTE.exec(url.pathname)![1]);
        assertProjectAccess(actor, projectId);
        const project = requireProject(services.store, projectId);
        const place = resolvePlace(
            services.store,
            project,
            url.searchParams.get('folderId') ?? '',
            url.searchParams.get('workspaceId') ?? undefined,
            actor
        );
        const stream = await services.fs.watch(project, place, heartbeatMs);
        reader = stream.getReader();
        if (request.signal.aborted) {
            await reader.cancel();
            return failure('unavailable', 'The connection was closed');
        }
        if (server.upgrade(request, { data: { fsWatch: reader }, headers: { 'sec-websocket-protocol': PROTOCOL } }))
            return undefined;
        await reader.cancel();
        return failure('internal', 'The connection could not be upgraded');
    } catch (error) {
        await reader?.cancel().catch(() => undefined);
        if (error instanceof CommandError) return failure(error.code, error.message, error.details);
        if (error instanceof URIError) return failure('invalid', 'The path contains a malformed escape sequence');
        return failure('internal', 'The daemon failed to open the file watch');
    }
}

/** Forward the existing watch stream without buffering indefinitely for a slow client. */
export async function followFsWatchSocket(socket: ServerWebSocket<FsWatchSocketData>): Promise<void> {
    const reader = socket.data.fsWatch;
    const decoder = new TextDecoder();
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (
                socket.getBufferedAmount() > HIGH_WATER_BYTES ||
                socket.send(decoder.decode(chunk.value, { stream: true })) <= 0
            )
                break;
        }
    } catch {
        // Disconnects and stream errors are recovered by the client's reconnect and resync.
    } finally {
        await reader.cancel().catch(() => undefined);
        socket.close(1001, 'File watch ended');
    }
}
