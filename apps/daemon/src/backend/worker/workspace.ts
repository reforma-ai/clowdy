import {
    type AutomationCaller,
    type BackendSpaceEnsureResult,
    type BackendWorkspaceLiveOperation,
    type BackendWorkspaceRoute,
    backendWorkspaceBody,
    backendWorkspaceDeadlineMs,
    backendWorkspaceMaxBodyBytes,
    classifyBackendWorkspaceRoute,
    daemonFailureEnvelope,
    isOpaqueClientId,
    messageAuthorSchema,
    negotiateBackendWorkspaceOperations,
    negotiateExecutionGrantVersion,
    REMOTE_BROWSER_CONTROL_OPERATION,
    REMOTE_BROWSER_TURN_OPERATION,
    SSH_RELAY_OPERATION,
    validateBackendWorkspaceJsonBody,
    WORKSPACE_CONTRACT_REVISION,
} from '@clowdy/protocol';

import { gitProfile } from '../../git/memberIdentity';
import {
    Credit,
    type CreditedStream,
    creditedStream,
    decodeChunk,
    isRequestId,
    MAX_CONTROL,
    MAX_ENSURE_CONTROL,
    MAX_MACHINE_REQUESTS,
    pickHeaders,
    pump,
    REQUEST_HEADERS,
    RESPONSE_HEADERS,
    readCapped,
    requestWindow,
} from '../workspace/wire';
import { type WorkerExecutionGrantChannel, WorkerExecutionGrantClient } from './executionGrants';
import { startSocketHeartbeat } from './heartbeat';
import { ReconnectDelay } from './reconnectDelay';

import type { MessageAuthor } from '@clowdy/protocol';
import type { MemberProfile } from '../../db/memberProfiles';
import type { SpaceEnsurePayload } from './spaceEnsure';
import type { WorkerMembership } from './store';

export interface TunnelActor {
    userId: string;
    owner: boolean;
    spaceIds: string[];
    /** Backend-derived opaque originating client identity (`cli_<32-hex>`), present when negotiated. */
    clientId?: string;
    /** Who the member is in commits, as the backend says; `null` when it knows no email of theirs. Absent for the owner and from an older backend. */
    profile?: MemberProfile | null;
    /** The request is made as the Automations account (or as the owner, in a Personal organization), by a person with access to the Space or by Cloud. */
    automations?: AutomationCaller;
    /** The person behind such a request, as the backend says. Always there for a `member`. */
    person?: MessageAuthor;
}

export type WorkspaceLocalFetch = (
    route: BackendWorkspaceRoute,
    init: {
        headers: Record<string, string>;
        body?: ReadableStream<Uint8Array> | string;
        signal: AbortSignal;
        membership?: WorkerMembership;
        actor?: TunnelActor;
        requestId?: string;
        executionGrants?: WorkerExecutionGrantChannel;
        operations?: readonly BackendWorkspaceLiveOperation[];
    }
) => Promise<Response>;

export type WorkspaceSpaceEnsure = (
    membership: WorkerMembership,
    payload: SpaceEnsurePayload
) => Promise<BackendSpaceEnsureResult>;

interface Active {
    abort: AbortController;
    credit: Credit;
    upload?: CreditedStream;
}

