import { networkInterfaces } from 'node:os';
import {
    BACKEND_PROTOCOL_VERSION,
    BACKEND_WORKTREE_REMOVAL_OPTIONS_HEADER,
    BACKEND_WORKTREE_REMOVAL_OPTIONS_VERSION,
    BACKEND_WORKTREE_REMOVAL_ORIGIN_VERSION,
    BACKEND_WORKTREE_REMOVAL_PERSONAL_ORIGIN_VERSION,
    INTERACTIVE_SUBPROTOCOL,
    MAX_ATTACHMENT_BYTES,
    MAX_BACKEND_TUNNEL_UPLOAD_BYTES,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    TERMINAL_SUBPROTOCOL,
} from '@clowdy/protocol';

import { isGitHubComRemote, parseRemote } from '../git/githubRemote';
import { isLoopbackHost } from '../http/guard';
import { InteractiveSession } from '../http/interactive-session';
import { BackendAuth } from './auth';
import { AUTH_RATE_ACCOUNT_LIMIT, AUTH_RATE_PEER_LIMIT, AUTH_RATE_WINDOW_MS, BackendAuthHttp } from './authHttp';
import { BackendChats } from './chats';
import { BackendChatUploads } from './chatUploads';
import { BackendGitHub } from './github';
import { EphemeralGitChannel } from './githubChannel';
import { createTeamPullRequest } from './githubOperations';
import { BackendMachines } from './machines';
import { BackendPublicAccounts } from './publicAccounts';
import { BackendSettingsService } from './settings';
import { BackendSocialAuth, SOCIAL_START_PEER_LIMIT } from './social';
import { BackendError, type BackendStore, digest } from './store';
import { BackendTasks } from './tasks';
import { TunnelSocketBridge, type TunnelSocketMode } from './workspace/socket';
import { BackendDaemonTunnel } from './workspace/tunnel';
import { personalOriginAdmission, removalOriginEvidence, worktreeRemovalWorkerRequest } from './worktreeRemovalHttp';
import { BackendWorktreeRemovals } from './worktreeRemovals';

import type { BackendPrincipal, BackendServerMessage, BackendWorkerMessage } from '@clowdy/protocol';
import type { Server, ServerWebSocket } from 'bun';
import type { TeamGitHubIssuer } from './github';
import type { BackendMailer } from './mail';
import type { BackendPublicAuthConfig } from './publicAuthConfig';
import type { BackendSocialOptions } from './social';
import type { BackendExecution } from './tasks';
import type { BackendWeb } from './web';

const STATUS = {
    unauthorized: 401,
    forbidden: 403,
    invalid: 400,
    not_found: 404,
    conflict: 409,
    rate_limited: 429,
    too_large: 413,
} as const;

type Body = Record<string, unknown>;
const MAX_JSON_BODY = 256 * 1024;

/** The body as text, refused at the limit while it streams in rather than after it is all in memory. */
async function readText(request: Request, limit: number): Promise<string> {
    if (Number(request.headers.get('content-length') ?? 0) > limit) throw new BackendError('too_large');
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (request.body)
        for await (const chunk of request.body) {
            total += chunk.length;
            if (total > limit) throw new BackendError('too_large');
            chunks.push(chunk);
        }
    return Buffer.concat(chunks).toString();
}
type Route = (context: {
    actor: BackendPrincipal;
    params: string[];
    body: Body;
    query: URLSearchParams;
    execution: BackendExecution;
}) => unknown;

function decode(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        throw new BackendError('invalid');
    }
}

/** An execution ID header: short printable text, since it is stored with claims, locations and authorship. */
function header(request: Request, name: string): string | undefined {
    const value = request.headers.get(name);
    if (!value) return undefined;
    if (value.length > 200 || !/^[\x21-\x7e]+$/.test(value))
        throw new BackendError('invalid', `${name} is not a valid ID`);
    return value;
}

export interface BackendServeOptions {
    port?: number;
    githubIssuer?: TeamGitHubIssuer;
    /** `127.0.0.1` unless set. Any other address needs `tls`. */
    hostname?: string;
    /** PEM certificate chain and key: required to listen beyond loopback. */
    tls?: { cert: string; key: string };
    /** Host names (no port) that requests may be addressed to besides loopback names; the hostname is one of them. */
    allowedHosts?: string[];
    /** An opt-in TLS listener for the local backend, sharing the same authorization and worker connections. */
    network?: BackendNetworkListener;
    /** The web pages to serve (`web.ts`); none without it. */
    web?: BackendWeb;
    /** Public accounts (`publicAuthConfig.ts`); registration, email flows and social sign-in stay off without it. */
    publicAuth?: { config: BackendPublicAuthConfig; mailer?: BackendMailer; social?: BackendSocialOptions };
}

export interface BackendNetworkListener {
    hostname: string;
    port: number;
    tls: { cert: string; key: string };
    allowedHosts: string[];
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
interface WorkerSocketData {
    tunnelSocket?: { bridge: TunnelSocketBridge; response: Response };
    workspaceToken?: string;
    interactive?: InteractiveSession;
    machineId: string;
    ready: boolean;
    git?: EphemeralGitChannel;
}

/** Keeps the live connection of each machine and puts its requests on it. */
class WorkerHub {
    readonly sockets = new Map<string, ServerWebSocket<WorkerSocketData>>();
    constructor(
        private readonly machines: BackendMachines,
        private readonly chats: BackendChats,
        private readonly tasks: BackendTasks
    ) {}

    online = (machineId: string) => this.sockets.get(machineId)?.data.ready === true;

    send(socket: ServerWebSocket<WorkerSocketData>, message: BackendServerMessage): boolean {
        // 0: dropped because the connection is closing; -1 (queued) and a byte count both mean it is on its way.
        return socket.send(JSON.stringify(message)) !== 0;
    }

    flush(machineId: string): void {
        const socket = this.sockets.get(machineId);
        if (!socket?.data.ready) return;
        for (const envelope of this.machines.outgoing(machineId)) {
            if (!this.send(socket, envelope)) return;
            this.machines.delivered(machineId, envelope.id);
        }
    }

    open(socket: ServerWebSocket<WorkerSocketData>): void {
        // One connection per machine: a newer one replaces the older, which may be a half-open leftover.
        this.sockets.get(socket.data.machineId)?.data.git?.disconnect();
        this.sockets.get(socket.data.machineId)?.close(4000, 'Replaced by a newer connection');
        this.sockets.set(socket.data.machineId, socket);
    }

    close(socket: ServerWebSocket<WorkerSocketData>): void {
        socket.data.git?.disconnect();
        if (this.sockets.get(socket.data.machineId) === socket) this.sockets.delete(socket.data.machineId);
    }

    disconnect(machineId: string): void {
        this.sockets.get(machineId)?.data.git?.disconnect();
        this.sockets.get(machineId)?.close(4001, 'The machine was removed');
        this.sockets.delete(machineId);
    }

