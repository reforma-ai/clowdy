import { createHash } from 'node:crypto';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    BACKEND_WORKSPACE_SESSION_TTL_MS,
    type BackendWorkspaceLiveOperation,
    type BackendWorkspaceSession,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    classifyBackendWorkspaceRoute,
    isBackendWorkspaceLiveOperation,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    parseBackendWorkspaceBody,
} from '@clowdy/protocol';

import { BackendError } from '../store';
import { assertChatLifecycleMutable } from '../worktreeRemovals';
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
} from './wire';

import type { ServerWebSocket } from 'bun';
import type { BackendChats } from '../chats';
import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';

export interface WorkspacePeerData {
    workspaceToken?: string;
    machineId: string;
    ready: boolean;
    /** What the worker said it serves in `ready`: the base set for a worker from before negotiation. */
    operations?: readonly BackendWorkspaceLiveOperation[];
}
type Peer = ServerWebSocket<WorkspacePeerData>;

interface Session {
    token: string;
    userId: string;
    ownerUserId: string;
    machineId: string;
    peer: Peer;
    until: number;
    epochs: string;
    requests: Set<string>;
}

interface Pending {
    session: string;
    peer: Peer;
    /** The worker's room for the request body (writes only). */
    upload: Credit;
    download: CreditedStream;
    /** An event stream ends cleanly when closed early; a finite body errors, so a cut answer never looks whole. */
    events: boolean;
    started: boolean;
    authorize?: () => void;
    mutation: boolean;
    admitted?: boolean;
    output?: ReadableStreamDefaultController<Uint8Array>;
    hasBody?: boolean;
    resolve(response: Response): void;
    reject(error: unknown): void;
    timer: ReturnType<typeof setTimeout>;
    removeAbort(): void;
}

const MAX_SESSIONS = 64;
const MAX_REQUESTS = 64;
const MAX_SESSION_REQUESTS = 8;
/** A little over the worker's own deadline for a native answer to start (`backendWorkspaceDeadlineMs`). */
const DEADLINE_MARGIN_MS = 5_000;
const MAX_IDLE_SECONDS = 255;
const NO_BODY = new Set([101, 204, 205, 304]);

/**
 * Workspace sessions on enrolled machines. Each request is admitted by the shared finite route policy, carried over the
 * machine's ephemeral workspace socket and answered with the native status, a fixed set of headers and the native bytes.
 * Nothing enters the durable worker request/outbox channel, and nothing is retried.
 */
export class WorkspaceSessions {
    private peers = new Map<string, Peer>();
    private sessions = new Map<string, Session>();
    private requests = new Map<string, Pending>();
    private timer = setInterval(() => this.sweep(), 250);
    constructor(
        private store: BackendStore,
        private machines: BackendMachines,
        private chats: BackendChats
    ) {}

    open(peer: Peer): void {
        const previous = this.peers.get(peer.data.machineId);
        if (previous) {
            this.close(previous);
            previous.close(1001);
        }
        this.peers.set(peer.data.machineId, peer);
        // A worker from before negotiation ignores the list and answers with the base set; a newer one with the overlap.
        this.send(peer, { type: 'bound', operations: BACKEND_WORKSPACE_LIVE_OPERATIONS });
    }

