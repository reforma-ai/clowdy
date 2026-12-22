import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendSpaceEnsureResult,
    type BackendWorkspaceLiveOperation,
    type BackendWorkspaceOperation,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    backendWorkspaceMaxBodyBytes,
    classifyBackendWorkspaceRoute,
    isBackendWorkspaceLiveOperation,
    isOwnerOnlyWorkspaceMutation,
    parseBackendWorkspaceBody,
} from '@clowdy/protocol';

import { clientTrustEpoch } from '../clientTrust';
import { type BackendTransaction, databaseNumber } from '../database';
import { BackendError } from '../errors';
import {
    CHUNK,
    Credit,
    type CreditedStream,
    creditedStream,
    decodeChunk,
    encodeChunk,
    ID_LENGTH,
    isRequestId,
    MAX_ACTOR_REQUESTS,
    MAX_ACTOR_STREAMS,
    MAX_CONTROL,
    MAX_ENSURE_CONTROL,
    MAX_MACHINE_REQUESTS,
    pickHeaders,
    REQUEST_HEADERS,
    RESPONSE_HEADERS,
    readCapped,
    WINDOW,
} from './wire';

import type { ServerWebSocket } from 'bun';
import type { BackendMachines } from '../machines';
import type { BackendStore } from '../store';

const MAX_TUNNEL_REQUESTS = 512;
const DEADLINE_MARGIN_MS = 2000;
const MAX_IDLE_SECONDS = 250;
const MAX_STREAM_LIFETIME_MS = 12 * 60 * 60 * 1000;
const ENSURE_TIMEOUT_MS = 130_000;
const NO_BODY = new Set([204, 205, 304]);
// Allow the advertised credit window for every in-flight request, plus control frames.
const MAX_QUEUED_MESSAGES = MAX_MACHINE_REQUESTS * (WINDOW / CHUNK + 4);
const MAX_QUEUED_BYTES =
    MAX_MACHINE_REQUESTS * (WINDOW + 4 * MAX_CONTROL + (WINDOW / CHUNK) * ID_LENGTH) + MAX_ENSURE_CONTROL;

type Peer = ServerWebSocket<{
    workspaceToken?: string;
    machineId: string;
    operations?: BackendWorkspaceLiveOperation[];
    ready: boolean;
}>;

interface PeerInbox {
    frames: { raw: string | Buffer; bytes: number }[];
    bytes: number;
    running: boolean;
}

interface Pending {
    policy: BackendMachines;
    token: string;
    userId: string;
    ownerUserId: string;
    machineId: string;
    epochs: string;
    peer: Peer;
    upload: Credit;
    download: CreditedStream;
    stream: boolean;
    expiresAt: number;
    started: boolean;
    hasBody?: boolean;
    output?: ReadableStreamDefaultController<Uint8Array>;
    removeAbort: () => void;
    resolve: (response: Response) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
}

interface PendingEnsure {
    policy: BackendMachines;
    token: string;
    userId: string;
    ownerUserId: string;
    machineId: string;
    spaceId: string;
    epochs: string;
    peer: Peer;
    resolve: (result: BackendSpaceEnsureResult) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
}

export interface SpaceEnsureInput {
    spaceId: string;
    spaceName: string;
    folders: { id: string; name: string; git: { url: string } | null }[];
    gitIdentities?: Record<string, 'team' | 'personal'>;
    owner?: boolean;
}

/**
 * Multiplexed backend-to-worker daemon tunnel serving `/v1/machines/:machineId/daemon/v1/*`.
 * Enforces workspace authorization, per-actor revocation epochs, allowlisted routes/commands, and per-actor quotas.
 */
export class BackendDaemonTunnel {
    private peers = new Map<string, Peer>();
    private requests = new Map<string, Pending>();
    private ensures = new Map<string, PendingEnsure>();
    private timer = setInterval(() => void this.sweep(), 250);
    private sweeping: Promise<void> | null = null;
    private messages = new WeakMap<Peer, PeerInbox>();
    private stopped = false;

    constructor(
        private store: BackendStore,
        private machines: BackendMachines
    ) {}

