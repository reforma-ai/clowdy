import {
    type BackendWorkspaceLiveOperation,
    type BackendWorkspaceRoute,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    classifyBackendWorkspaceRoute,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    negotiateBackendWorkspaceOperations,
    parseBackendWorkspaceBody,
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
    readCapped,
} from '../workspace/wire';

import type { WorkerMembership } from './store';

/**
 * Only the owning daemon supplies this: it calls its own fixed loopback listener with its private token, after
 * checking the route again. No remote message contains a URL, port, host, credential or arbitrary header.
 */
export type WorkspaceLocalFetch = (
    route: BackendWorkspaceRoute,
    init: {
        headers: Record<string, string>;
        body?: ReadableStream<Uint8Array> | string;
        signal: AbortSignal;
        membership?: WorkerMembership;
        binding?: { folderId: string; mode: 'root' | 'worktree' };
        /** One-shot backend authorization at the mutation-start boundary, after asynchronous validation. */
        admit?: () => Promise<void>;
    }
) => Promise<Response>;

interface Active {
    abort: AbortController;
    credit: Credit;
    upload?: CreditedStream;
    admissionRequested?: boolean;
    admit?: () => void;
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
        /** What this backend and this worker both serve, settled by `bound`; nothing is admitted before it. */
        let operations: readonly BackendWorkspaceLiveOperation[] = [];
        const send = (frame: string | Uint8Array<ArrayBuffer>) => {
            if (current.readyState !== WebSocket.OPEN) return false;
            current.send(frame);
            return true;
        };
        const finish = (id: string, type: 'end' | 'error') => {
            if (!active.delete(id)) return;
            send(JSON.stringify({ type, id }));
        };
        const serve = async (
            id: string,
            route: BackendWorkspaceRoute,
            headers: Record<string, string>,
            binding?: { folderId: string; mode: 'root' | 'worktree' }
        ) => {
            const entry = active.get(id)!;
            // A native answer must start within this; a stream then runs until it ends, the backend cancels or the socket drops.
            const deadline = setTimeout(() => entry.abort.abort(), backendWorkspaceDeadlineMs(route.operation));
            try {
                let body: ReadableStream<Uint8Array> | string | undefined = entry.upload?.stream;
                if (body && backendWorkspaceBody(route.operation) === 'json') {
                    // The backend checked this body; it is checked again here, and only its canonical form goes on.
                    const read = await readCapped(entry.upload!.stream, MAX_BACKEND_WORKSPACE_JSON_BYTES);
                    body =
                        typeof read === 'object' ? (parseBackendWorkspaceBody(route.operation, read.text) ?? '') : '';
                    if (!body || entry.abort.signal.aborted) throw new Error('Workspace body refused');
                    headers = { 'content-type': 'application/json' };
                }
                const mutation =
                    route.operation === 'chat-git-viewed-set' ||
                    route.operation === 'chat-git-viewed-clear' ||
                    route.operation === 'chat-git-commit' ||
                    route.operation === 'chat-git-discard' ||
                    route.operation === 'chat-git-switch-dirty' ||
                    route.operation === 'chat-worktree-comparison-base' ||
                    route.operation === 'chat-git-switch-local' ||
                    route.operation === 'chat-git-stash-recover' ||
                    route.operation === 'chat-git-stash-restore' ||
                    route.operation === 'chat-git-stash-delete' ||
                    route.operation === 'chat-git-branch-create' ||
                    route.operation === 'chat-git-branch-delete' ||
                    route.operation === 'chat-server-start' ||
                    route.operation === 'chat-server-stop';
                const admit = (): Promise<void> => {
                    if (!mutation || entry.admissionRequested || active.get(id) !== entry)
                        return Promise.reject(new Error('Mutation admission refused'));
                    entry.admissionRequested = true;
                    return new Promise<void>((resolve, reject) => {
                        const onAbort = () => {
                            entry.admit = undefined;
                            reject(new Error('Mutation admission cancelled'));
                        };
                        entry.admit = () => {
                            entry.admit = undefined;
                            entry.abort.signal.removeEventListener('abort', onAbort);
                            resolve();
                        };
                        entry.abort.signal.addEventListener('abort', onAbort, { once: true });
                        if (entry.abort.signal.aborted || !send(JSON.stringify({ type: 'admit', id }))) {
                            entry.abort.signal.removeEventListener('abort', onAbort);
                            onAbort();
                        }
                    });
                };
                const response = await local(route, {
                    headers,
                    ...(body !== undefined && { body }),
                    signal: entry.abort.signal,
                    membership: m,
                    binding,
                    ...(mutation && { admit }),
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
                // A backend from before negotiation names no operations and gets exactly the base set it expects.
                operations = negotiateBackendWorkspaceOperations(msg.operations);
                send(JSON.stringify({ type: 'ready', backendId: m.backendId, machineId: m.machineId, operations }));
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
            if (msg.type === 'admitted') {
                // A reply for a cancelled request is late, not authority for another request.
                if (!entry) return;
                if (!entry.admit || !entry.admissionRequested || entry.abort.signal.aborted) throw new Error();
                entry.admit();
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
                !(operations as readonly string[]).includes(route.operation) ||
                (msg.body === true) !== (backendWorkspaceBody(route.operation) !== 'none')
            )
                throw new Error();
            const id = msg.id;
            const next: Active = { abort: new AbortController(), credit: new Credit() };
            if (msg.body === true) {
                const limit =
                    route.operation === 'terminal-stream'
                        ? Infinity
                        : backendWorkspaceBody(route.operation) === 'json'
                          ? MAX_BACKEND_WORKSPACE_JSON_BYTES
                          : MAX_BACKEND_WORKSPACE_WRITE_BYTES;
                let received = 0;
                next.upload = creditedStream(
                    bytes => send(JSON.stringify({ type: 'credit', id, bytes })),
                    () => next.abort.abort()
                );
                const push = next.upload.push.bind(next.upload);
                next.upload.push = chunk => {
                    received += chunk.length;
                    return received <= limit && push(chunk);
                };
            }
            active.set(id, next);
            if (
                route.operation === 'chat-binding' ||
                route.operation === 'chat-binding-status' ||
                route.operation === 'chat-worktree-comparison-base' ||
                route.operation === 'chat-preview-http' ||
                route.operation.startsWith('chat-git-') ||
                route.operation.startsWith('chat-server-')
            ) {
                const b = msg.binding as { folderId?: unknown; mode?: unknown } | undefined;
                if (!b || typeof b.folderId !== 'string' || !['root', 'worktree'].includes(String(b.mode)))
                    throw new Error();
            }
            void serve(
                id,
                route,
                pickHeaders(msg.headers, REQUEST_HEADERS),
                msg.binding as { folderId: string; mode: 'root' | 'worktree' } | undefined
            );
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