function parseActor(raw: unknown, executionGrantVersion: number): TunnelActor | null {
    if (!raw || typeof raw !== 'object') return null;
    const candidate = raw as {
        userId?: unknown;
        owner?: unknown;
        spaceIds?: unknown;
        clientId?: unknown;
        profile?: unknown;
        automations?: unknown;
        person?: unknown;
    };
    if (typeof candidate.userId !== 'string' || !candidate.userId || typeof candidate.owner !== 'boolean') {
        return null;
    }
    if (!Array.isArray(candidate.spaceIds) || !candidate.spaceIds.every(id => typeof id === 'string')) {
        return null;
    }
    if (candidate.clientId !== undefined && (executionGrantVersion < 1 || !isOpaqueClientId(candidate.clientId))) {
        return null;
    }
    const { automations } = candidate;
    // A word this version does not know is refused, never read as an ordinary request.
    if (automations !== undefined && automations !== 'member' && automations !== 'cloud') return null;
    const person = automations === 'member' ? messageAuthorSchema.safeParse(candidate.person) : undefined;
    if (person && !person.success) return null;
    const profile = candidate.owner || candidate.profile === undefined ? undefined : gitProfile(candidate.profile);
    return {
        userId: candidate.userId,
        owner: candidate.owner,
        spaceIds: candidate.spaceIds,
        ...(candidate.clientId !== undefined && { clientId: candidate.clientId }),
        ...(profile !== undefined && { profile }),
        ...(automations !== undefined && { automations }),
        ...(person && { person: person.data }),
    };
}

export interface ConnectWorkspaceOptions {
    backoffMs?: number;
    maxBackoffMs?: number;
    /** Advertises and admits `hosted-browser-target` only when `true` and `executionGrantVersion >= 1` is negotiated. */
    hostedBrowserTargets?: boolean;
    /** Advertises and admits `remote-browser-control` only when `true` and `executionGrantVersion >= 1` is negotiated. */
    remoteBrowserControl?: boolean;
    /** Advertises and admits `ssh-agent-relay`: this machine has stand-in SSH agents that can ask a desktop. */
    sshAgentRelay?: boolean;
}