    message(peer: Peer, raw: string | Buffer): void {
        try {
            if (typeof raw !== 'string') {
                const chunk = decodeChunk(raw);
                if (!chunk) throw new Error();
                const p = this.requests.get(chunk.id);
                if (!p) return;
                if (p.peer !== peer || !p.started || !p.download.push(chunk.payload)) throw new Error();
                return;
            }
            if (raw.length > MAX_CONTROL) throw new Error();
            const m = JSON.parse(raw);
            if (m?.type === 'ready') {
                const offered: unknown[] = Array.isArray(m.operations) ? m.operations : [];
                if (
                    peer.data.ready ||
                    m.backendId !== this.store.backendId ||
                    m.machineId !== peer.data.machineId ||
                    offered.length === 0 ||
                    !offered.every(isBackendWorkspaceLiveOperation) ||
                    new Set(offered).size !== offered.length
                )
                    throw new Error();
                peer.data.operations = BACKEND_WORKSPACE_LIVE_OPERATIONS.filter(op => offered.includes(op));
                peer.data.ready = true;
                return;
            }
            if (!isRequestId(m?.id)) throw new Error();
            const p = this.requests.get(m.id);
            if (!p) return;
            if (p.peer !== peer) throw new Error();
            if (m.type === 'admit') {
                if (!p.mutation || !p.authorize || p.admitted || p.started) throw new Error();
                try {
                    this.valid(p.session);
                    p.authorize?.();
                } catch (error) {
                    this.cancel(m.id, error);
                    return;
                }
                // This is the serialized authorization point. Once admitted, a native write may finish;
                // revocation can suppress its result but never replays or rolls it back.
                p.admitted = true;
                if (!this.send(peer, { type: 'admitted', id: m.id })) this.cancel(m.id);
            } else if (m.type === 'credit') {
                if (!p.upload.grant(m.bytes)) throw new Error();
            } else if (m.type === 'response') {
                if (p.started || !Number.isInteger(m.status) || m.status < 200 || m.status > 599) throw new Error();
                if (p.mutation && m.status >= 200 && m.status < 300 && !p.admitted) throw new Error();
                this.respond(m.id, p, m.status, pickHeaders(m.headers, RESPONSE_HEADERS));
            } else if (m.type === 'end') {
                if (!p.started) throw new Error();
                p.download.end();
                if (!p.hasBody) this.finish(m.id);
            } else if (m.type === 'error') {
                this.finish(m.id);
                if (p.started) this.interrupt(p);
                else p.resolve(Response.json({ error: 'unavailable' }, { status: 502 }));
            } else throw new Error();
        } catch {
            peer.close(4002);
        }
    }

    close(peer: Peer): void {
        if (this.peers.get(peer.data.machineId) === peer) this.peers.delete(peer.data.machineId);
        for (const [id, s] of this.sessions) if (s.peer === peer) this.drop(id);
    }

    create(token: string, machineId: string): BackendWorkspaceSession {
        const actor = this.store.authenticate(token);
        const access = this.machines.authorizeWorkspace(actor, machineId);
        const peer = this.peers.get(machineId);
        if (!peer?.data.ready || this.sessions.size >= MAX_SESSIONS) throw new BackendError('conflict');
        const id = crypto.randomUUID();
        this.sessions.set(id, {
            token,
            userId: access.userId,
            ownerUserId: access.ownerUserId,
            machineId,
            peer,
            until: Date.now() + BACKEND_WORKSPACE_SESSION_TTL_MS,
            epochs: this.epochs(machineId, access.userId, access.ownerUserId),
            requests: new Set(),
        });
        try {
            this.valid(id);
        } catch (e) {
            this.drop(id);
            throw e;
        }
        this.store.audit(actor, 'machine.workspace-session-opened', null, access.userId, { machineId, sessionId: id });
        return this.describe(id);
    }

    /** Extends a session that is still authorized; an expired, revoked or replaced one stays gone. */
    renew(token: string, id: string): BackendWorkspaceSession {
        const s = this.owned(token, id);
        s.until = Date.now() + BACKEND_WORKSPACE_SESSION_TTL_MS;
        return this.describe(id);
    }

    remove(token: string, id: string): void {
        this.owned(token, id);
        this.drop(id);
    }

    /** An internal pin to this live session's credential, epochs and exact worker peer. Never caller authority. */
    removalPin(token: string, id: string): { sessionId: string; proof: string; machineId: string; userId: string } {
        const s = this.owned(token, id);
        return {
            sessionId: id,
            proof: this.removalProof(id, s),
            machineId: s.machineId,
            userId: s.userId,
        };
    }

    assertRemovalPin(pin: { sessionId: string; proof: string }, machineId: string, userId: string): void {
        const s = this.valid(pin.sessionId);
        if (s.machineId !== machineId || s.userId !== userId || this.removalProof(pin.sessionId, s) !== pin.proof)
            throw new BackendError('forbidden');
    }

    private removalProof(id: string, s: Session): string {
        return createHash('sha256')
            .update(JSON.stringify([id, s.token, s.epochs, s.peer.data.workspaceToken]))
            .digest('hex');
    }

