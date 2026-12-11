import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendWorkspaceRoute,
    classifyBackendWorkspaceRoute,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
} from '@clowdy/protocol';

import {
    Credit,
    type CreditedStream,
    creditedStream,
    decodeChunk,
    isRequestId,
    MAX_CONTROL,
    MAX_MACHINE_REQUESTS,
    pickHeaders,
    pump,
    REQUEST_HEADERS,
    RESPONSE_HEADERS,
} from '../workspace/wire';

import type { WorkerMembership } from './store';

/**
 * Only the owning daemon supplies this: it calls its own fixed loopback listener with its private token, after
 * checking the route again. No remote message contains a URL, port, host, credential or arbitrary header.
 */
export type WorkspaceLocalFetch = (
    route: BackendWorkspaceRoute,
    init: { headers: Record<string, string>; body?: ReadableStream<Uint8Array>; signal: AbortSignal }
) => Promise<Response>;

/** A native answer must start within this; a stream then runs until it ends, the backend cancels or the socket drops. */
const HEADERS_DEADLINE_MS = 10_000;

interface Active {
    abort: AbortController;
    credit: Credit;
    upload?: CreditedStream;
}

export function connectWorkspace(m: WorkerMembership, local: WorkspaceLocalFetch): () => void {
    let stopped = false;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const active = new Map<string, Active>();
    const cancelAll = () => {
        for (const a of active.values()) {
            a.abort.abort();
            a.credit.close();
            a.upload?.fail(new Error('Workspace channel closed'));
        }
        active.clear();
    };
    const open = () => {
        socket = new WebSocket(`${m.url.replace(/^http/, 'ws')}/v1/workspace-worker/connect`, {
            headers: { authorization: `Bearer ${m.token}`, 'x-clowdy-backend-protocol': '1' },
            ...(m.ca && { tls: { ca: m.ca } }),
        } as unknown as string[]);
        socket.binaryType = 'arraybuffer';
        const current = socket;
        let bound = false;
        const send = (frame: string | Uint8Array<ArrayBuffer>) => {
            if (current.readyState !== WebSocket.OPEN) return false;
            current.send(frame);
            return true;
        };
        const finish = (id: string, type: 'end' | 'error') => {
            if (!active.delete(id)) return;
            send(JSON.stringify({ type, id }));
        };
        const serve = async (id: string, route: BackendWorkspaceRoute, headers: Record<string, string>) => {
            const entry = active.get(id)!;
            const deadline = setTimeout(() => entry.abort.abort(), HEADERS_DEADLINE_MS);
            try {
                const response = await local(route, {
                    headers,
                    ...(entry.upload && { body: entry.upload.stream }),
                    signal: entry.abort.signal,
                });
                clearTimeout(deadline);
                if (entry.abort.signal.aborted) return;
                send(
                    JSON.stringify({
                        type: 'response',
                        id,
                        status: response.status,
                        headers: pickHeaders(response.headers, RESPONSE_HEADERS),
                    })
                );
                const sent = response.body ? await pump(response.body, entry.credit, frame => send(frame), id) : 'done';
                if (!entry.abort.signal.aborted) finish(id, sent === 'done' ? 'end' : 'error');
            } catch {
                finish(id, 'error');
            } finally {
                clearTimeout(deadline);
                entry.abort.abort();
                entry.credit.close();
            }
        };
        const control = (msg: Record<string, unknown>) => {
            if (msg.type === 'bound' && !bound) {
                bound = true;
                send(
                    JSON.stringify({
                        type: 'ready',
                        backendId: m.backendId,
                        machineId: m.machineId,
                        operations: BACKEND_WORKSPACE_LIVE_OPERATIONS,
                    })
                );
                return;
            }
            if (!bound || !isRequestId(msg.id)) throw new Error();
            const entry = active.get(msg.id);
            if (msg.type === 'cancel') {
                if (!entry) return;
                active.delete(msg.id);
                entry.abort.abort();
                entry.credit.close();
                entry.upload?.fail(new Error('Cancelled'));
                return;
            }
            if (msg.type === 'credit') {
                if (entry && !entry.credit.grant(msg.bytes as number)) throw new Error();
                return;
            }
            if (msg.type === 'end') {
                if (!entry?.upload) return;
                entry.upload.end();
                return;
            }
            if (msg.type !== 'request' || entry || active.size >= MAX_MACHINE_REQUESTS) throw new Error();
            const route = classifyBackendWorkspaceRoute(msg.method, msg.target, msg.transport);
            if (
                !route ||
                route.operation !== msg.operation ||
                !(BACKEND_WORKSPACE_LIVE_OPERATIONS as readonly string[]).includes(route.operation) ||
                (msg.body === true) !== (route.operation === 'fs-write')
            )
                throw new Error();
            const id = msg.id;
            const next: Active = { abort: new AbortController(), credit: new Credit() };
            if (msg.body === true) {
                let received = 0;
                next.upload = creditedStream(
                    bytes => send(JSON.stringify({ type: 'credit', id, bytes })),
                    () => next.abort.abort()
                );
                const push = next.upload.push.bind(next.upload);
                next.upload.push = chunk => {
                    received += chunk.length;
                    return received <= MAX_BACKEND_WORKSPACE_WRITE_BYTES && push(chunk);
                };
            }
            active.set(id, next);
            void serve(id, route, pickHeaders(msg.headers, REQUEST_HEADERS));
        };
        socket.onmessage = event => {
            try {
                if (typeof event.data === 'string') {
                    if (event.data.length > MAX_CONTROL) throw new Error();
                    const msg = JSON.parse(event.data);
                    if (!msg || msg.backendId !== m.backendId || msg.machineId !== m.machineId) throw new Error();
                    control(msg);
                    return;
                }
                const chunk = bound && decodeChunk(new Uint8Array(event.data as ArrayBuffer));
                if (!chunk) throw new Error();
                const upload = active.get(chunk.id)?.upload;
                // A chunk for a request this side already ended is late, not hostile.
                if (upload && !upload.push(chunk.payload)) throw new Error();
            } catch {
                current.close(4002);
            }
        };
        socket.onclose = () => {
            cancelAll();
            if (!stopped) retry = setTimeout(open, 500);
        };
    };
    open();
    return () => {
        stopped = true;
        clearTimeout(retry);
        cancelAll();
        socket.close(1001);
    };
}
