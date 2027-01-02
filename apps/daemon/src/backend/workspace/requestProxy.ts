import {
    AUTOMATION_ACCESS_REVISION,
    AUTOMATION_READINESS_OPERATION,
    AUTOMATION_RUNS_STOP_OPERATION,
    allowsAutomationCommand,
    allowsAutomationOperation,
    classifyBackendWorkspaceHttpRoute,
    classifyBackendWorkspaceRoute,
    daemonFailureEnvelope,
    getBackendWorkspaceOperation,
    isAutomationCloudOperation,
    isBackendWorkspaceLiveOperation,
    MEMBER_PROFILE_REVISION,
    REMOTE_BROWSER_CONTROL_OPERATION,
    REMOTE_BROWSER_TURN_REST,
    validateBackendWorkspaceJsonBody,
    WORKSPACE_INCOMPATIBLE_ERROR,
    workspaceCommandRevision,
} from '@clowdy/protocol';

import { BackendError, TooManyTunnelRequests } from '../errors';
import { acceptsGzip } from '../http/guards';
import { AUTOMATIONS_COMMIT_PROFILE } from '../store/serviceUsers';
import {
    authorizeTunnelWorkspace,
    TUNNEL_VALIDATION_CACHE_MS,
    type TunnelCaller,
    type TunnelHost,
    type TunnelPeer,
    validateTunnelContext,
} from './authorization';
import { foldersForPeer } from './previousAddresses';
import {
    BROWSER_WINDOW,
    CHUNK,
    Credit,
    type CreditedStream,
    creditedStream,
    encodeChunk,
    MAX_ACTOR_REQUESTS,
    MAX_ACTOR_STREAMS,
    MAX_MACHINE_REQUESTS,
    MAX_TUNNEL_REQUESTS,
    MAX_USER_REQUESTS,
    pickHeaders,
    REQUEST_HEADERS,
    RESPONSE_HEADERS,
    readCapped,
    requestWindow,
} from './wire';

import type {
    WorkerSpaceFolderAttachRequest,
    WorkerSpaceFolderPlaceRequest,
    WorkerSpaceFolderResetRequest,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendMachines } from '../machines';
import type { LiveRequestAuthority } from './executionGrants';

const DEADLINE_MARGIN_MS = 2000;
const MAX_IDLE_SECONDS = 250;
const MAX_STREAM_LIFETIME_MS = 12 * 60 * 60 * 1000;
const NO_BODY = new Set([204, 205, 304]);

/** The operations with the folders of a Space, whose repositories may have former addresses. */
const FOLDER_OPERATIONS: ReadonlySet<string> = new Set([
    'space-folders-place',
    'space-folders-attach',
    'space-folder-reset',
]);

function folderBodyForPeer(peer: TunnelPeer, canonical: string): string {
    const body = JSON.parse(canonical) as
        | WorkerSpaceFolderPlaceRequest
        | WorkerSpaceFolderAttachRequest
        | WorkerSpaceFolderResetRequest;
    return JSON.stringify({ ...body, folders: foldersForPeer(peer, body.folders) });
}

/** Who a member is in the commits the device makes for them; `null` for an account with no verified email. */
async function commitProfile(tx: BackendTransaction, userId: string): Promise<{ name: string; email: string } | null> {
    return (
        (await tx.one<{ name: string; email: string }>(
            'SELECT u.name, e.email FROM users u JOIN account_emails e ON e."userId"=u.id WHERE u.id=$1',
            [userId]
        )) ?? null
    );
}

/** The person behind a request made as the Automations account, as Cloud knows them: nothing of it is taken from the request. */
async function personOf(tx: BackendTransaction, userId: string): Promise<{ userId: string; name: string }> {
    const user = await tx.one<{ name: string }>('SELECT name FROM users WHERE id=$1', [userId]);
    if (!user) throw new BackendError('forbidden');
    return { userId, name: user.name };
}