    /**
     * One native daemon request through a session. `rest` is the native target after `/v1/`, `search` its query
     * (with the `?`). `keepOpen` is told the connection's idle limit in seconds, 0 for a long-lived event stream.
     */
    async request(
        token: string,
        id: string,
        request: Request,
        rest: string,
        search: string,
        keepOpen: (idleSeconds: number) => void,
        terminal = false
    ): Promise<Response> {
        const s = this.owned(token, id);
        let target = `/v1/${rest}${search}`;
        const lastEventId = request.headers.get('last-event-id');
        if (rest === 'events' && lastEventId !== null && !new URLSearchParams(search).has('cursor'))
            target += `${search ? '&' : '?'}cursor=${encodeURIComponent(lastEventId.trim())}`;
        const route = terminal
            ? classifyBackendWorkspaceRoute('GET', target, 'websocket')
            : (classifyBackendWorkspaceRoute(request.method, target, 'http') ??
              classifyBackendWorkspaceRoute(request.method, target, 'sse'));
        if (!route || !isBackendWorkspaceLiveOperation(route.operation))
            throw new BackendError('invalid', 'This workspace request is not supported');
        if (!s.peer.data.operations?.includes(route.operation))
            throw new BackendError('invalid', 'This machine does not support this workspace request');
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
        let authorize: (() => void) | undefined;
        let binding: { folderId: string; mode: 'root' | 'worktree' } | undefined;
        if (
            route.operation === 'chat-binding' ||
            route.operation === 'chat-binding-status' ||
            route.operation === 'chat-worktree-comparison-base' ||
            route.operation === 'chat-worktree-removal-preview' ||
            route.operation === 'chat-worktree-removal-options-preview' ||
            route.operation === 'chat-worktree-removal-origin-preview' ||
            route.operation === 'chat-worktree-removal-personal-origin-preview' ||
            route.operation === 'chat-preview-http' ||
            route.operation.startsWith('chat-git-') ||
            route.operation.startsWith('chat-server-')
        ) {
            const [, , , spaceId, , chatId] = route.target.split('/');
            const { chat } = this.chats.get(this.store.authenticate(token), spaceId!, chatId!);
            if (chat.machineId !== s.machineId) throw new BackendError('not_found');
            if (mutation) assertChatLifecycleMutable(this.store, chat.id);
            if (chat.state !== 'ready')
                return Response.json({ state: chat.state === 'pending' ? 'pending' : 'not_ready' });
            if (!chat.folderId) return Response.json({ state: 'missing' });
            binding = { folderId: chat.folderId, mode: chat.workspace.mode };
            authorize = () => {
                const current = this.chats.get(this.store.authenticate(token), spaceId!, chatId!).chat;
                if (mutation) assertChatLifecycleMutable(this.store, current.id);
                if (
                    current.machineId !== s.machineId ||
                    current.state !== 'ready' ||
                    current.folderId !== binding!.folderId ||
                    current.workspace.mode !== binding!.mode
                )
                    throw new BackendError('not_found');
            };
        }
        const kind = backendWorkspaceBody(route.operation);
        const write = kind !== 'none';
        for (const name of REQUEST_HEADERS) {
            const value = request.headers.get(name);
            if (value !== null && (value.length > 1024 || /[\r\n]/.test(value))) throw new BackendError('invalid');
        }
        const limit =
            route.operation === 'terminal-stream'
                ? Infinity
                : kind === 'json'
                  ? MAX_BACKEND_WORKSPACE_JSON_BYTES
                  : MAX_BACKEND_WORKSPACE_WRITE_BYTES;
        if (write && Number(request.headers.get('content-length') ?? 0) > limit) throw new BackendError('too_large');
        let onMachine = 0;
        for (const p of this.requests.values()) if (p.peer === s.peer) onMachine++;
        if (
            this.requests.size >= MAX_REQUESTS ||
            s.requests.size >= MAX_SESSION_REQUESTS ||
            onMachine >= MAX_MACHINE_REQUESTS
        )
            throw new BackendError('conflict', 'Too many workspace requests');
        const requestId = crypto.randomUUID();
        const bodyAbort = new AbortController();
        const onAbort = () => this.cancel(requestId);
        const response = new Promise<Response>((resolve, reject) => {
            const pending: Pending = {
                session: id,
                authorize,
                peer: s.peer,
                upload: new Credit(),
                download: creditedStream(
                    bytes => this.send(s.peer, { type: 'credit', id: requestId, bytes }),
                    () => this.cancel(requestId)
                ),
                events: route.transport !== 'http',
                started: false,
                mutation: mutation,
                removeAbort: () => {
                    bodyAbort.abort();
                    request.signal.removeEventListener('abort', onAbort);
                },
                resolve,
                reject,
                timer: setTimeout(
                    () => this.cancel(requestId, new BackendError('conflict', 'The machine did not answer')),
                    backendWorkspaceDeadlineMs(route.operation) + DEADLINE_MARGIN_MS
                ),
            };
            this.requests.set(requestId, pending);
            s.requests.add(requestId);
        });
        request.signal.addEventListener('abort', onAbort, { once: true });
        const begin = async () => {
            try {
                let body = request.body;
                if (kind === 'json') {
                    const read = await readCapped(body, limit, bodyAbort.signal);
                    if (!this.requests.has(requestId)) return;
                    if (read === 'too_large') throw new BackendError('too_large');
                    const canonical = read === 'failed' ? null : parseBackendWorkspaceBody(route.operation, read.text);
                    if (canonical === null)
                        throw new BackendError('invalid', 'This workspace request body is not supported');
                    body = new Response(canonical).body;
                    this.owned(token, id);
                }
                if (!this.requests.has(requestId)) return;
                this.owned(token, id);
                authorize?.();
                if (
                    !this.send(s.peer, {
                        type: 'request',
                        id: requestId,
                        operation: route.operation,
                        method: route.method,
                        target: route.target,
                        ...(binding && { binding }),
                        transport: route.transport,
                        headers: pickHeaders(request.headers, REQUEST_HEADERS),
                        body: write,
                    })
                )
                    this.cancel(requestId, new BackendError('conflict'));
                else if (write) void this.upload(requestId, body, limit);
            } catch (error) {
                this.cancel(requestId, error);
            }
        };
        if (request.signal.aborted) this.cancel(requestId);
        else void begin();
        // An event stream never idles out; a slow read keeps its connection past the worker's own deadline.
        const idleSeconds = Math.max(
            60,
            Math.ceil((backendWorkspaceDeadlineMs(route.operation) + DEADLINE_MARGIN_MS) / 1000) + 10
        );
        // Bun's connection limit tops out at 255 s; a longer wait (a command) has no idle limit and ends on its own deadline.
        keepOpen(route.transport === 'sse' || idleSeconds > MAX_IDLE_SECONDS ? 0 : idleSeconds);
        return response;
    }