    open(peer: Peer): void {
        if (this.stopped) {
            peer.close(1001);
            return;
        }
        const previous = this.peers.get(peer.data.machineId);
        if (previous) {
            this.close(previous);
            previous.close(1001);
        }
        this.peers.set(peer.data.machineId, peer);
        this.messages.set(peer, { frames: [], bytes: 0, running: false });
        this.send(peer, { type: 'bound', operations: BACKEND_WORKSPACE_LIVE_OPERATIONS });
    }

    message(peer: Peer, raw: string | Buffer): void {
        const inbox = this.messages.get(peer);
        if (!inbox) return;
        const bytes = Buffer.byteLength(raw);
        const count = inbox.frames.length + (inbox.running ? 1 : 0);
        if (count >= MAX_QUEUED_MESSAGES || inbox.bytes + bytes > MAX_QUEUED_BYTES) {
            this.close(peer);
            peer.close(1013, 'Workspace message queue full');
            return;
        }
        inbox.frames.push({ raw, bytes });
        inbox.bytes += bytes;
        if (!inbox.running) void this.drainMessages(peer, inbox);
    }

    private async drainMessages(peer: Peer, inbox: PeerInbox): Promise<void> {
        inbox.running = true;
        try {
            while (this.messages.get(peer) === inbox) {
                const frame = inbox.frames.shift();
                if (!frame) return;
                await this.handleMessage(peer, frame.raw);
                inbox.bytes -= frame.bytes;
            }
        } catch {
            if (this.messages.get(peer) !== inbox) return;
            this.close(peer);
            peer.close(4002);
        } finally {
            inbox.running = false;
        }
    }

    private async handleMessage(peer: Peer, raw: string | Buffer): Promise<void> {
        if (this.stopped || this.peers.get(peer.data.machineId) !== peer) return;
        await this.store.db.read(async tx => {
            const worker = await this.store.authenticate(tx, peer.data.workspaceToken!);
            if (worker.kind !== 'worker' || worker.machineId !== peer.data.machineId)
                throw new BackendError('forbidden');
        });
        if (this.stopped || this.peers.get(peer.data.machineId) !== peer) return;
        if (typeof raw !== 'string') {
            const chunk = decodeChunk(raw);
            if (!chunk) throw new Error();
            const p = this.requests.get(chunk.id);
            if (!p) return;
            await this.store.db.write(tx =>
                this.validateContext(tx, p.token, p.machineId, p.ownerUserId, p.epochs, peer, p.policy)
            );
            if (this.requests.get(chunk.id) !== p) return;
            if (p.peer !== peer || !p.started || !p.download.push(chunk.payload)) throw new Error();
            return;
        }
        if (raw.length > (peer.data.ready ? MAX_ENSURE_CONTROL : MAX_CONTROL)) throw new Error();
        const m = JSON.parse(raw);
        if (raw.length > MAX_CONTROL && m?.type !== 'space-ensure-result') throw new Error();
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
        if (m.type === 'space-ensure-result') {
            const pending = this.ensures.get(m.id);
            if (!pending) return;
            if (pending.peer !== peer) throw new Error();
            await this.finishEnsure(m.id, m.ok ? { ok: true, result: m.result } : { ok: false, error: m.error });
            return;
        }
        const p = this.requests.get(m.id);
        if (!p) return;
        if (p.peer !== peer) throw new Error();
        await this.store.db.write(tx =>
            this.validateContext(tx, p.token, p.machineId, p.ownerUserId, p.epochs, peer, p.policy)
        );
        if (this.requests.get(m.id) !== p) return;
        if (m.type === 'credit') {
            if (!p.upload.grant(m.bytes)) throw new Error();
        } else if (m.type === 'response') {
            if (p.started || !Number.isInteger(m.status) || m.status < 200 || m.status > 599) throw new Error();
            await this.respond(m.id, p, m.status, pickHeaders(m.headers, RESPONSE_HEADERS));
        } else if (m.type === 'end') {
            if (!p.started) throw new Error();
            p.download.end();
            if (!p.hasBody) this.finish(m.id);
        } else if (m.type === 'error') {
            this.finish(m.id);
            if (p.started) this.interrupt(p, new Error('Worker stream error'));
            else p.resolve(Response.json({ error: 'unavailable' }, { status: 502 }));
        } else throw new Error();
    }