interface PendingRequest {
    policy: BackendMachines;
    token: TunnelCaller;
    credentialId: string | null;
    userId: string;
    /** Whose quota it takes: the person behind a connection of the Automations account, else the user. */
    countedAs: string;
    ownerUserId: string;
    owner: boolean;
    clientIdentity: string;
    opaqueClientId: string;
    machineId: string;
    epochs: string;
    peer: TunnelPeer;
    upload: Credit;
    download: CreditedStream;
    stream: boolean;
    window: number;
    expiresAt: number;
    started: boolean;
    hasBody?: boolean;
    lastValidatedAt: number;
    output?: ReadableStreamDefaultController<Uint8Array>;
    removeAbort: () => void;
    resolve: (response: Response) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
}

/** What a check of a request decides on, besides the connection of its device. */
const contextKey = ({ token, machineId, ownerUserId, epochs }: PendingRequest): string =>
    JSON.stringify([token, machineId, ownerUserId, epochs]);

/** A device sends its JSON as it is, and a Space with thousands of chats is megabytes of it to a phone. */
function compressed(request: Request, answer: Response): Response {
    if (!answer.body || !answer.headers.get('content-type')?.startsWith('application/json') || !acceptsGzip(request))
        return answer;
    const headers = new Headers(answer.headers);
    headers.set('content-encoding', 'gzip');
    headers.append('vary', 'Accept-Encoding');
    const gzip = new CompressionStream('gzip') as ReadableWritablePair<Uint8Array, Uint8Array>;
    return new Response(answer.body.pipeThrough(gzip), { status: answer.status, headers });
}

/**
 * Forwards allowlisted HTTP, SSE, and WebSocket-bridged requests over a live workspace tunnel peer
 * with credit-based streaming, per-actor quotas, and continuous revocation-epoch validation.
 */
export class TunnelRequestProxy {
    private requests = new Map<string, PendingRequest>();
    private validationEpoch = 0;
    /** The checks being read now, by what they decide on. Requests of one client to one machine have the same answer and share the read. */
    private validations = new Map<string, { peer: TunnelPeer; epoch: number; run: Promise<number> }>();

    constructor(private readonly host: TunnelHost) {}