export function connectWorkspace(
    m: WorkerMembership,
    local: WorkspaceLocalFetch,
    spaceEnsure?: WorkspaceSpaceEnsure,
    options?: ConnectWorkspaceOptions
): () => void {
    const delay = new ReconnectDelay(options?.backoffMs ?? 500, options?.maxBackoffMs ?? 30_000);
    let stopped = false;
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let stopHeartbeat: (() => void) | undefined;
    let closeGrantClient: (() => void) | undefined;
    const active = new Map<string, Active>();
    const cancelAll = () => {
        closeGrantClient?.();
        closeGrantClient = undefined;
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
        stopHeartbeat?.();
        const heartbeat = startSocketHeartbeat(current as unknown as Parameters<typeof startSocketHeartbeat>[0]);
        stopHeartbeat = heartbeat.stop;
        let bound = false;
        let operations: readonly BackendWorkspaceLiveOperation[] = [];
        let executionGrantVersion = 0;
        let grantClient = new WorkerExecutionGrantClient(m.backendId, m.machineId, false, () => false);
        closeGrantClient = () => grantClient.closeAll();
        const send = (frame: string | Uint8Array<ArrayBuffer>) => {
            if (current.readyState !== WebSocket.OPEN) return false;
            current.send(frame);
            return true;
        };
        const finish = (id: string, type: 'end' | 'error') => {
            if (!active.delete(id)) return;
            send(JSON.stringify({ type, id, backendId: m.backendId, machineId: m.machineId }));
        };
        const respond = async (id: string, entry: Active, response: Response) => {
            send(
                JSON.stringify({
                    type: 'response',
                    id,
                    backendId: m.backendId,
                    machineId: m.machineId,
                    status: response.status,
                    headers: pickHeaders(response.headers, RESPONSE_HEADERS),
                })
            );
            const sent = response.body ? await pump(response.body, entry.credit, frame => send(frame), id) : 'done';
            if (!entry.abort.signal.aborted) finish(id, sent === 'done' ? 'end' : 'error');
        };
        const serve = async (
            id: string,
            route: BackendWorkspaceRoute,
            headers: Record<string, string>,
            actor: TunnelActor
        ) => {
            const entry = active.get(id)!;
            const deadline = setTimeout(() => entry.abort.abort(), backendWorkspaceDeadlineMs(route.operation));
            try {
                if (route.ownerOnly && !actor.owner) {
                    const denied = Response.json(
                        daemonFailureEnvelope('unauthorized', 'Only the machine owner can access this endpoint'),
                        { status: 403 }
                    );
                    await respond(id, entry, denied);
                    return;
                }
                let body: ReadableStream<Uint8Array> | string | undefined = entry.upload?.stream;
                if (body && backendWorkspaceBody(route.operation) === 'json') {
                    const maxJson = backendWorkspaceMaxBodyBytes(route.operation);
                    const read = await readCapped(entry.upload!.stream, maxJson);
                    if (entry.abort.signal.aborted) return;
                    const checked: ReturnType<typeof validateBackendWorkspaceJsonBody> =
                        typeof read === 'object'
                            ? validateBackendWorkspaceJsonBody(route.operation, read.text, actor.owner)
                            : { ok: false, reason: 'invalid' };
                    if (!checked.ok) {
                        const code = checked.reason === 'owner_only' ? 'unauthorized' : 'invalid';
                        const status = checked.reason === 'owner_only' ? 403 : 400;
                        const message =
                            checked.message ??
                            (checked.reason === 'owner_only'
                                ? 'Only the machine owner can run this command'
                                : 'This daemon request body is not supported');
                        const commandRequestId =
                            route.operation === 'workspace-command' ? (checked.requestId ?? '') : undefined;
                        await respond(
                            id,
                            entry,
                            Response.json(
                                daemonFailureEnvelope(code, message, undefined, undefined, commandRequestId),
                                { status }
                            )
                        );
                        return;
                    }
                    body = checked.canonical;
                    headers = { 'content-type': 'application/json' };
                }
                const response = await local(route, {
                    headers,
                    ...(body !== undefined && { body }),
                    signal: entry.abort.signal,
                    membership: m,
                    actor,
                    requestId: id,
                    executionGrants: grantClient,
                    operations,
                });
                await grantClient.waitPendingForRequest(id);
                clearTimeout(deadline);
                if (entry.abort.signal.aborted) return;
                await respond(id, entry, response);
            } catch {
                finish(id, 'error');
            } finally {
                clearTimeout(deadline);
                entry.abort.abort();
                entry.credit.close();
                entry.upload?.end();
            }
        };
        const handleEnsure = async (msg: Record<string, unknown>) => {
            const id = msg.id as string;
            if (!spaceEnsure) {
                send(
                    JSON.stringify({
                        type: 'space-ensure-result',
                        id,
                        backendId: m.backendId,
                        machineId: m.machineId,
                        ok: false,
                        error: 'Space provisioning is unavailable',
                    })
                );
                return;
            }
            try {
                const payload: SpaceEnsurePayload = {
                    spaceId: String(msg.spaceId ?? ''),
                    spaceName: String(msg.spaceName ?? ''),
                    folders: Array.isArray(msg.folders) ? msg.folders : [],
                    owner: msg.owner === true,
                    ...(msg.personal === true && { personal: true }),
                    ...(msg.gitIdentities && typeof msg.gitIdentities === 'object'
                        ? { gitIdentities: msg.gitIdentities as Record<string, 'team' | 'personal'> }
                        : {}),
                };
                const result = await spaceEnsure(m, payload);
                send(
                    JSON.stringify({
                        type: 'space-ensure-result',
                        id,
                        backendId: m.backendId,
                        machineId: m.machineId,
                        ok: true,
                        result,
                    })
                );
            } catch (error) {
                send(
                    JSON.stringify({
                        type: 'space-ensure-result',
                        id,
                        backendId: m.backendId,
                        machineId: m.machineId,
                        ok: false,
                        error: error instanceof Error ? error.message : 'Space provisioning failed',
                    })
                );
            }
        };
        const control = (msg: Record<string, unknown>) => {
            if (msg.type === 'bound' && !bound) {
                bound = true;
                delay.reset();
                executionGrantVersion = negotiateExecutionGrantVersion(msg.executionGrantVersion);
                const negotiated = negotiateBackendWorkspaceOperations(msg.operations);
                const allowHostedTargets = options?.hostedBrowserTargets === true && executionGrantVersion >= 1;
                const allowRemoteControl = options?.remoteBrowserControl === true && executionGrantVersion >= 1;
                operations = negotiated.filter(
                    op =>
                        (allowHostedTargets || op !== 'hosted-browser-target') &&
                        (options?.sshAgentRelay === true || op !== SSH_RELAY_OPERATION) &&
                        (allowRemoteControl ||
                            (op !== REMOTE_BROWSER_CONTROL_OPERATION && op !== REMOTE_BROWSER_TURN_OPERATION))
                );
                grantClient = new WorkerExecutionGrantClient(
                    m.backendId,
                    m.machineId,
                    executionGrantVersion >= 1,
                    payload => send(JSON.stringify(payload))
                );
                closeGrantClient = () => grantClient.closeAll();
                send(
                    JSON.stringify({
                        type: 'ready',
                        backendId: m.backendId,
                        machineId: m.machineId,
                        operations,
                        workspaceRevision: WORKSPACE_CONTRACT_REVISION,
                        ...(executionGrantVersion >= 1 && { executionGrantVersion }),
                    })
                );
                return;
            }
            if (!bound || !isRequestId(msg.id)) throw new Error();
            if (grantClient.handleMessage(msg)) return;
            if (msg.type === 'space-ensure') {
                void handleEnsure(msg);
                return;
            }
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
            const actor = parseActor(msg.actor, executionGrantVersion);
            if (
                !route ||
                !actor ||
                route.operation !== msg.operation ||
                !(operations as readonly string[]).includes(route.operation) ||
                (msg.body === true) !== (backendWorkspaceBody(route.operation) !== 'none')
            )
                throw new Error();
            const id = msg.id;
            const window = requestWindow(route.operation);
            const next: Active = { abort: new AbortController(), credit: new Credit(window) };
            if (msg.body === true) {
                const limit =
                    route.transport === 'websocket' ? Infinity : backendWorkspaceMaxBodyBytes(route.operation);
                let received = 0;
                next.upload = creditedStream(
                    bytes =>
                        send(
                            JSON.stringify({
                                type: 'credit',
                                id,
                                bytes,
                                backendId: m.backendId,
                                machineId: m.machineId,
                            })
                        ),
                    () => next.abort.abort(),
                    window
                );
                const push = next.upload.push.bind(next.upload);
                next.upload.push = chunk => {
                    received += chunk.length;
                    return received <= limit && push(chunk);
                };
            }
            active.set(id, next);
            void serve(id, route, pickHeaders(msg.headers, REQUEST_HEADERS), actor);
        };
        socket.onopen = () => {
            heartbeat.activity();
        };
        socket.onmessage = event => {
            heartbeat.activity();
            try {
                if (typeof event.data === 'string') {
                    if (event.data.length > (bound ? MAX_ENSURE_CONTROL : MAX_CONTROL)) throw new Error();
                    const msg = JSON.parse(event.data);
                    if (!msg || msg.backendId !== m.backendId || msg.machineId !== m.machineId) throw new Error();
                    if (event.data.length > MAX_CONTROL && msg.type !== 'space-ensure') throw new Error();
                    control(msg);
                    return;
                }
                const chunk = bound && decodeChunk(new Uint8Array(event.data as ArrayBuffer));
                if (!chunk) throw new Error();
                const upload = active.get(chunk.id)?.upload;
                if (upload && !upload.push(chunk.payload)) throw new Error();
            } catch {
                current.close(4002);
            }
        };
        socket.onclose = () => {
            if (stopHeartbeat === heartbeat.stop) stopHeartbeat = undefined;
            heartbeat.stop();
            cancelAll();
            if (!stopped) retry = setTimeout(open, delay.next());
        };
    };
    open();
    return () => {
        stopped = true;
        stopHeartbeat?.();
        stopHeartbeat = undefined;
        clearTimeout(retry);
        cancelAll();
        socket.close(1001);
    };
}