    private async upload(requestId: string, body: ReadableStream<Uint8Array> | null, limit: number): Promise<void> {
        const p = this.requests.get(requestId);
        if (!p) return;
        const sent = body ? await pump(body, p.upload, frame => p.peer.send(frame) !== 0, requestId, limit) : 'done';
        if (!this.requests.has(requestId)) return;
        if (sent === 'done') this.send(p.peer, { type: 'end', id: requestId });
        else
            this.cancel(requestId, sent === 'too_large' ? new BackendError('too_large') : new BackendError('conflict'));
    }

    private respond(requestId: string, p: Pending, status: number, headers: Record<string, string>): void {
        try {
            this.valid(p.session);
            p.authorize?.();
        } catch {
            this.drop(p.session);
            return;
        }
        p.started = true;
        clearTimeout(p.timer);
        if (NO_BODY.has(status)) {
            p.download.end();
            p.resolve(new Response(null, { status, headers }));
        } else {
            p.hasBody = true;
            const reader = p.download.stream.getReader();
            const stream = new ReadableStream<Uint8Array>(
                {
                    start: controller => {
                        p.output = controller;
                    },
                    pull: async controller => {
                        try {
                            const result = await reader.read();
                            if (!this.requests.has(requestId)) return;
                            if (result.done) {
                                this.finish(requestId);
                                controller.close();
                            } else controller.enqueue(result.value);
                        } catch (error) {
                            if (this.requests.has(requestId)) {
                                this.finish(requestId);
                                controller.error(error);
                            }
                        }
                    },
                    cancel: () => {
                        this.cancel(requestId);
                        return reader.cancel();
                    },
                },
                { highWaterMark: 0 }
            );
            p.resolve(new Response(stream, { status, headers }));
        }
    }