    async request(
        token: TunnelCaller,
        machineId: string,
        request: Request,
        rest: string,
        search: string,
        keepOpen: (idleSeconds: number) => void,
        websocket: boolean,
        policy: BackendMachines
    ): Promise<Response> {
        const authorized = await authorizeTunnelWorkspace(this.host.store, policy, token, machineId);
        const { access, epochs, desktopClient, clientIdentity, credentialId, automations } = authorized;
        const opaqueClientId = this.host.opaqueClientId(machineId, access.userId, clientIdentity);
        // Told at once: a client asking why its socket was refused (a plain request to the socket's route), and a desktop that holds back a message
        // it can send without this answer.
        const urgent = (rest === 'interactive' && !websocket) || rest === REMOTE_BROWSER_TURN_REST;
        if (!urgent && !this.host.getPeer(machineId)?.data.ready)
            await this.host.awaitReturn(machineId, access.userId, request.signal);
        const peer = this.host.getPeer(machineId);
        if (!peer?.data.ready) throw new BackendError('conflict', 'The machine is offline');

        let target = `/v1/${rest}${search}`;
        const lastEventId = request.headers.get('last-event-id');
        if (rest === 'events' && lastEventId !== null && !new URLSearchParams(search).has('cursor'))
            target += `${search ? '&' : '?'}cursor=${encodeURIComponent(lastEventId.trim())}`;

        const route = websocket
            ? classifyBackendWorkspaceRoute('GET', target, 'websocket')
            : classifyBackendWorkspaceHttpRoute(request.method, target);
        if (!route || !isBackendWorkspaceLiveOperation(route.operation))
            throw new BackendError('invalid', 'This daemon request is not supported');
        if (automations) {
            // Without a Space there is nothing to work in: the device can only be asked whether it is ready. A stop is an entry of its own and nothing else is.
            const isStop = route.operation === AUTOMATION_RUNS_STOP_OPERATION;
            const isReachable =
                automations.stop === isStop &&
                (isStop || automations.spaceId !== undefined || route.operation === AUTOMATION_READINESS_OPERATION);
            if (!isReachable || !allowsAutomationOperation(automations.caller, route.operation))
                throw new BackendError('forbidden', 'Automation chats do not give access to this');
            // The worker of an older device would take the request for one of an ordinary member.
            if ((peer.data.workspaceRevision ?? 0) < AUTOMATION_ACCESS_REVISION)
                throw new BackendError('conflict', 'The device needs a newer version of Clowdy');
        } else if (isAutomationCloudOperation(route.operation)) throw new BackendError('forbidden');
        if (
            !peer.data.operations?.includes(route.operation) ||
            ((route.operation === 'hosted-browser-target' || route.operation === REMOTE_BROWSER_CONTROL_OPERATION) &&
                (peer.data.executionGrantVersion ?? 0) < 1)
        ) {
            if (route.operation === 'health')
                return Response.json(
                    { error: WORKSPACE_INCOMPATIBLE_ERROR },
                    { status: 409, headers: { 'cache-control': 'no-store' } }
                );
            throw new BackendError('invalid', 'This machine does not support this daemon request');
        }
        const spec = getBackendWorkspaceOperation(route.operation);
        if (spec.ownerOnly && access.access !== 'owner')
            throw new BackendError('forbidden', 'Only the machine owner can access this endpoint');
        // The worker of an older device takes it from its owner alone, and would say only that.
        if (access.access !== 'owner' && (peer.data.workspaceRevision ?? 0) < spec.memberSince)
            return Response.json(
                daemonFailureEnvelope('unavailable', 'This machine does not support this daemon request', undefined, {
                    reason: 'unsupported',
                }),
                { status: 501, headers: { 'cache-control': 'no-store' } }
            );
        if (spec.desktopOnly && !desktopClient)
            throw new BackendError('forbidden', 'Only an approved desktop client can access this endpoint');

        const kind = spec.body;
        const hasBody = kind !== 'none';
        for (const name of REQUEST_HEADERS) {
            const value = request.headers.get(name);
            if (value !== null && (value.length > 1024 || /[\r\n]/.test(value))) throw new BackendError('invalid');
        }
        const limit = route.transport === 'websocket' ? Infinity : spec.maxBodyBytes;
        if (hasBody && Number(request.headers.get('content-length') ?? 0) > limit) throw new BackendError('too_large');

        // Each kind of question of Cloud itself has places of its own, so what it holds open for news never keeps a start out.
        const countedAs =
            automations?.caller === 'cloud' ? `${authorized.countedAs}:${route.operation}` : authorized.countedAs;
        let onMachine = 0;
        let forActor = 0;
        let actorStreams = 0;
        let forUser = 0;
        for (const p of this.requests.values()) {
            if (p.peer === peer) onMachine++;
            if (p.countedAs === countedAs) forUser++;
            if (p.machineId === machineId && p.countedAs === countedAs) {
                forActor++;
                if (p.stream) actorStreams++;
            }
        }
        const isStream = route.transport !== 'http';
        if (
            this.requests.size >= MAX_TUNNEL_REQUESTS ||
            onMachine >= MAX_MACHINE_REQUESTS ||
            forActor >= MAX_ACTOR_REQUESTS ||
            forUser >= MAX_USER_REQUESTS ||
            (isStream && actorStreams >= MAX_ACTOR_STREAMS)
        )
            throw new TooManyTunnelRequests();

        const requestId = crypto.randomUUID();
        const window = requestWindow(route.operation);
        const bodyAbort = new AbortController();
        const onAbort = () => this.cancel(requestId);
        const response = new Promise<Response>((resolve, reject) => {
            const pending: PendingRequest = {
                policy,
                token,
                credentialId,
                userId: access.userId,
                countedAs,
                ownerUserId: access.ownerUserId,
                owner: access.access === 'owner',
                clientIdentity,
                opaqueClientId,
                machineId,
                epochs,
                peer,
                upload: new Credit(window),
                download: creditedStream(
                    bytes => this.host.send(peer, { type: 'credit', id: requestId, bytes }),
                    () => this.cancel(requestId),
                    window
                ),
                stream: isStream,
                window,
                expiresAt: isStream ? Date.now() + MAX_STREAM_LIFETIME_MS : Number.POSITIVE_INFINITY,
                started: false,
                lastValidatedAt: 0,
                removeAbort: () => {
                    bodyAbort.abort();
                    request.signal.removeEventListener('abort', onAbort);
                },
                resolve,
                reject,
                timer: setTimeout(
                    () => this.cancel(requestId, new BackendError('conflict', 'The machine did not answer')),
                    spec.deadlineMs + DEADLINE_MARGIN_MS
                ),
            };
            this.requests.set(requestId, pending);
        });
        request.signal.addEventListener('abort', onAbort, { once: true });

        const begin = async () => {
            try {
                let body = request.body;
                let linkedProjectAdd: { requestId: string; backendId: string; spaceId: string } | undefined;
                if (kind === 'json') {
                    const read = await readCapped(body, limit, bodyAbort.signal);
                    if (!this.requests.has(requestId)) return;
                    if (read === 'too_large') throw new BackendError('too_large');
                    const checked: ReturnType<typeof validateBackendWorkspaceJsonBody> =
                        read === 'failed'
                            ? { ok: false, reason: 'invalid' }
                            : validateBackendWorkspaceJsonBody(route.operation, read.text, access.access === 'owner');
                    if (!checked.ok) {
                        if (route.operation === 'workspace-command') {
                            const p = this.finish(requestId);
                            if (p) {
                                p.download.end();
                                const code = checked.reason === 'owner_only' ? 'unauthorized' : 'invalid';
                                const status = checked.reason === 'owner_only' ? 403 : 400;
                                const message =
                                    checked.message ??
                                    (checked.reason === 'owner_only'
                                        ? 'Only the machine owner can run this command'
                                        : 'This daemon request body is not supported');
                                p.resolve(
                                    Response.json(
                                        daemonFailureEnvelope(
                                            code,
                                            message,
                                            undefined,
                                            undefined,
                                            checked.requestId ?? ''
                                        ),
                                        { status }
                                    )
                                );
                            }
                            return;
                        }
                        throw checked.reason === 'owner_only'
                            ? new BackendError('forbidden', 'Only the machine owner can run this command')
                            : new BackendError('invalid', 'This daemon request body is not supported');
                    }
                    if (route.operation === 'workspace-command') {
                        const parsedCommand = JSON.parse(checked.canonical) as {
                            type?: unknown;
                            requestId?: string;
                            backend?: { backendId: string; spaceId: string };
                        };
                        if (automations && !allowsAutomationCommand(automations.caller, parsedCommand))
                            throw new BackendError('forbidden', 'Automation chats do not take this command');
                        // The worker of an older device would drop it without saying why.
                        if ((peer.data.workspaceRevision ?? 0) < workspaceCommandRevision(parsedCommand)) {
                            const p = this.finish(requestId);
                            if (p) {
                                p.download.end();
                                p.resolve(
                                    Response.json(
                                        daemonFailureEnvelope(
                                            'unavailable',
                                            'This daemon request body is not supported',
                                            undefined,
                                            { reason: 'unsupported' },
                                            parsedCommand.requestId ?? ''
                                        ),
                                        { status: 501 }
                                    )
                                );
                            }
                            return;
                        }
                        if (parsedCommand.type === 'project.add' && parsedCommand.backend) {
                            linkedProjectAdd = {
                                requestId: parsedCommand.requestId ?? '',
                                backendId: parsedCommand.backend.backendId,
                                spaceId: parsedCommand.backend.spaceId,
                            };
                        }
                    }
                    body = new Response(
                        FOLDER_OPERATIONS.has(route.operation)
                            ? folderBodyForPeer(peer, checked.canonical)
                            : checked.canonical
                    ).body;
                }
                const pending = this.requests.get(requestId);
                if (!pending) return;
                const validationEpoch = this.validationEpoch;
                const wantsProfile =
                    access.access !== 'owner' && (peer.data.workspaceRevision ?? 0) >= MEMBER_PROFILE_REVISION;
                const { spaceIds, profile, person } = await this.host.store.db.write(async tx => {
                    await validateTunnelContext(
                        tx,
                        this.host,
                        token,
                        machineId,
                        access.ownerUserId,
                        epochs,
                        peer,
                        policy
                    );
                    if (automations)
                        return {
                            spaceIds: automations.spaceId === undefined ? [] : [automations.spaceId],
                            profile: AUTOMATIONS_COMMIT_PROFILE,
                            person: automations.caller === 'member' ? await personOf(tx, countedAs) : undefined,
                        };
                    const spaces = await this.host.store.access.spacesOf(tx, access.userId);
                    const usableTeams = new Set(access.usableTeamIds === 'all' ? [] : access.usableTeamIds);
                    return {
                        spaceIds: spaces
                            .filter(space => access.access === 'owner' || usableTeams.has(space.teamId))
                            .map(space => space.id),
                        profile: wantsProfile ? await commitProfile(tx, access.userId) : undefined,
                        person: undefined,
                    };
                });
                if (this.validationEpoch === validationEpoch) pending.lastValidatedAt = Date.now();
                if (
                    this.requests.get(requestId) !== pending ||
                    this.host.getPeer(machineId) !== peer ||
                    this.host.isStopped()
                )
                    return;
                if (
                    linkedProjectAdd &&
                    (access.access !== 'owner' ||
                        linkedProjectAdd.backendId !== this.host.store.backendId ||
                        !spaceIds.includes(linkedProjectAdd.spaceId))
                ) {
                    const p = this.finish(requestId);
                    if (p) {
                        p.download.end();
                        p.resolve(
                            Response.json(
                                daemonFailureEnvelope(
                                    'unauthorized',
                                    'This Space is unavailable through the selected backend',
                                    undefined,
                                    undefined,
                                    linkedProjectAdd.requestId
                                ),
                                { status: 403 }
                            )
                        );
                    }
                    return;
                }
                if (
                    !this.host.send(peer, {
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
                            ...(profile !== undefined && access.access !== 'owner' && { profile }),
                            ...(automations
                                ? { automations: automations.caller, ...(person && { person }) }
                                : (peer.data.executionGrantVersion ?? 0) >= 1 && { clientId: opaqueClientId }),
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

        const idleSeconds = Math.max(60, Math.ceil((spec.deadlineMs + DEADLINE_MARGIN_MS) / 1000) + 10);
        keepOpen(isStream || idleSeconds > MAX_IDLE_SECONDS ? 0 : idleSeconds);
        const answer = await response;
        if (isStream) return answer;
        if (route.operation !== 'health' || !answer.ok) return compressed(request, answer);

        const health = await readCapped(answer.body, 16 * 1024, request.signal);
        if (typeof health === 'string')
            throw new BackendError('conflict', 'The machine did not answer its health check');
        let native: unknown;
        try {
            native = JSON.parse(health.text);
        } catch {
            throw new BackendError('conflict', 'The machine did not answer its health check');
        }
        if (!native || typeof native !== 'object' || !('ok' in native) || native.ok !== true)
            throw new BackendError('conflict', 'The machine did not answer its health check');

        // The answer has already passed workspace authorization and the worker's live native health handler.
        return Response.json(
            {
                ...native,
                workspace: { operations: peer.data.operations, revision: peer.data.workspaceRevision ?? 0 },
            },
            { headers: { 'cache-control': 'no-store' } }
        );
    }

    async handleBinaryChunk(peer: TunnelPeer, id: string, payload: Uint8Array): Promise<void> {
        const p = this.requests.get(id);
        if (!p) return;
        if (p.peer !== peer) throw new Error();
        try {
            await this.ensureContextFresh(p, peer);
        } catch {
            if (this.requests.get(id) === p) this.cancel(id);
            return;
        }
        if (this.requests.get(id) !== p) return;
        if (p.peer !== peer || !p.started || !p.download.push(payload)) throw new Error();
    }

    async handleControlMessage(peer: TunnelPeer, message: Record<string, unknown> & { id: string }): Promise<void> {
        const p = this.requests.get(message.id);
        if (!p) return;
        if (p.peer !== peer) throw new Error();
        if (message.type === 'response') {
            if (
                p.started ||
                typeof message.status !== 'number' ||
                !Number.isInteger(message.status) ||
                message.status < 200 ||
                message.status > 599
            )
                throw new Error();
            await this.respond(message.id, p, message.status, pickHeaders(message.headers, RESPONSE_HEADERS));
            return;
        }
        try {
            await this.ensureContextFresh(p, peer);
        } catch {
            if (this.requests.get(message.id) === p) this.cancel(message.id);
            return;
        }
        if (this.requests.get(message.id) !== p) return;
        if (message.type === 'credit') {
            if (typeof message.bytes !== 'number' || !p.upload.grant(message.bytes)) throw new Error();
        } else if (message.type === 'end') {
            if (!p.started) throw new Error();
            p.download.end();
            if (!p.hasBody) this.finish(message.id);
        } else if (message.type === 'error') {
            this.finish(message.id);
            if (p.started) this.interrupt(p, new Error('Worker stream error'));
            else
                p.resolve(
                    Response.json(daemonFailureEnvelope('unavailable', 'The machine could not complete the request'), {
                        status: 502,
                    })
                );
        } else throw new Error();
    }

    /** Returns the verified backend-private authority for an active request on `peer`, or `undefined`. */
    getLiveRequestAuthority(peer: TunnelPeer, requestId: string): LiveRequestAuthority | undefined {
        const p = this.requests.get(requestId);
        // A chat of the Automations account never borrows the browser of a client.
        if (!p || p.peer !== peer || typeof p.token !== 'string') return undefined;
        return {
            policy: p.policy,
            token: p.token,
            credentialId: p.credentialId,
            userId: p.userId,
            ownerUserId: p.ownerUserId,
            owner: p.owner,
            clientIdentity: p.clientIdentity,
            opaqueClientId: p.opaqueClientId,
            machineId: p.machineId,
            epochs: p.epochs,
            peer: p.peer,
        };
    }

    /** True while `requestId` is still an active pending request on `peer`. */
    isRequestLive(peer: TunnelPeer, requestId: string): boolean {
        const p = this.requests.get(requestId);
        return !!p && p.peer === peer;
    }

    /** Requests on `peer` that carry a browser. */
    openBrowsers(peer: TunnelPeer): number {
        let count = 0;
        for (const p of this.requests.values()) if (p.peer === peer && p.window === BROWSER_WINDOW) count++;
        return count;
    }

    /** Clears cached context validation timestamps so the next chunk or control frame re-validates immediately. */
    invalidateValidationCache(machineId?: string): void {
        this.validationEpoch++;
        for (const p of this.requests.values()) {
            if (machineId === undefined || p.machineId === machineId) {
                p.lastValidatedAt = 0;
            }
        }
    }

    closePeer(peer: TunnelPeer): void {
        for (const [id, p] of this.requests) if (p.peer === peer) this.cancel(id);
    }

    /**
     * Checks every open request again, each group with one context once. It always starts a read of its own, since one that runs already may have
     * begun before the change the sweep is for. Reads take no backend-wide lock, so a check of many streams holds up no write.
     */
    async sweep(now: number): Promise<void> {
        const groups = new Map<string, [string, PendingRequest][]>();
        for (const entry of this.requests) {
            const [id, p] = entry;
            if (now >= p.expiresAt) {
                this.cancel(id);
                continue;
            }
            const key = contextKey(p);
            groups.set(key, [...(groups.get(key) ?? []), entry]);
        }
        for (const group of groups.values()) {
            if (this.host.isStopped()) return;
            const [, first] = group[0]!;
            const validationEpoch = this.validationEpoch;
            try {
                const readAt = await this.validate(first, first.peer);
                if (this.validationEpoch === validationEpoch) for (const [, p] of group) p.lastValidatedAt = readAt;
            } catch {
                for (const [id, p] of group) {
                    p.lastValidatedAt = 0;
                    if (this.requests.get(id) === p) this.cancel(id);
                }
            }
        }
    }

    stop(): void {
        for (const id of [...this.requests.keys()]) this.cancel(id);
    }

    /** Reads the whole authorization of a request and answers when that read began. Later callers with the same context join it. */
    private validate(p: PendingRequest, peer: TunnelPeer): Promise<number> {
        const key = contextKey(p);
        const readAt = Date.now();
        const run = this.host.store.db
            .read(tx =>
                validateTunnelContext(tx, this.host, p.token, p.machineId, p.ownerUserId, p.epochs, peer, p.policy)
            )
            .then(() => readAt)
            .finally(() => {
                if (this.validations.get(key)?.run === run) this.validations.delete(key);
            });
        this.validations.set(key, { peer, epoch: this.validationEpoch, run });
        return run;
    }

    /**
     * Reuses a recent authorization check within `TUNNEL_VALIDATION_CACHE_MS` and joins one that is being read; `begin()` and `respond()` still run
     * unconditional write-serialized checks.
     */
    private async ensureContextFresh(p: PendingRequest, peer: TunnelPeer): Promise<void> {
        for (;;) {
            if (this.host.isStopped() || this.host.getPeer(p.machineId) !== peer || !peer.data.ready) {
                throw new BackendError('conflict');
            }
            if (Date.now() - p.lastValidatedAt < TUNNEL_VALIDATION_CACHE_MS) {
                return;
            }
            const validationEpoch = this.validationEpoch;
            const current = this.validations.get(contextKey(p));
            const isCurrent = current?.peer === peer && current.epoch === validationEpoch;
            try {
                const readAt = await (isCurrent ? current.run : this.validate(p, peer));
                if (this.validationEpoch === validationEpoch) p.lastValidatedAt = readAt;
            } catch (error) {
                p.lastValidatedAt = 0;
                throw error;
            }
            if (this.validationEpoch === validationEpoch) return;
        }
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
                        await this.ensureContextFresh(p, p.peer);
                        if (
                            this.requests.get(requestId) !== p ||
                            this.host.getPeer(p.machineId) !== p.peer ||
                            this.host.isStopped()
                        )
                            return;
                        if (p.peer.send(encodeChunk(requestId, part)) === 0) throw new BackendError('conflict');
                    }
                }
            await this.ensureContextFresh(p, p.peer);
            if (
                this.requests.get(requestId) === p &&
                this.host.getPeer(p.machineId) === p.peer &&
                !this.host.isStopped()
            )
                this.host.send(p.peer, { type: 'end', id: requestId });
        } catch (error) {
            this.cancel(requestId, error);
        } finally {
            removeClose();
            void reader?.cancel().catch(() => {});
        }
    }

    private async respond(
        requestId: string,
        p: PendingRequest,
        status: number,
        headers: Record<string, string>
    ): Promise<void> {
        const validationEpoch = this.validationEpoch;
        try {
            await this.host.store.db.write(tx =>
                validateTunnelContext(tx, this.host, p.token, p.machineId, p.ownerUserId, p.epochs, p.peer, p.policy)
            );
            if (this.validationEpoch === validationEpoch) p.lastValidatedAt = Date.now();
        } catch {
            p.lastValidatedAt = 0;
            this.cancel(requestId);
            return;
        }
        if (this.requests.get(requestId) !== p || this.host.getPeer(p.machineId) !== p.peer || this.host.isStopped())
            return;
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
                            await this.ensureContextFresh(p, p.peer);
                            if (
                                this.requests.get(requestId) !== p ||
                                this.host.getPeer(p.machineId) !== p.peer ||
                                this.host.isStopped()
                            )
                                return;
                            if (result.done) {
                                controller.close();
                                this.finish(requestId);
                            } else controller.enqueue(result.value);
                        } catch (error) {
                            if (this.requests.get(requestId) === p) {
                                p.output = undefined;
                                this.cancel(requestId);
                                void reader.cancel().catch(() => {});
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

    private finish(requestId: string): PendingRequest | undefined {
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
        this.host.send(p.peer, { type: 'cancel', id: requestId });
    }

    private interrupt(p: PendingRequest, error?: Error): void {
        p.download.fail(error ?? new Error('Cancelled'));
        if (!p.hasBody) return;
        try {
            if (error) p.output?.error(error);
            else p.output?.close();
        } catch {
            // Consumer may already have closed or errored the stream.
        }
    }
}