    close(peer: Peer): void {
        const inbox = this.messages.get(peer);
        if (inbox) inbox.frames.length = 0;
        this.messages.delete(peer);
        if (this.peers.get(peer.data.machineId) === peer) this.peers.delete(peer.data.machineId);
        for (const [id, p] of this.requests) if (p.peer === peer) this.cancel(id);
        for (const [id, e] of this.ensures) {
            if (e.peer === peer) {
                clearTimeout(e.timer);
                this.ensures.delete(id);
                e.reject(new BackendError('conflict', 'The machine went offline'));
            }
        }
    }

    async ensureSpace(
        token: string,
        machineId: string,
        input: SpaceEnsureInput,
        policy: BackendMachines = this.machines
    ): Promise<BackendSpaceEnsureResult> {
        const { access, epochs } = await this.store.db.write(async tx => {
            const actor = await this.store.authenticate(tx, token);
            const credentialId = await this.store.credentialId(tx, token);
            const access = await policy.authorizeWorkspace(tx, actor, machineId, credentialId);
            return {
                access,
                epochs: await this.epochs(tx, machineId, access.userId, access.ownerUserId, credentialId),
            };
        });
        await this.store.db.read(async tx => {
            if (!(await this.store.access.canUseSpace(tx, input.spaceId, access.userId)))
                throw new BackendError('not_found', 'Space not found');
            await this.store.spaceFor(
                tx,
                { backendId: this.store.backendId, kind: 'worker', machineId },
                input.spaceId
            );
        });
        const peer = this.peers.get(machineId);
        if (!peer?.data.ready) throw new BackendError('conflict', 'The machine is offline');

        await this.store.db.write(async tx => {
            await this.validateContext(tx, token, machineId, access.ownerUserId, epochs, peer, policy);
            if (!(await this.store.access.canUseSpace(tx, input.spaceId, access.userId)))
                throw new BackendError('not_found', 'Space not found');
            await this.store.spaceFor(
                tx,
                { backendId: this.store.backendId, kind: 'worker', machineId },
                input.spaceId
            );
        });
        if (this.stopped || this.peers.get(machineId) !== peer) throw new BackendError('conflict');
        const requestId = crypto.randomUUID();
        const encoded = JSON.stringify({
            type: 'space-ensure',
            id: requestId,
            spaceId: input.spaceId,
            spaceName: input.spaceName,
            folders: input.folders,
            owner: access.access === 'owner' && input.owner !== false,
            ...(input.gitIdentities && { gitIdentities: input.gitIdentities }),
            backendId: this.store.backendId,
            machineId: peer.data.machineId,
        });
        if (encoded.length > MAX_ENSURE_CONTROL) throw new BackendError('too_large');
        return new Promise<BackendSpaceEnsureResult>((resolve, reject) => {
            const pending: PendingEnsure = {
                policy,
                token,
                userId: access.userId,
                ownerUserId: access.ownerUserId,
                machineId,
                spaceId: input.spaceId,
                epochs,
                peer,
                resolve,
                reject,
                timer: setTimeout(() => {
                    this.ensures.delete(requestId);
                    reject(new BackendError('conflict', 'The machine did not answer'));
                }, ENSURE_TIMEOUT_MS),
            };
            this.ensures.set(requestId, pending);
            if (peer.send(encoded) === 0) {
                clearTimeout(pending.timer);
                this.ensures.delete(requestId);
                reject(new BackendError('conflict', 'The machine is offline'));
            }
        });
    }