    message(socket: ServerWebSocket<WorkerSocketData>, backendId: string, raw: string | Buffer): void {
        const { machineId } = socket.data;
        if (this.sockets.get(machineId) !== socket) return;
        let message: BackendWorkerMessage | import('./githubChannel').EphemeralGitResponse;
        try {
            message = JSON.parse(String(raw));
        } catch {
            socket.close(4002, 'Invalid message');
            return;
        }
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
            socket.close(4002, 'Invalid message');
            return;
        }
        if (message.type === 'hello') {
            this.machines.hello(machineId, message);
            socket.data.ready = true;
            socket.data.git?.disconnect();
            socket.data.git = new EphemeralGitChannel(
                { backendId, machineId },
                message => socket.send(JSON.stringify(message)) !== 0
            );
            this.send(socket, { type: 'welcome', backendId, machineId });
            this.flush(machineId);
            return;
        }
        const transcript = message.type === 'transcript' && Number.isInteger(message.seq);
        if (!socket.data.ready || (!transcript && typeof (message as { id?: unknown }).id !== 'string')) {
            socket.close(4002, 'Invalid message');
            return;
        }
        if (message.type === 'github.git.result') {
            socket.data.git?.receive(message);
            return;
        }
        this.machines.seen(machineId);
        if (message.type === 'ack') this.machines.ack(machineId, message.id, message.state, message.reason);
        else if (message.type === 'result') {
            this.machines.result(machineId, message);
            this.send(socket, { type: 'result-ack', id: message.id });
        } else if (message.type === 'transcript') {
            this.chats.ingest(machineId, message.chatId, message.entry);
            this.send(socket, { type: 'transcript-ack', seq: message.seq });
        } else if (message.type === 'chat-activity') {
            if (!Array.isArray(message.entries) || message.entries.length > 500) {
                socket.close(4002, 'Invalid message');
                return;
            }
            this.tasks.upsertMachineChats(machineId, message.entries);
            this.send(socket, { type: 'chat-activity-ack', id: message.id });
        }
    }
}

/**
 * A socket peer on this host: loopback, or one of the host's own addresses. The admin CLI reaches a TLS backend by the public name in
 * `endpoint.json`, which the host connects to from its own address, not from 127.0.0.1; a remote peer cannot present either.
 */
export function isLocalPeer(address: string | undefined, interfaces = networkInterfaces()): boolean {
    if (!address) return false;
    const peer = address.replace(/%.*$/, '').toLowerCase();
    if (peer === '::1' || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/.test(peer)) return true;
    const bare = peer.replace(/^::ffff:/, '');
    return Object.values(interfaces).some(list =>
        list?.some(entry => entry.address.toLowerCase() === peer || entry.address.toLowerCase() === bare)
    );
}

/**
 * Loopback over plain HTTP by default. Listening on another address needs TLS: worker and client credentials then travel
 * encrypted, and requests must name an allowed host.
 */