    private finish(requestId: string): void {
        const p = this.requests.get(requestId);
        if (!p) return;
        this.requests.delete(requestId);
        p.removeAbort();
        clearTimeout(p.timer);
        p.upload.close();
        this.sessions.get(p.session)?.requests.delete(requestId);
    }

    /** Ends a request on both sides: the worker aborts its native call, the client sees the error or the stream end. */
    private cancel(requestId: string, error: unknown = new BackendError('not_found')): void {
        const p = this.requests.get(requestId);
        if (!p) return;
        this.finish(requestId);
        this.send(p.peer, { type: 'cancel', id: requestId });
        if (p.started) this.interrupt(p);
        else p.reject(error);
    }

    private interrupt(p: Pending): void {
        if (p.events) {
            p.download.end();
            p.output?.close();
        } else {
            const error = new Error('Workspace stream closed');
            p.download.fail(error);
            p.output?.error(error);
        }
    }

    private send(peer: Peer, message: Record<string, unknown>): boolean {
        return (
            peer.send(
                JSON.stringify({ ...message, backendId: this.store.backendId, machineId: peer.data.machineId })
            ) !== 0
        );
    }

    private describe(id: string): BackendWorkspaceSession {
        const s = this.sessions.get(id)!;
        return {
            id,
            machineId: s.machineId,
            userId: s.userId,
            backendId: this.store.backendId,
            expiresAt: s.until,
            operations: [...(s.peer.data.operations ?? [])],
        };
    }

    private epochs(machineId: string, userId: string, ownerUserId: string): string {
        const db = this.store.db;
        const grant = db
            .query('SELECT epoch FROM workspace_grant_epochs WHERE machineId=? AND userId=?')
            .get(machineId, userId);
        const member = db.query('SELECT epoch FROM workspace_user_epochs WHERE userId=?').get(userId);
        const owner = db.query('SELECT epoch FROM workspace_user_epochs WHERE userId=?').get(ownerUserId);
        return JSON.stringify([grant, member, owner]);
    }

    private owned(token: string, id: string): Session {
        const s = this.valid(id);
        if (s.token !== token) throw new BackendError('forbidden');
        return s;
    }

    private valid(id: string): Session {
        const s = this.sessions.get(id);
        if (!s || s.until <= Date.now()) throw new BackendError('not_found');
        const access = this.machines.authorizeWorkspace(this.store.authenticate(s.token), s.machineId);
        if (access.ownerUserId !== s.ownerUserId || this.epochs(s.machineId, s.userId, s.ownerUserId) !== s.epochs) {
            this.drop(id);
            throw new BackendError('not_found');
        }
        const worker = this.store.authenticate(s.peer.data.workspaceToken!);
        if (
            worker.kind !== 'worker' ||
            worker.machineId !== s.machineId ||
            this.peers.get(s.machineId) !== s.peer ||
            !s.peer.data.ready
        )
            throw new BackendError('conflict');
        return s;
    }

    drop(id: string): void {
        const session = this.sessions.get(id);
        if (!session) return;
        this.sessions.delete(id);
        this.store.audit(
            { kind: 'client', backendId: this.store.backendId, userId: session.userId },
            'machine.workspace-session-closed',
            null,
            null,
            { machineId: session.machineId, sessionId: id }
        );
        for (const requestId of session.requests) this.cancel(requestId);
    }

    /** Validates every peer and session now; also run after each backend mutation, so revocation closes streams at once. */
    sweep(): void {
        for (const [machineId, peer] of this.peers) {
            try {
                const actor = this.store.authenticate(peer.data.workspaceToken!);
                if (actor.kind !== 'worker' || actor.machineId !== machineId) throw new Error();
            } catch {
                peer.close(4001);
                this.close(peer);
            }
        }
        for (const [id, pending] of this.requests) {
            try {
                pending.authorize?.();
            } catch {
                this.cancel(id);
            }
        }
        for (const id of this.sessions.keys()) {
            try {
                this.valid(id);
            } catch {
                this.drop(id);
            }
        }
    }

    stop(): void {
        clearInterval(this.timer);
        for (const id of this.sessions.keys()) this.drop(id);
        for (const peer of this.peers.values()) peer.close(1001);
        this.peers.clear();
    }
}