    async request(
        token: string,
        machineId: string,
        request: Request,
        rest: string,
        search: string,
        keepOpen: (idleSeconds: number) => void,
        websocket = false,
        policy: BackendMachines = this.machines
    ): Promise<Response> {
        const { access, epochs } = await this.store.db.write(async tx => {
            const actor = await this.store.authenticate(tx, token);
            const credentialId = await this.store.credentialId(tx, token);
            const access = await policy.authorizeWorkspace(tx, actor, machineId, credentialId);
            return {
                access,
                epochs: await this.epochs(tx, machineId, access.userId, access.ownerUserId, credentialId),
            };
        });
        const peer = this.peers.get(machineId);
        if (!peer?.data.ready) throw new BackendError('conflict', 'The machine is offline');

        let target = `/v1/${rest}${search}`;
        const lastEventId = request.headers.get('last-event-id');
        if (rest === 'events' && lastEventId !== null && !new URLSearchParams(search).has('cursor'))
            target += `${search ? '&' : '?'}cursor=${encodeURIComponent(lastEventId.trim())}`;

        const route = websocket
            ? classifyBackendWorkspaceRoute('GET', target, 'websocket')
            : (classifyBackendWorkspaceRoute(request.method, target, 'http') ??
              classifyBackendWorkspaceRoute(request.method, target, 'sse'));
        if (!route || !isBackendWorkspaceLiveOperation(route.operation))
            throw new BackendError('invalid', 'This daemon request is not supported');
        if (!peer.data.operations?.includes(route.operation))
            throw new BackendError('invalid', 'This machine does not support this daemon request');
        if (route.ownerOnly && access.access !== 'owner')
            throw new BackendError('forbidden', 'Only the machine owner can access this endpoint');

        const kind = backendWorkspaceBody(route.operation);
        const hasBody = kind !== 'none';
        for (const name of REQUEST_HEADERS) {
            const value = request.headers.get(name);
            if (value !== null && (value.length > 1024 || /[\r\n]/.test(value))) throw new BackendError('invalid');
        }
        const limit = route.transport === 'websocket' ? Infinity : backendWorkspaceMaxBodyBytes(route.operation);
        if (hasBody && Number(request.headers.get('content-length') ?? 0) > limit) throw new BackendError('too_large');

        let onMachine = 0;
        let forActor = 0;
        let actorStreams = 0;
        for (const p of this.requests.values()) {
            if (p.peer === peer) onMachine++;
            if (p.machineId === machineId && p.userId === access.userId) {
                forActor++;
                if (p.stream) actorStreams++;
            }
        }
        const isStream = route.transport !== 'http';
        if (
            this.requests.size >= MAX_TUNNEL_REQUESTS ||
            onMachine >= MAX_MACHINE_REQUESTS ||
            forActor >= MAX_ACTOR_REQUESTS ||
            (isStream && actorStreams >= MAX_ACTOR_STREAMS)
        )
            throw new BackendError('conflict', 'Too many tunnel requests');

        const requestId = crypto.randomUUID();
        const bodyAbort = new AbortController();
        const onAbort = () => this.cancel(requestId);
        const response = new Promise<Response>((resolve, reject) => {
            const pending: Pending = {
                policy,
                token,
                userId: access.userId,
                ownerUserId: access.ownerUserId,
                machineId,
                epochs,
                peer,
                upload: new Credit(),
                download: creditedStream(
                    bytes => this.send(peer, { type: 'credit', id: requestId, bytes }),
                    () => this.cancel(requestId)
                ),
                stream: isStream,
                expiresAt: isStream ? Date.now() + MAX_STREAM_LIFETIME_MS : Number.POSITIVE_INFINITY,
                started: false,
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
                        throw new BackendError('invalid', 'This daemon request body is not supported');
                    if (access.access !== 'owner' && isOwnerOnlyWorkspaceMutation(route.operation, canonical))
                        throw new BackendError('forbidden', 'Only the machine owner can run this command');
                    body = new Response(canonical).body;
                }
                if (!this.requests.has(requestId)) return;
                const spaceIds = await this.store.db.write(async tx => {
                    await this.validateContext(tx, token, machineId, access.ownerUserId, epochs, peer, policy);
                    return access.access === 'owner'
                        ? (await this.store.access.spacesOf(tx, access.userId)).map(space => space.id)
                        : this.spaceIdsFor(tx, machineId, access.userId, access.ownerUserId);
                });
                if (!this.requests.has(requestId) || this.peers.get(machineId) !== peer || this.stopped) return;
                if (
                    !this.send(peer, {
                        type: 'request',
                        id: requestId,
                        operation: route.operation,
                        method: route.method,
                        target: route.target,
                        transport: route.transport,
                        headers: pickHeaders(request.headers, REQUEST_HEADERS),
                        body: hasBody,
                        actor: {
                            userId: access.userId,
                            owner: access.access === 'owner',
                            spaceIds,
                        },
                    })
                )
                    this.cancel(requestId, new BackendError('conflict'));
                else if (hasBody) void this.upload(requestId, body, limit);
            } catch (error) {
                this.cancel(requestId, error);
            }
        };
        if (request.signal.aborted) this.cancel(requestId);
        else void begin();

        const idleSeconds = Math.max(
            60,
            Math.ceil((backendWorkspaceDeadlineMs(route.operation) + DEADLINE_MARGIN_MS) / 1000) + 10
        );
        keepOpen(isStream || idleSeconds > MAX_IDLE_SECONDS ? 0 : idleSeconds);
        return response;
    }