export function startBackend(store: BackendStore, options: BackendServeOptions | number = {}) {
    const {
        port = 0,
        hostname = '127.0.0.1',
        tls,
        allowedHosts = [],
        githubIssuer,
        web,
        network,
        publicAuth,
    } = typeof options === 'number' ? { port: options } : options;
    if (!LOOPBACK.has(hostname) && !tls) throw new Error('A backend beyond loopback needs a TLS certificate and key');
    if ((hostname === '0.0.0.0' || hostname === '::') && !allowedHosts.length)
        throw new Error('A backend on every address needs the host names it is reached by');
    const auth = new BackendAuth(store);
    const browserAuth = new BackendAuthHttp(
        auth,
        undefined,
        publicAuth && new BackendPublicAccounts(auth, publicAuth.config, publicAuth.mailer),
        publicAuth?.config.social && new BackendSocialAuth(auth, publicAuth.config, publicAuth.social)
    );
    const github = new BackendGitHub(store);
    const tasks = new BackendTasks(store);
    const settings = new BackendSettingsService(store);
    const machines = new BackendMachines(store);
    const chats = new BackendChats(store, machines, tasks);
    const uploads = new BackendChatUploads(store, machines, chats);
    chats.uploadFiles = uploads;
    const tunnel = new BackendDaemonTunnel(store, machines);
    const removals = new BackendWorktreeRemovals(
        store,
        machines,
        chats,
        () => {
            throw new BackendError('not_found');
        },
        { github, available: !!githubIssuer }
    );
    const hub = new WorkerHub(machines, chats, tasks);
    /** A chat route that made a machine request puts it on the machine's connection at once. */
    const machineOf = (chatId: string) =>
        (store.db.query('SELECT machineId FROM chats WHERE id=?').get(chatId) as { machineId: string }).machineId;
    const routes: [method: string, pattern: RegExp, route: Route][] = [
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/github\/execute$/,
            async ({ actor, params: [spaceId], body }) => {
                if (!githubIssuer || actor.kind !== 'client') throw new BackendError('forbidden');
                const { pullRequest, chatId, folderId, ...selection } = body;
                if (typeof chatId !== 'string' || typeof folderId !== 'string') throw new BackendError('invalid');
                const validateTarget = () => {
                    const legacy = store.db
                        .query('SELECT machineId FROM chats WHERE id=? AND spaceId=?')
                        .get(chatId, spaceId) as { machineId: string } | null;
                    if (legacy) {
                        const { chat } = chats.get(actor, spaceId, chatId);
                        if (
                            chat.machineId !== selection.machineId ||
                            chat.folderId !== folderId ||
                            (selection.operation !== 'clone' && chat.state !== 'ready') ||
                            chat.state === 'failed'
                        )
                            throw new BackendError('forbidden');
                    } else {
                        const native = store.db
                            .query('SELECT machineId, ownerUserId FROM machine_chats WHERE id=? AND spaceId=?')
                            .get(chatId, spaceId) as { machineId: string; ownerUserId: string } | null;
                        if (!native || native.ownerUserId !== actor.userId || native.machineId !== selection.machineId)
                            throw new BackendError('forbidden');
                    }
                    const folder = chats.folders(actor, spaceId).find(folder => folder.id === folderId);
                    const remote = folder?.git?.url;
                    const repository = remote && isGitHubComRemote(remote) && parseRemote(remote);
                    if (!repository || `${repository.owner}/${repository.name}`.toLowerCase() !== selection.repository)
                        throw new BackendError('forbidden');
                };
                validateTarget();
                const lease = github.authorize(actor, spaceId, selection);
                const worker = { backendId: store.backendId, kind: 'worker' as const, machineId: lease.machineId };
                if (lease.operation === 'create_pull_request') {
                    if (
                        !pullRequest ||
                        typeof pullRequest !== 'object' ||
                        Array.isArray(pullRequest) ||
                        Object.keys(pullRequest).some(key => !['title', 'body', 'head', 'base'].includes(key)) ||
                        !['title', 'body', 'head', 'base'].every(
                            key => typeof (pullRequest as Record<string, unknown>)[key] === 'string'
                        )
                    )
                        throw new BackendError('invalid');
                    validateTarget();
                    await createTeamPullRequest(
                        github,
                        githubIssuer,
                        worker,
                        lease.authorization,
                        pullRequest as { title: string; body: string; head: string; base: string },
                        undefined,
                        validateTarget
                    );
                } else {
                    if (pullRequest !== undefined) throw new BackendError('invalid');
                    const socket = hub.sockets.get(lease.machineId);
                    if (!socket?.data.ready || !socket.data.git)
                        throw new BackendError('conflict', 'The machine is offline');
                    const channel = socket.data.git;
                    await github.execute(worker, lease.authorization, githubIssuer, (token, context) => {
                        validateTarget();
                        if (
                            context.operation === 'create_pull_request' ||
                            context.operation === 'delete_branch' ||
                            hub.sockets.get(lease.machineId) !== socket
                        )
                            throw new BackendError('forbidden');
                        return channel.execute(
                            {
                                backendId: store.backendId,
                                machineId: lease.machineId,
                                spaceId,
                                chatId,
                                folderId,
                                actorUserId: actor.userId,
                                repository: context.repository,
                                operation: context.operation,
                            },
                            token
                        );
                    });
                }
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/github\/installations$/,
            ({ actor, body }) => {
                if (
                    Object.keys(body).some(key => !['installationId', 'teamId'].includes(key)) ||
                    !(body.teamId === null || typeof body.teamId === 'string')
                )
                    throw new BackendError('invalid');
                github.bindInstallation(actor, body.installationId as number, body.teamId);
                return { ok: true };
            },
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)\/github$/, ({ actor, params: [space] }) => github.get(actor, space)],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/github$/,
            ({ actor, params: [space], body }) => github.put(actor, space, body),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/github\/authorizations$/,
            ({ actor, params: [space], body }) => github.authorize(actor, space, body),
        ],
        ['GET', /^\/v1\/settings\/user$/, ({ actor }) => settings.get(actor, 'user')],
        ['PUT', /^\/v1\/settings\/user$/, ({ actor, body }) => settings.put(actor, 'user', undefined, body)],
        ['GET', /^\/v1\/teams\/([^/]+)\/settings$/, ({ actor, params: [id] }) => settings.get(actor, 'team', id)],
        [
            'PUT',
            /^\/v1\/teams\/([^/]+)\/settings$/,
            ({ actor, params: [id], body }) => settings.put(actor, 'team', id, body),
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)\/settings$/, ({ actor, params: [id] }) => settings.get(actor, 'space', id)],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/settings$/,
            ({ actor, params: [id], body }) => settings.put(actor, 'space', id, body),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/settings\/resolved$/,
            ({ actor, params: [id] }) => settings.resolved(actor, id),
        ],
        [
            'GET',
            /^\/v1\/identity$/,
            ({ actor }) => ({ backendId: store.backendId, protocol: BACKEND_PROTOCOL_VERSION, principal: actor }),
        ],
        ['GET', /^\/v1\/users$/, ({ actor, query }) => store.users(actor, query.get('teamId') ?? undefined)],
        ['POST', /^\/v1\/users$/, ({ actor, body }) => store.createUser(actor, body.name as string)],
        [
            'POST',
            /^\/v1\/users\/([^/]+)\/state$/,
            ({ actor, params: [user], body }) => {
                const view = store.setUserDisabled(actor, user, body.disabled);
                // The account's machines act for it: their connections close and reconnect is refused until it is enabled.
                if (view.disabled)
                    for (const { id } of store.db
                        .query('SELECT id FROM machines WHERE ownerUserId=? AND revokedAt IS NULL')
                        .all(user) as { id: string }[])
                        hub.disconnect(id);
                return view;
            },
        ],
        [
            'POST',
            /^\/v1\/users\/([^/]+)\/credentials$/,
            ({ actor, params: [user] }) => store.resetCredential(actor, user),
        ],
        ['GET', /^\/v1\/teams$/, ({ actor }) => store.teams(actor)],
        [
            'POST',
            /^\/v1\/teams$/,
            ({ actor, body }) => {
                // An Organization starts with its first administrator; one without could never be managed.
                if (typeof body.adminUserId !== 'string')
                    throw new BackendError('invalid', 'An Organization needs its first administrator');
                return store.createTeam(actor, body.name as string, body.adminUserId);
            },
        ],
        ['GET', /^\/v1\/memberships$/, ({ actor, query }) => store.memberships(actor, query.get('teamId') ?? '')],
        [
            'POST',
            /^\/v1\/memberships$/,
            ({ actor, body }) => {
                if (
                    typeof body.teamId !== 'string' ||
                    typeof body.userId !== 'string' ||
                    Object.keys(body).some(
                        key => !['teamId', 'userId', 'role', 'spaceAccess', 'spaceIds'].includes(key)
                    )
                )
                    throw new BackendError('invalid');
                store.setMembership(
                    actor,
                    body.teamId,
                    body.userId,
                    body.role === null
                        ? null
                        : ({ role: body.role, spaceAccess: body.spaceAccess, spaceIds: body.spaceIds } as Parameters<
                              typeof store.setMembership
                          >[3])
                );
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/audit$/,
            ({ actor, query }) =>
                store.auditEvents(actor, {
                    teamId: query.get('teamId'),
                    after: query.get('after'),
                    limit: query.get('limit'),
                }),
        ],
        ['POST', /^\/v1\/pairings$/, ({ actor, body }) => machines.createPairing(actor, body.ownerUserId)],
        ['GET', /^\/v1\/machines$/, ({ actor }) => machines.list(actor, hub.online)],
        [
            'GET',
            /^\/v1\/machines\/([^/]+)$/,
            ({ actor, params: [machine] }) => machines.get(actor, machine, hub.online(machine)),
        ],
        [
            'PATCH',
            /^\/v1\/machines\/([^/]+)$/,
            ({ actor, params: [machine], body }) => {
                const view = machines.update(actor, machine, body, hub.online(machine));
                // Requests of users who lost the machine fail now rather than at the next delivery.
                hub.flush(machine);
                return view;
            },
        ],
        [
            'DELETE',
            /^\/v1\/machines\/([^/]+)$/,
            ({ actor, params: [machine] }) => {
                machines.revoke(actor, machine);
                hub.disconnect(machine);
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/machines\/([^/]+)\/spaces$/,
            ({ actor, params: [machine], body }) => {
                machines.setSpaceGrant(actor, machine, body.spaceId, body.granted);
                return { ok: true };
            },
        ],
        [
            'PUT',
            /^\/v1\/machines\/([^/]+)\/workspace-grants\/([^/]+)$/,
            ({ actor, params: [machine, user], body }) => machines.grantWorkspace(actor, machine, user, body),
        ],
        [
            'DELETE',
            /^\/v1\/machines\/([^/]+)\/workspace-grants\/([^/]+)$/,
            ({ actor, params: [machine, user] }) => {
                machines.revokeWorkspace(actor, machine, user);
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/machines\/([^/]+)\/requests$/,
            ({ actor, params: [machine], body }) => {
                const request = machines.createRequest(actor, machine, body);
                hub.flush(machine);
                return machines.getRequest(actor, machine, request.id);
            },
        ],
        [
            'GET',
            /^\/v1\/machines\/([^/]+)\/requests\/([^/]+)$/,
            ({ actor, params: [machine, request] }) => machines.getRequest(actor, machine, request),
        ],
        ['GET', /^\/v1\/spaces$/, ({ actor }) => tasks.spaces(actor)],
        [
            'POST',
            /^\/v1\/spaces$/,
            ({ actor, body }) => {
                if (typeof body.teamId !== 'string') throw new BackendError('invalid');
                return store.createSpace(actor, body.teamId, body.name as string);
            },
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)$/, ({ actor, params: [space] }) => store.space(actor, space)],
        ['GET', /^\/v1\/spaces\/([^/]+)\/folders$/, ({ actor, params: [space] }) => chats.folders(actor, space)],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/folders$/,
            ({ actor, params: [space], body }) => chats.createFolder(actor, space, body),
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)\/chats$/, ({ actor, params: [space] }) => chats.list(actor, space)],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats$/,
            async ({ actor, params: [space], body }) => {
                if (actor.kind !== 'client' || typeof body.machineId !== 'string' || typeof body.commandId !== 'string')
                    throw new BackendError('invalid');
                const machineId = body.machineId;
                const identities = chats.preflightCreate(actor, space, body);
                const prior = store.db
                    .query(
                        "SELECT 1 FROM chat_commands JOIN chats ON chats.id=chat_commands.chatId WHERE chats.spaceId=? AND chat_commands.actorUserId=? AND chat_commands.id=? AND chat_commands.kind='create'"
                    )
                    .get(space, actor.userId, body.commandId);
                if (prior) return chats.create(actor, space, body);
                const folders = chats.folders(actor, space);
                const team = folders
                    .filter(folder => identities[folder.id] === 'team')
                    .map(folder => {
                        const remote = folder.git?.url;
                        const repository = remote && isGitHubComRemote(remote) && parseRemote(remote);
                        if (!repository) throw new BackendError('forbidden');
                        const name = `${repository.owner}/${repository.name}`.toLowerCase();
                        // Authorize every repository before the first clone. No policy failure falls back to personal Git.
                        const lease = github.authorize(actor, space, {
                            identity: 'team',
                            machineId,
                            repository: name,
                            operation: 'clone',
                        });
                        return { folder, lease };
                    });
                const selectedFolderId = body.folderId ?? folders[0]?.id;
                const selected = team.find(item => item.folder.id === selectedFolderId);
                const worktree =
                    body.workspace &&
                    typeof body.workspace === 'object' &&
                    (body.workspace as { mode?: unknown }).mode === 'worktree';
                const fetchLease =
                    worktree && selected
                        ? github.authorize(actor, space, {
                              identity: 'team',
                              machineId,
                              repository: selected.lease.repository,
                              operation: 'fetch',
                          })
                        : undefined;
                if (team.length) {
                    const socket = hub.sockets.get(machineId);
                    if (!githubIssuer || !socket?.data.ready || !socket.data.git)
                        throw new BackendError('conflict', 'Team Git provisioning is unavailable');
                    const channel = socket.data.git;
                    for (const { folder, lease } of team) {
                        const worker = { backendId: store.backendId, kind: 'worker' as const, machineId };
                        await github.execute(worker, lease.authorization, githubIssuer, (token, context) => {
                            if (hub.sockets.get(machineId) !== socket) throw new BackendError('forbidden');
                            chats.initialIdentities(actor, space, machineId, identities);
                            const current = chats.folders(actor, space).find(item => item.id === folder.id);
                            if (JSON.stringify(current?.git) !== JSON.stringify(folder.git))
                                throw new BackendError('conflict');
                            return channel.execute(
                                {
                                    backendId: store.backendId,
                                    machineId,
                                    spaceId: space,
                                    actorUserId: actor.userId,
                                    chatId: body.commandId as string,
                                    folderId: folder.id,
                                    repository: context.repository,
                                    operation: 'clone',
                                },
                                token
                            );
                        });
                    }
                }
                if (fetchLease && selected) {
                    const socket = hub.sockets.get(machineId);
                    if (!githubIssuer || !socket?.data.ready || !socket.data.git) throw new BackendError('conflict');
                    const channel = socket.data.git;
                    const worker = { backendId: store.backendId, kind: 'worker' as const, machineId };
                    await github.execute(worker, fetchLease.authorization, githubIssuer, (token, context) => {
                        if (hub.sockets.get(machineId) !== socket) throw new BackendError('forbidden');
                        chats.initialIdentities(actor, space, machineId, identities);
                        const current = chats.folders(actor, space).find(item => item.id === selected.folder.id);
                        if (JSON.stringify(current?.git) !== JSON.stringify(selected.folder.git))
                            throw new BackendError('conflict');
                        return channel.execute(
                            {
                                backendId: store.backendId,
                                machineId,
                                spaceId: space,
                                actorUserId: actor.userId,
                                chatId: body.commandId as string,
                                folderId: selected.folder.id,
                                repository: context.repository,
                                operation: 'fetch',
                                initial: true,
                            },
                            token
                        );
                    });
                }
                if (
                    JSON.stringify(chats.folders(actor, space).map(folder => ({ id: folder.id, git: folder.git }))) !==
                    JSON.stringify(folders.map(folder => ({ id: folder.id, git: folder.git })))
                )
                    throw new BackendError('conflict');
                // A clone can finish after access was revoked; never enqueue creation under its former authority.
                for (const { lease } of team)
                    github.authorize(actor, space, {
                        identity: 'team',
                        machineId,
                        repository: lease.repository,
                        operation: 'clone',
                    });
                if (fetchLease)
                    github.authorize(actor, space, {
                        identity: 'team',
                        machineId,
                        repository: fetchLease.repository,
                        operation: 'fetch',
                    });
                const created = chats.create(actor, space, body);
                hub.flush(created.chat.machineId);
                return created;
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)$/,
            ({ actor, params: [space, chat] }) => chats.get(actor, space, chat),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/items$/,
            ({ actor, params: [space, chat], query }) => chats.items(actor, space, chat, query.get('after')),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/messages$/,
            ({ actor, params: [space, chat], body }) => {
                const command = chats.send(actor, space, chat, body);
                hub.flush(machineOf(chat));
                return command;
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/cancel$/,
            ({ actor, params: [space, chat], body }) => {
                const command = chats.cancel(actor, space, chat, body);
                hub.flush(machineOf(chat));
                return command;
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/responses$/,
            ({ actor, params: [space, chat], body }) => {
                const command = chats.respond(actor, space, chat, body);
                hub.flush(machineOf(chat));
                return command;
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/edits$/,
            ({ actor, params: [space, chat], body }) => {
                const command = chats.edit(actor, space, chat, body);
                hub.flush(machineOf(chat));
                return command;
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/forks$/,
            ({ actor, params: [space, chat], body }) => {
                const forked = chats.fork(actor, space, chat, body);
                hub.flush(forked.chat.machineId);
                return forked;
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/commands\/([^/]+)\/withdraw$/,
            ({ actor, params: [space, chat, command] }) => chats.withdraw(actor, space, chat, command),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/tasks$/,
            ({ actor, params: [space, chat], body }) => chats.linkTask(actor, space, chat, body),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/tasks$/,
            ({ actor, params: [space, chat] }) => chats.linkedTasks(actor, space, chat),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/chats$/,
            ({ actor, params: [space, task] }) => chats.taskActivity(actor, space, task),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/local-chats$/,
            ({ actor, params: [space, task], body, execution }) =>
                tasks.recordLocalChat(actor, space, task, execution, body),
        ],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/machine-chats\/([^/]+)$/,
            ({ actor, params: [space, chat], body, execution }) =>
                tasks.registerMachineChat(actor, space, chat, body, execution),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/archive$/,
            ({ actor, params: [space], query }) =>
                tasks.archived(actor, space, { limit: query.get('limit'), after: query.get('after') }),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/labels$/,
            ({ actor, params: [space], body }) => tasks.createLabel(actor, space, body),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ actor, params: [space, label], body }) => tasks.updateLabel(actor, space, label, body),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ actor, params: [space, label] }) => tasks.deleteLabel(actor, space, label),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ actor, params: [space, task] }) => tasks.remove(actor, space, task),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/archive$/,
            ({ actor, params: [space, task], body, execution }) => {
                if (body.cancel !== undefined && typeof body.cancel !== 'boolean') throw new BackendError('invalid');
                return tasks.archive(actor, space, task, body.cancel === true, execution);
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/unarchive$/,
            ({ actor, params: [space, task] }) => tasks.unarchive(actor, space, task),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ actor, params: [space, task, comment], body, execution }) =>
                tasks.editComment(actor, space, task, comment, body.body, execution),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ actor, params: [space, task, comment], execution }) =>
                tasks.deleteComment(actor, space, task, comment, execution),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            ({ actor, params: [space, task, location], body, execution }) =>
                tasks.updateLocation(actor, space, task, location, body, execution),
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)\/ai-members$/, ({ actor, params: [space] }) => tasks.aiMembers(actor, space)],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/ai-members$/,
            ({ actor, params: [space], body }) => tasks.saveAiMember(actor, space, body),
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)\/assignees$/, ({ actor, params: [space] }) => tasks.assignees(actor, space)],
        ['GET', /^\/v1\/spaces\/([^/]+)\/revision$/, ({ actor, params: [space] }) => tasks.revision(actor, space)],
        ['GET', /^\/v1\/spaces\/([^/]+)\/tasks$/, ({ actor, params: [space] }) => tasks.board(actor, space)],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks$/,
            ({ actor, params: [space], body, execution }) =>
                tasks.create(actor, space, body as { title: string }, execution),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ actor, params: [space, task] }) => tasks.detail(actor, space, task),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ actor, params: [space, task], body, execution }) => tasks.update(actor, space, task, body, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments$/,
            ({ actor, params: [space, task], body, execution }) =>
                tasks.comment(actor, space, task, body.body, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/claims$/,
            ({ actor, params: [space, task], execution }) => tasks.claim(actor, space, task, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/claims\/([^/]+)$/,
            ({ actor, params: [space, claim], body, execution }) =>
                tasks.settleClaim(actor, space, claim, body.state, body.reason, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations$/,
            ({ actor, params: [space, task], body, execution }) =>
                tasks.addLocation(actor, space, task, body, execution),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            ({ actor, params: [space, task, location] }) => {
                tasks.removeLocation(actor, space, task, location);
                return { ok: true };
            },
        ],
    ];

    const readBody = async (request: Request): Promise<Body> => {
        const text = await readText(request, MAX_JSON_BODY);
        if (!text) return {};
        let body: unknown;
        try {
            body = JSON.parse(text);
        } catch {
            throw new BackendError('invalid');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BackendError('invalid');
        return body as Body;
    };

    const dispatch = async (request: Request, actor: BackendPrincipal): Promise<Response> => {
        const url = new URL(request.url);
        for (const [method, pattern, route] of routes) {
            const match = pattern.exec(url.pathname);
            if (!match || method !== request.method) continue;
            const body = method === 'POST' || method === 'PATCH' || method === 'PUT' ? await readBody(request) : {};
            const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
            if (bearer) actor = store.authenticate(bearer);
            let params: string[];
            try {
                params = match.slice(1).map(decodeURIComponent);
            } catch {
                throw new BackendError('invalid', 'The path is not valid');
            }
            const execution: BackendExecution = {
                chatId: header(request, 'x-clowdy-chat'),
                runId: header(request, 'x-clowdy-run'),
                ownerUserId: header(request, 'x-clowdy-chat-owner'),
            };
            return Response.json(await route({ actor, params, body, query: url.searchParams, execution }));
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
    };
    let interactiveCount = 0;
    const interactiveSockets = new Set<ServerWebSocket<WorkerSocketData>>();
    const pendingInteractive = new Map<InteractiveSession, (socket: ServerWebSocket<WorkerSocketData>) => void>();

    const listen = (
        hostname: string,
        port: number,
        tls: BackendServeOptions['tls'],
        allowedHosts: string[]
    ): Server<WorkerSocketData> => {
        const hosts = new Set(
            [...allowedHosts, ...(LOOPBACK.has(hostname) ? [] : [hostname])].map(host => host.toLowerCase())
        );
        const hostAllowed = (host: string | null) => {
            if (isLoopbackHost(host)) return true;
            if (!host) return false;
            const name = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '');
            return hosts.has(name.toLowerCase());
        };
        return Bun.serve<WorkerSocketData>({
            hostname,
            port,
            ...(tls && { tls }),
            maxRequestBodySize:
                Math.max(MAX_BACKEND_WORKSPACE_WRITE_BYTES, MAX_BACKEND_TUNNEL_UPLOAD_BYTES, MAX_ATTACHMENT_BYTES) +
                64 * 1024,
            websocket: {
                maxPayloadLength: 4 * 1024 * 1024 + 32 * 1024,
                idleTimeout: 60,
                sendPings: true,
                open: socket => {
                    if (socket.data.tunnelSocket)
                        return void socket.data.tunnelSocket.bridge.open(socket, socket.data.tunnelSocket.response);
                    if (socket.data.workspaceToken) return tunnel.open(socket);
                    if (socket.data.interactive) {
                        pendingInteractive.get(socket.data.interactive)?.(socket);
                        pendingInteractive.delete(socket.data.interactive);
                        interactiveSockets.add(socket);
                        interactiveCount++;
                        socket.data.interactive.open();
                    } else hub.open(socket);
                },
                close: socket => {
                    if (socket.data.tunnelSocket) return socket.data.tunnelSocket.bridge.close();
                    if (socket.data.workspaceToken) return tunnel.close(socket);
                    if (socket.data.interactive) {
                        interactiveSockets.delete(socket);
                        interactiveCount--;
                        socket.data.interactive.closedBySocket();
                    } else hub.close(socket);
                },
                drain: socket => socket.data.interactive?.drain(),
                message: (socket, raw) => {
                    if (socket.data.tunnelSocket) return socket.data.tunnelSocket.bridge.message(raw);
                    if (socket.data.workspaceToken) return tunnel.message(socket, raw);
                    if (socket.data.interactive) return socket.data.interactive.message(raw);
                    try {
                        hub.message(socket, store.backendId, raw);
                    } catch (error) {
                        socket.close(4002, error instanceof BackendError ? error.code : 'Invalid message');
                    }
                },
            },
            async fetch(request, server) {
                try {
                    const ratePath = new URL(request.url).pathname;
                    const tunnelStreamBody =
                        /^\/v1\/machines\/[^/]+\/daemon\/v1\/(?:projects\/[^/]+\/(?:fs\/file|fs\/(?:folder|move|copy|delete|search)|attachments|annotation-images)|tasks\/[^/]+\/attachments|commands)$/.test(
                            ratePath
                        );
                    const uploadWrite =
                        request.method === 'POST' && /^\/v1\/spaces\/[^/]+\/chats\/[^/]+\/uploads$/.test(ratePath);
                    if (
                        !tunnelStreamBody &&
                        !uploadWrite &&
                        Number(request.headers.get('content-length') ?? 0) > MAX_JSON_BODY
                    )
                        throw new BackendError('too_large');
                    const credentialRoute =
                        uploadWrite ||
                        (request.method === 'POST' &&
                            (ratePath.startsWith('/auth/') ||
                                ratePath === '/v1/pair' ||
                                ratePath === '/v1/pairings' ||
                                /^\/v1\/users(?:\/[^/]+\/(?:credentials|setup))?$/.test(ratePath))) ||
                        // A provider callback spends a one-time state and calls the provider: counted per peer as well.
                        /^\/auth\/social\/[^/]+\/callback$/.test(ratePath);
                    if (credentialRoute)
                        browserAuth.limiter.consume(
                            `peer:${server.requestIP(request)?.address ?? 'unknown'}`,
                            AUTH_RATE_PEER_LIMIT
                        );
                    // A start needs no session and keeps a row for ten minutes: far fewer per peer than other routes.
                    if (request.method === 'POST' && ratePath === '/auth/social/start')
                        browserAuth.limiter.consume(
                            `social-start:${server.requestIP(request)?.address ?? 'unknown'}`,
                            SOCIAL_START_PEER_LIMIT
                        );
                    // The static pages answer before the API's guards: no credential, no protocol header, and module scripts carry an
                    // `Origin`. Only their exact paths, to GET and HEAD, from an allowed host; anything else meets the guards below.
                    if (web && hostAllowed(request.headers.get('host'))) {
                        const page = web.respond(request.method, new URL(request.url).pathname);
                        if (page) return page;
                    }
                    if (web && new URL(request.url).pathname.startsWith('/auth/')) {
                        if (!hostAllowed(request.headers.get('host'))) throw new BackendError('forbidden');
                        return await browserAuth.respond(request);
                    }
                    if (!hostAllowed(request.headers.get('host')) || request.headers.has('origin'))
                        throw new BackendError('forbidden');
                    if (request.headers.get('x-clowdy-backend-protocol') !== String(BACKEND_PROTOCOL_VERSION))
                        return Response.json({ error: 'protocol_mismatch' }, { status: 426 });
                    const url = new URL(request.url);
                    // The only route without a bearer: the one-time code is the credential.
                    if (request.method === 'POST' && url.pathname === '/v1/pair') {
                        const body = await readBody(request);
                        if (typeof body.code === 'string')
                            browserAuth.limiter.consume(`pair:${digest(body.code)}`, AUTH_RATE_ACCOUNT_LIMIT);
                        const paired = machines.pair(body);
                        hub.disconnect(paired.machine.id);
                        return Response.json(paired);
                    }
                    const token = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
                    if (!token) throw new BackendError('unauthorized');
                    const actor = store.authenticate(token);
                    const uploadPath = /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/uploads(?:\/([^/]+))?$/.exec(
                        url.pathname
                    );
                    if (uploadPath) {
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        const [, rawSpace, rawChat, rawId] = uploadPath;
                        const space = decodeURIComponent(rawSpace!);
                        const chat = decodeURIComponent(rawChat!);
                        if (request.method === 'POST' && !rawId) {
                            browserAuth.limiter.consume(`principal:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                            if (
                                [...url.searchParams.keys()].some(key => key !== 'name') ||
                                url.searchParams.getAll('name').length !== 1
                            )
                                throw new BackendError('invalid');
                            return Response.json(
                                await uploads.upload(
                                    () => store.authenticate(token),
                                    space,
                                    chat,
                                    request,
                                    url.searchParams.get('name')
                                )
                            );
                        }
                        if (url.searchParams.size || !rawId) throw new BackendError('invalid');
                        const id = decodeURIComponent(rawId);
                        if (request.method === 'GET') return Response.json(uploads.status(actor, space, chat, id));
                        if (request.method === 'DELETE') {
                            uploads.remove(actor, space, chat, id);
                            return Response.json({ ok: true });
                        }
                        throw new BackendError('invalid');
                    }
                    const workerUpload = /^\/v1\/worker\/chat-uploads\/([^/]+)$/.exec(url.pathname);
                    if (workerUpload) {
                        if (actor.kind !== 'worker') throw new BackendError('forbidden');
                        if (
                            !['GET', 'HEAD'].includes(request.method) ||
                            [...url.searchParams.keys()].some(key => key !== 'requestId') ||
                            url.searchParams.getAll('requestId').length !== 1
                        )
                            throw new BackendError('invalid');
                        return uploads.download(
                            () => store.authenticate(token),
                            decodeURIComponent(workerUpload[1]!),
                            url.searchParams.get('requestId'),
                            request.signal,
                            request.method === 'HEAD'
                        );
                    }

                    const removalVersion = request.headers.get(BACKEND_WORKTREE_REMOVAL_OPTIONS_HEADER);
                    const supportsRemovalPersonal = removalVersion === BACKEND_WORKTREE_REMOVAL_PERSONAL_ORIGIN_VERSION;
                    const supportsRemovalOrigin =
                        supportsRemovalPersonal || removalVersion === BACKEND_WORKTREE_REMOVAL_ORIGIN_VERSION;
                    const supportsRemovalOptions =
                        supportsRemovalOrigin || removalVersion === BACKEND_WORKTREE_REMOVAL_OPTIONS_VERSION;
                    const personalOrigin = /^\/v1\/worker\/worktree-removals\/([^/]+)\/personal-origin-admit$/.exec(
                        url.pathname
                    );
                    if (personalOrigin && request.method === 'POST') {
                        if (actor.kind !== 'worker' || !supportsRemovalPersonal) throw new BackendError('forbidden');
                        const { stage, ...evidence } = personalOriginAdmission(await readBody(request));
                        const current = store.authenticate(token);
                        if (stage === 'start') removals.startOrigin(current, personalOrigin[1]!, evidence, 'personal');
                        else if (
                            removals.assertOriginCurrent(current, personalOrigin[1]!, evidence).authority.identity !==
                            'personal'
                        )
                            throw new BackendError('conflict');
                        return Response.json({ ok: true });
                    }
                    const originRemoval = /^\/v1\/worker\/worktree-removals\/([^/]+)\/origin-delete$/.exec(
                        url.pathname
                    );
                    if (originRemoval && request.method === 'POST') {
                        if (actor.kind !== 'worker' || !supportsRemovalOrigin || !githubIssuer)
                            throw new BackendError('forbidden');
                        const evidence = removalOriginEvidence(await readBody(request));
                        const currentWorker = store.authenticate(token);
                        const context = removals.startOrigin(currentWorker, originRemoval[1]!, evidence);
                        const socket = hub.sockets.get(context.operation.machineId);
                        if (!socket?.data.ready || !socket.data.git) throw new BackendError('conflict');
                        const removal = { operationId: context.operation.id, ...evidence, origin: context.origin };
                        const authorization = github.authorizeRemovalOrigin(
                            context.actor,
                            context.authority.spaceId,
                            context.operation.machineId,
                            context.authority.repository,
                            context.authority.revision,
                            removal
                        );
                        await github.execute(currentWorker, authorization, githubIssuer, (credential, lease) => {
                            removals.assertOriginCurrent(store.authenticate(token), context.operation.id, evidence);
                            if (
                                lease.operation !== 'delete_branch' ||
                                JSON.stringify(lease.removal) !== JSON.stringify(removal) ||
                                hub.sockets.get(context.operation.machineId) !== socket
                            )
                                throw new BackendError('forbidden');
                            return socket.data.git!.execute(
                                {
                                    backendId: store.backendId,
                                    machineId: context.operation.machineId,
                                    spaceId: context.authority.spaceId,
                                    chatId: context.authority.chatId,
                                    folderId: context.authority.folderId,
                                    actorUserId: context.operation.actorUserId,
                                    repository: context.authority.repository,
                                    operation: 'delete_branch',
                                    removal,
                                },
                                credential
                            );
                        });
                        return Response.json({ ok: true });
                    }
                    if (request.method === 'GET' && url.pathname === '/v1/worker/worktree-removals')
                        return Response.json({
                            operations: removals.pending(
                                actor,
                                supportsRemovalOptions,
                                supportsRemovalOrigin,
                                supportsRemovalPersonal
                            ),
                        });
                    const removal = /^\/v1\/worker\/worktree-removals\/([^/]+)\/(admit|refuse|progress|finalize)$/.exec(
                        url.pathname
                    );
                    if (removal && request.method === 'POST') {
                        if (actor.kind !== 'worker') throw new BackendError('forbidden');
                        const body = await readBody(request);
                        // Body streaming is asynchronous: enrollment/credential revocation must win before admission.
                        return Response.json(
                            worktreeRemovalWorkerRequest(
                                removals,
                                store.authenticate(token),
                                removal[1]!,
                                removal[2]!,
                                body,
                                supportsRemovalOptions,
                                supportsRemovalOrigin,
                                supportsRemovalPersonal
                            )
                        );
                    }
                    if (url.pathname === '/v1/workspace-worker/connect') {
                        if (actor.kind !== 'worker' || request.method !== 'GET') throw new BackendError('forbidden');
                        if (
                            server.upgrade(request, {
                                data: { machineId: actor.machineId, ready: false, workspaceToken: token },
                            })
                        )
                            return;
                        throw new BackendError('invalid');
                    }
                    const spaceEnsureMatch = /^\/v1\/machines\/([^/]+)\/spaces\/([^/]+)\/ensure$/.exec(url.pathname);
                    if (spaceEnsureMatch && request.method === 'POST') {
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        const machineId = decode(spaceEnsureMatch[1]!);
                        const spaceId = decode(spaceEnsureMatch[2]!);
                        const access = machines.authorizeWorkspace(actor, machineId);
                        if (!store.access.canUseSpace(spaceId, access.userId)) throw new BackendError('not_found');
                        const spaceRow = store.db
                            .query('SELECT id, name, archivedAt FROM spaces WHERE id=?')
                            .get(spaceId) as { id: string; name: string; archivedAt: number | null } | null;
                        if (!spaceRow) throw new BackendError('not_found');
                        if (spaceRow.archivedAt !== null) throw new BackendError('conflict', 'Space is archived');
                        const rawBody = await readText(request, MAX_BACKEND_WORKSPACE_JSON_BYTES);
                        const parsedBody = rawBody.trim() ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
                        const gitIdentities = parsedBody.gitIdentities as
                            | Record<string, 'team' | 'personal'>
                            | undefined;
                        if (gitIdentities !== undefined) {
                            if (
                                typeof gitIdentities !== 'object' ||
                                gitIdentities === null ||
                                Array.isArray(gitIdentities) ||
                                Object.values(gitIdentities).some(v => v !== 'team' && v !== 'personal')
                            )
                                throw new BackendError('invalid');
                        }
                        const folders = (
                            store.db
                                .query(
                                    'SELECT id, name, gitUrl FROM space_folders WHERE spaceId=? ORDER BY createdAt, id'
                                )
                                .all(spaceId) as { id: string; name: string; gitUrl: string | null }[]
                        ).map(row => ({
                            id: row.id,
                            name: row.name,
                            git: row.gitUrl ? { url: row.gitUrl } : null,
                        }));
                        const teamFolders = folders.filter(
                            f => f.git && gitIdentities?.[f.id] === 'team' && isGitHubComRemote(f.git.url)
                        );
                        if (teamFolders.length > 0) {
                            const socket = hub.sockets.get(machineId);
                            if (!githubIssuer || !socket?.data.ready || !socket.data.git)
                                throw new BackendError('conflict', 'Team Git provisioning is unavailable');
                            const channel = socket.data.git;
                            const ensureOpId = crypto.randomUUID();
                            for (const folder of teamFolders) {
                                const repository = parseRemote(folder.git!.url);
                                if (!repository) throw new BackendError('invalid');
                                const lease = github.authorize(actor, spaceId, {
                                    identity: 'team',
                                    machineId,
                                    repository,
                                    operation: 'clone',
                                });
                                const workerActor = { backendId: store.backendId, kind: 'worker' as const, machineId };
                                await github.execute(
                                    workerActor,
                                    lease.authorization,
                                    githubIssuer,
                                    (tokenValue, ctx) => {
                                        if (hub.sockets.get(machineId) !== socket) throw new BackendError('forbidden');
                                        const currentFolder = store.db
                                            .query('SELECT gitUrl FROM space_folders WHERE id=? AND spaceId=?')
                                            .get(folder.id, spaceId) as { gitUrl: string | null } | null;
                                        if (currentFolder?.gitUrl !== folder.git?.url)
                                            throw new BackendError('conflict');
                                        return channel.execute(
                                            {
                                                backendId: store.backendId,
                                                machineId,
                                                spaceId,
                                                actorUserId: access.userId,
                                                chatId: ensureOpId,
                                                folderId: folder.id,
                                                repository: ctx.repository,
                                                operation: 'clone',
                                            },
                                            tokenValue
                                        );
                                    }
                                );
                            }
                        }
                        const ensured = await tunnel.ensureSpace(token, machineId, {
                            spaceId,
                            spaceName: spaceRow.name,
                            folders,
                            ...(gitIdentities && { gitIdentities }),
                        });
                        tunnel.sweep();
                        return Response.json(ensured);
                    }

                    const daemonTunnelMatch = /^\/v1\/machines\/([^/]+)\/daemon\/v1\/(.+)$/.exec(url.pathname);
                    if (daemonTunnelMatch) {
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        const machineId = decode(daemonTunnelMatch[1]!);
                        const rest = daemonTunnelMatch[2]!;
                        const isWs =
                            request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket';
                        if (isWs) {
                            const offered = request.headers.get('sec-websocket-protocol') ?? '';
                            const parts = offered.split(',').map(p => p.trim());
                            let mode: TunnelSocketMode | undefined;
                            let subprotocol: string | undefined;
                            if (rest === 'interactive') {
                                if (!parts.includes(INTERACTIVE_SUBPROTOCOL)) throw new BackendError('invalid');
                                mode = 'interactive';
                                subprotocol = INTERACTIVE_SUBPROTOCOL;
                            } else if (/^terminals\/[^/]+\/stream$/.test(rest)) {
                                mode = 'terminal';
                                if (parts.includes(TERMINAL_SUBPROTOCOL)) subprotocol = TERMINAL_SUBPROTOCOL;
                            } else if (/^projects\/[^/]+\/fs\/watch-socket$/.test(rest)) {
                                if (!parts.includes('clowdy.fs-watch.v1')) throw new BackendError('invalid');
                                mode = 'fs-watch';
                                subprotocol = 'clowdy.fs-watch.v1';
                            } else {
                                throw new BackendError('invalid');
                            }
                            const bridge = new TunnelSocketBridge(mode);
                            const disconnected = () => bridge.close();
                            request.signal.addEventListener('abort', disconnected, { once: true });
                            try {
                                const response = await tunnel.request(
                                    token,
                                    machineId,
                                    new Request(request.url, {
                                        method: 'POST',
                                        body: bridge.input,
                                        signal: bridge.abort.signal,
                                        duplex: 'half',
                                    } as RequestInit),
                                    rest,
                                    url.search,
                                    () => {},
                                    true
                                );
                                request.signal.removeEventListener('abort', disconnected);
                                if (request.signal.aborted) {
                                    bridge.close();
                                    throw new BackendError('invalid');
                                }
                                if (response.status !== 200) {
                                    bridge.close();
                                    return response;
                                }
                                if (
                                    server.upgrade(request, {
                                        data: { machineId: '', ready: false, tunnelSocket: { bridge, response } },
                                        ...(subprotocol && { headers: { 'sec-websocket-protocol': subprotocol } }),
                                    })
                                )
                                    return;
                                bridge.close();
                                throw new BackendError('invalid');
                            } catch (error) {
                                request.signal.removeEventListener('abort', disconnected);
                                bridge.close();
                                throw error;
                            }
                        }
                        if (
                            request.method === 'GET' ||
                            request.method === 'PUT' ||
                            request.method === 'POST' ||
                            request.method === 'DELETE'
                        ) {
                            return await tunnel.request(token, machineId, request, rest, url.search, idle =>
                                server.timeout(request, idle)
                            );
                        }
                        throw new BackendError('invalid');
                    }

                    if (url.pathname === '/v1/interactive') {
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        if (
                            request.method !== 'GET' ||
                            request.headers.get('upgrade')?.toLowerCase() !== 'websocket' ||
                            !request.headers
                                .get('sec-websocket-protocol')
                                ?.split(',')
                                .some(p => p.trim() === INTERACTIVE_SUBPROTOCOL)
                        )
                            throw new BackendError('invalid');
                        if (interactiveCount >= 64) return Response.json({ error: 'busy' }, { status: 503 });
                        const peer = server.requestIP(request)?.address ?? 'unknown';
                        const data: WorkerSocketData = { machineId: '', ready: false };
                        // Bound to the upgraded socket below; no client headers or worker execution identity are accepted.
                        let native: ServerWebSocket<WorkerSocketData>;
                        data.interactive = new InteractiveSession(
                            {
                                send: text => native.send(text),
                                bufferedAmount: () => native.getBufferedAmount(),
                                close: (code, reason) => native.close(code, reason),
                            },
                            {
                                protocol: BACKEND_PROTOCOL_VERSION,
                                admit: (method, path) => {
                                    if (!routes.some(([m, pattern]) => m === method && pattern.test(path))) return;
                                    if (path.includes('/local-chats')) return;
                                    return method === 'GET'
                                        ? ['control', 'interactive', 'background']
                                        : ['control', 'interactive'];
                                },
                                authorize: () => {
                                    try {
                                        return store.authenticate(token).kind === 'client';
                                    } catch {
                                        return false;
                                    }
                                },
                                dispatch: async req => {
                                    try {
                                        const path = new URL(req.url).pathname;
                                        if (
                                            req.method === 'POST' &&
                                            (path === '/v1/pairings' ||
                                                /^\/v1\/users(?:\/[^/]+\/credentials)?$/.test(path))
                                        ) {
                                            browserAuth.limiter.consume(`peer:${peer}`, AUTH_RATE_PEER_LIMIT);
                                            browserAuth.limiter.consume(
                                                `principal:${actor.userId}`,
                                                AUTH_RATE_ACCOUNT_LIMIT
                                            );
                                        }
                                        return await dispatch(req, store.authenticate(token));
                                    } catch (error) {
                                        return Response.json(
                                            { error: error instanceof BackendError ? error.code : 'internal' },
                                            { status: error instanceof BackendError ? STATUS[error.code] : 500 }
                                        );
                                    }
                                },
                            }
                        );
                        // Bun calls open only after upgrade returns; bind the socket in open.
                        const original = data.interactive;
                        pendingInteractive.set(original, socket => {
                            native = socket;
                        });
                        if (
                            server.upgrade(request, {
                                data,
                                headers: { 'sec-websocket-protocol': INTERACTIVE_SUBPROTOCOL },
                            })
                        )
                            return;
                        pendingInteractive.delete(original);
                        throw new BackendError('invalid');
                    }
                    if (actor.kind === 'admin') {
                        // Socket identity only: Host and forwarded headers cannot establish local authority.
                        if (!isLocalPeer(server.requestIP(request)?.address)) throw new BackendError('unauthorized');
                    }
                    if (credentialRoute)
                        browserAuth.limiter.consume(
                            `principal:${actor.kind === 'client' ? actor.userId : digest(token)}`,
                            AUTH_RATE_ACCOUNT_LIMIT
                        );
                    if (request.method === 'POST' && url.pathname === '/v1/session/revoke') {
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        auth.revokeToken(actor.userId, token);
                        return Response.json({ ok: true });
                    }
                    const setup = /^\/v1\/users\/([^/]+)\/setup$/.exec(url.pathname);
                    if (setup && request.method === 'POST')
                        return Response.json({ token: auth.setupLink(actor, decodeURIComponent(setup[1]!)) });
                    if (url.pathname === '/v1/worker/connect') {
                        if (request.method !== 'GET' || actor.kind !== 'worker') throw new BackendError('forbidden');
                        if (server.upgrade(request, { data: { machineId: actor.machineId, ready: false } })) return;
                        throw new BackendError('invalid', 'Expected a WebSocket upgrade');
                    }
                    const answer = await dispatch(request, actor);
                    // A grant, credential, account or enrollment change closes affected tunnel streams now, not at the next sweep.
                    if (request.method !== 'GET') tunnel.sweep();
                    return answer;
                } catch (error) {
                    if (error instanceof BackendError)
                        return Response.json(
                            { error: error.code, ...(error.detail && { message: error.detail }) },
                            {
                                status: STATUS[error.code],
                                ...(error.code === 'rate_limited' && {
                                    headers: { 'retry-after': String(AUTH_RATE_WINDOW_MS / 1000) },
                                }),
                            }
                        );
                    console.error('Backend request failed', error instanceof Error ? error.name : 'unknown');
                    return Response.json({ error: 'internal' }, { status: 500 });
                }
            },
        });
    };
    const server = listen(hostname, port, tls, allowedHosts);
    try {
        if (network && (!LOOPBACK.has(hostname) || tls || !network.tls))
            throw new Error('An additional network listener requires a plain loopback primary listener');
        const networkServer = network && listen(network.hostname, network.port, network.tls, network.allowedHosts);
        const stop = server.stop.bind(server);
        return Object.assign(server, {
            workers: hub,
            network: networkServer,
            stop: async (closeActiveConnections?: boolean) => {
                tunnel.stop();
                await uploads.stop();
                for (const socket of interactiveSockets) socket.data.interactive?.close(1001, 'Backend stopping');
                await Promise.all([stop(closeActiveConnections), networkServer?.stop(closeActiveConnections)]);
            },
        });
    } catch (error) {
        void uploads.stop();
        server.stop(true);
        throw error;
    }
}