    private async finishEnsure(
        id: string,
        outcome: { ok: true; result: unknown } | { ok: false; error?: string }
    ): Promise<void> {
        const pending = this.ensures.get(id);
        if (!pending) return;
        try {
            await this.store.db.write(async tx => {
                await this.validateContext(
                    tx,
                    pending.token,
                    pending.machineId,
                    pending.ownerUserId,
                    pending.epochs,
                    pending.peer,
                    pending.policy
                );
                if (!(await this.store.access.canUseSpace(tx, pending.spaceId, pending.userId)))
                    throw new BackendError('not_found', 'Space not found');
                await this.store.spaceFor(
                    tx,
                    { backendId: this.store.backendId, kind: 'worker', machineId: pending.machineId },
                    pending.spaceId
                );
            });
            if (this.ensures.get(id) !== pending) return;
            this.ensures.delete(id);
            clearTimeout(pending.timer);
        } catch (error) {
            if (this.ensures.get(id) !== pending) return;
            this.ensures.delete(id);
            clearTimeout(pending.timer);
            pending.reject(error);
            return;
        }
        if (outcome.ok) pending.resolve(outcome.result as BackendSpaceEnsureResult);
        else pending.reject(new BackendError('conflict', outcome.error || 'Could not ensure Space folder'));
    }

    private async upload(requestId: string, body: ReadableStream<Uint8Array> | null, limit: number): Promise<void> {
        const p = this.requests.get(requestId);
        if (!p) return;
        let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
        const removeClose = p.upload.onClose(() => {
            void reader?.cancel().catch(() => {});
        });
        try {
            reader = body?.getReader();
            let total = 0;
            if (reader)
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    total += value.length;
                    if (total > limit) throw new BackendError('too_large');
                    for (let at = 0; at < value.length; at += CHUNK) {
                        const part = value.subarray(at, at + CHUNK);
                        if (!(await p.upload.take(part.length))) return;
                        await this.store.db.write(tx =>
                            this.validateContext(tx, p.token, p.machineId, p.ownerUserId, p.epochs, p.peer, p.policy)
                        );
                        if (
                            this.requests.get(requestId) !== p ||
                            this.peers.get(p.machineId) !== p.peer ||
                            this.stopped
                        )
                            return;
                        if (p.peer.send(encodeChunk(requestId, part)) === 0) throw new BackendError('conflict');
                    }
                }
            await this.store.db.write(tx =>
                this.validateContext(tx, p.token, p.machineId, p.ownerUserId, p.epochs, p.peer, p.policy)
            );
            if (this.requests.get(requestId) === p && this.peers.get(p.machineId) === p.peer && !this.stopped)
                this.send(p.peer, { type: 'end', id: requestId });
        } catch (error) {
            this.cancel(requestId, error);
        } finally {
            removeClose();
            void reader?.cancel().catch(() => {});
        }
    }

    private async respond(
        requestId: string,
        p: Pending,
        status: number,
        headers: Record<string, string>
    ): Promise<void> {
        try {
            await this.store.db.write(tx =>
                this.validateContext(tx, p.token, p.machineId, p.ownerUserId, p.epochs, p.peer, p.policy)
            );
        } catch {
            this.cancel(requestId);
            return;
        }
        if (this.requests.get(requestId) !== p || this.peers.get(p.machineId) !== p.peer || this.stopped) return;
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
                            await this.store.db.write(tx =>
                                this.validateContext(
                                    tx,
                                    p.token,
                                    p.machineId,
                                    p.ownerUserId,
                                    p.epochs,
                                    p.peer,
                                    p.policy
                                )
                            );
                            if (
                                this.requests.get(requestId) !== p ||
                                this.peers.get(p.machineId) !== p.peer ||
                                this.stopped
                            )
                                return;
                            if (result.done) {
                                controller.close();
                                this.finish(requestId);
                            } else controller.enqueue(result.value);
                        } catch (error) {
                            if (this.requests.has(requestId)) {
                                this.finish(requestId);
                                try {
                                    controller.error(error);
                                } catch {
                                    // Consumer may already have closed or errored the stream.
                                }
                            }
                        }
                    },
                    cancel: () => {
                        void reader.cancel().catch(() => {});
                        this.cancel(requestId);
                    },
                },
                new ByteLengthQueuingStrategy({ highWaterMark: 256 * 1024 })
            );
            p.resolve(new Response(stream, { status, headers }));
        }
        if (!p.hasBody) this.finish(requestId);
    }

    private async spaceEpochsFor(
        tx: BackendTransaction,
        machineId: string,
        userId: string,
        ownerUserId: string
    ): Promise<[string, number | null][]> {
        const granted = await tx.all<{ spaceId: string; archivedAt: number | bigint | null }>(
            'SELECT g."spaceId", s."archivedAt" FROM machine_grants g JOIN spaces s ON s.id=g."spaceId" WHERE g."machineId"=$1 ORDER BY g."spaceId"',
            [machineId]
        );
        const result: [string, number | null][] = [];
        for (const row of granted) {
            if (
                (await this.store.access.canUseSpace(tx, row.spaceId, userId)) &&
                (await this.store.access.canUseSpace(tx, row.spaceId, ownerUserId))
            )
                result.push([row.spaceId, row.archivedAt === null ? null : databaseNumber(row.archivedAt)]);
        }
        return result;
    }

    private async spaceIdsFor(
        tx: BackendTransaction,
        machineId: string,
        userId: string,
        ownerUserId: string
    ): Promise<string[]> {
        return (await this.spaceEpochsFor(tx, machineId, userId, ownerUserId))
            .filter(([, archivedAt]) => archivedAt === null)
            .map(([spaceId]) => spaceId);
    }

    private async epochs(
        tx: BackendTransaction,
        machineId: string,
        userId: string,
        ownerUserId: string,
        credentialId: string | null
    ): Promise<string> {
        const grant = await tx.one('SELECT epoch FROM workspace_grant_epochs WHERE "machineId"=$1 AND "userId"=$2', [
            machineId,
            userId,
        ]);
        const member = await tx.one('SELECT epoch FROM workspace_user_epochs WHERE "userId"=$1', [userId]);
        const owner = await tx.one('SELECT epoch FROM workspace_user_epochs WHERE "userId"=$1', [ownerUserId]);
        const controller = credentialId
            ? await tx.one('SELECT epoch FROM controller_epochs WHERE "machineId"=$1 AND "credentialId"=$2', [
                  machineId,
                  credentialId,
              ])
            : null;
        const spaceEpochs = await this.spaceEpochsFor(tx, machineId, userId, ownerUserId);
        const machineSpaces =
            userId === ownerUserId ? spaceEpochs.filter(([, archivedAt]) => archivedAt !== null) : spaceEpochs;
        const trust = await clientTrustEpoch(tx, userId, credentialId);
        return JSON.stringify([grant, member, owner, controller, machineSpaces, trust], (_, value) =>
            typeof value === 'bigint' ? value.toString() : value
        );
    }

    private async validateContext(
        tx: BackendTransaction,
        token: string,
        machineId: string,
        ownerUserId: string,
        epochs: string,
        peer: Peer,
        policy: BackendMachines
    ): Promise<void> {
        const actor = await this.store.authenticate(tx, token);
        const credentialId = await this.store.credentialId(tx, token);
        const access = await policy.authorizeWorkspace(tx, actor, machineId, credentialId);
        if (
            access.ownerUserId !== ownerUserId ||
            (await this.epochs(tx, machineId, access.userId, ownerUserId, credentialId)) !== epochs
        )
            throw new BackendError('forbidden');
        const worker = await this.store.authenticate(tx, peer.data.workspaceToken!);
        if (
            worker.kind !== 'worker' ||
            worker.machineId !== machineId ||
            this.peers.get(machineId) !== peer ||
            !peer.data.ready ||
            this.stopped
        )
            throw new BackendError('conflict');
    }

    private finish(requestId: string): Pending | undefined {
        const p = this.requests.get(requestId);
        if (!p) return;
        this.requests.delete(requestId);
        clearTimeout(p.timer);
        p.removeAbort();
        p.upload.close();
        return p;
    }

    private cancel(requestId: string, error?: unknown): void {
        const p = this.finish(requestId);
        if (!p) return;
        if (p.started) {
            this.interrupt(p);
        } else {
            p.download.fail(new Error('Cancelled'));
            p.reject(error instanceof BackendError ? error : new BackendError('conflict'));
        }
        this.send(p.peer, { type: 'cancel', id: requestId });
    }

    private interrupt(p: Pending, error?: Error): void {
        p.download.fail(error ?? new Error('Cancelled'));
        if (!p.hasBody) return;
        try {
            if (error) p.output?.error(error);
            else p.output?.close();
        } catch {
            // Consumer may already have closed or errored the stream.
        }
    }

    private send(peer: Peer, message: Record<string, unknown>): boolean {
        return (
            peer.send(
                JSON.stringify({ ...message, backendId: this.store.backendId, machineId: peer.data.machineId })
            ) !== 0
        );
    }

    sweep(): Promise<void> {
        if (this.sweeping) return this.sweeping;
        const run = this.runSweep();
        this.sweeping = run.finally(() => {
            this.sweeping = null;
        });
        return this.sweeping;
    }

    private async runSweep(): Promise<void> {
        const now = Date.now();
        for (const [machineId, peer] of this.peers) {
            if (this.stopped) return;
            try {
                await this.store.db.read(async tx => {
                    const actor = await this.store.authenticate(tx, peer.data.workspaceToken!);
                    if (actor.kind !== 'worker' || actor.machineId !== machineId) throw new BackendError('forbidden');
                });
            } catch {
                if (this.peers.get(machineId) !== peer) continue;
                peer.close(4001);
                this.close(peer);
            }
        }
        for (const [id, p] of this.requests) {
            if (this.stopped) return;
            try {
                if (now >= p.expiresAt) throw new Error('Stream expired');
                await this.store.db.write(tx =>
                    this.validateContext(tx, p.token, p.machineId, p.ownerUserId, p.epochs, p.peer, p.policy)
                );
            } catch {
                if (this.requests.get(id) === p) this.cancel(id);
            }
        }
        for (const [id, e] of this.ensures) {
            if (this.stopped) return;
            try {
                await this.store.db.write(async tx => {
                    await this.validateContext(tx, e.token, e.machineId, e.ownerUserId, e.epochs, e.peer, e.policy);
                    if (!(await this.store.access.canUseSpace(tx, e.spaceId, e.userId)))
                        throw new BackendError('forbidden');
                });
            } catch (error) {
                if (this.ensures.get(id) !== e) continue;
                clearTimeout(e.timer);
                this.ensures.delete(id);
                e.reject(error instanceof BackendError ? error : new BackendError('forbidden'));
            }
        }
    }

    stop(): void {
        this.stopped = true;
        clearInterval(this.timer);
        for (const id of [...this.requests.keys()]) this.cancel(id);
        for (const [id, e] of this.ensures) {
            clearTimeout(e.timer);
            this.ensures.delete(id);
            e.reject(new BackendError('conflict', 'Backend stopping'));
        }
        for (const peer of this.peers.values()) {
            this.close(peer);
            peer.close(1001);
        }
    }
}
