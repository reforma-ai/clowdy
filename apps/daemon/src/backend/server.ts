import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
    BACKEND_PROTOCOL_VERSION,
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
import { BackendGitHub } from './github';
import { EphemeralGitChannel, validRemoteBranchName } from './githubChannel';
import { createTeamPullRequest } from './githubOperations';
import { BackendMachines } from './machines';
import { BackendProfiles } from './profiles';
import { BackendPublicAccounts } from './publicAccounts';
import { BackendSettingsService } from './settings';
import { BackendSocialAuth, SOCIAL_START_PEER_LIMIT } from './social';
import { BackendError, type BackendStore, digest } from './store';
import { BackendTasks } from './tasks';
import { TunnelSocketBridge, type TunnelSocketMode } from './workspace/socket';
import { BackendDaemonTunnel } from './workspace/tunnel';

import type {
    BackendPrincipal,
    BackendServerMessage,
    BackendSpaceImport,
    BackendWorkerMessage,
} from '@clowdy/protocol';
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
const MAX_IMPORT_JSON_BODY = 32 * 1024 * 1024;
const isSpaceImportRoute = (method: string, pathname: string) =>
    method === 'POST' && /^\/v1\/spaces\/[^/]+\/import$/.test(pathname);
const isTaskAttachmentUploadRoute = (method: string, pathname: string) =>
    method === 'POST' && /^\/v1\/spaces\/[^/]+\/tasks\/[^/]+\/attachments$/.test(pathname);

/** The body as raw bytes, refused at the limit while it streams in rather than after it is all in memory. */
async function readBytes(request: Request, limit: number): Promise<Uint8Array> {
    if (Number(request.headers.get('content-length')) > limit) throw new BackendError('too_large');
    const chunks: Uint8Array[] = [];
    let total = 0;
    if (request.body)
        for await (const chunk of request.body) {
            total += chunk.length;
            if (total > limit) throw new BackendError('too_large');
            chunks.push(chunk);
        }
    return Buffer.concat(chunks);
}

/** The body as text, refused at the limit while it streams in rather than after it is all in memory. */
async function readText(request: Request, limit: number): Promise<string> {
    return Buffer.from(await readBytes(request, limit)).toString();
}
type Route = (context: {
    actor: BackendPrincipal;
    credentialId: string | null;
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
    /** Trust `X-Forwarded-Proto` and `X-Forwarded-For` from loopback reverse proxies; requires a loopback `hostname`. */
    trustProxy?: boolean;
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
        const chatActivityOnly = message.type === 'chat-activity';
        if (!socket.data.ready || (!chatActivityOnly && typeof (message as { id?: unknown }).id !== 'string')) {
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

export function isLoopbackAddress(address: string | undefined): boolean {
    if (!address) return false;
    const peer = address.replace(/%.*$/, '').toLowerCase();
    return peer === '::1' || /^(?:::ffff:)?127(?:\.\d{1,3}){3}$/.test(peer);
}

const FORWARDED_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip'];
const hasForwardedHeaders = (request: Request) => FORWARDED_HEADERS.some(name => request.headers.has(name));

function forwardedClientIp(request: Request): string | undefined {
    const header = request.headers.get('x-forwarded-for');
    if (!header) return undefined;
    const parts = header.split(',');
    for (let i = parts.length - 1; i >= 0; i--) {
        const candidate = parts[i]!.trim();
        if (isIP(candidate)) return candidate;
    }
    return undefined;
}

/**
 * A socket peer on this host: loopback, or one of the host's own addresses. The admin CLI reaches a TLS backend by the public name in
 * `endpoint.json`, which the host connects to from its own address, not from 127.0.0.1; a remote peer cannot present either.
 */
export function isLocalPeer(address: string | undefined, interfaces = networkInterfaces()): boolean {
    if (!address) return false;
    if (isLoopbackAddress(address)) return true;
    const peer = address.replace(/%.*$/, '').toLowerCase();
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
        trustProxy = false,
        githubIssuer,
        web,
        network,
        publicAuth,
    } = typeof options === 'number' ? { port: options } : options;
    if (!LOOPBACK.has(hostname) && !tls) throw new Error('A backend beyond loopback needs a TLS certificate and key');
    if (trustProxy && !LOOPBACK.has(hostname)) throw new Error('Trusted proxy mode requires a loopback listener');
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
    const machines = new BackendMachines(store);
    const tasks = new BackendTasks(store, machines);
    const settings = new BackendSettingsService(store);
    const tunnel = new BackendDaemonTunnel(store, machines);
    const hub = new WorkerHub(machines, tasks);
    const ensureLocks = new Map<string, Promise<unknown>>();
    const withEnsureLock = async <T>(key: string, work: () => Promise<T>): Promise<T> => {
        const previous = ensureLocks.get(key) ?? Promise.resolve();
        const next = previous.catch(() => undefined).then(work);
        ensureLocks.set(key, next);
        try {
            return await next;
        } finally {
            if (ensureLocks.get(key) === next) ensureLocks.delete(key);
        }
    };
    const routes: [method: string, pattern: RegExp, route: Route][] = [
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/github\/execute$/,
            async ({ actor, params: [spaceId], body }) => {
                if (!githubIssuer || actor.kind !== 'client') throw new BackendError('forbidden');
                const { pullRequest, chatId, folderId, ...selection } = body;
                if (typeof chatId !== 'string' || typeof folderId !== 'string') throw new BackendError('invalid');
                const validateTarget = () => {
                    const native = store.db
                        .query('SELECT machineId, ownerUserId FROM machine_chats WHERE id=? AND spaceId=?')
                        .get(chatId, spaceId) as { machineId: string; ownerUserId: string } | null;
                    if (!native || native.ownerUserId !== actor.userId) throw new BackendError('not_found');
                    if (native.machineId !== selection.machineId) throw new BackendError('forbidden');
                    const folder = tasks.folders(actor, spaceId).find(folder => folder.id === folderId);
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
                    const machineRow = store.db
                        .query('SELECT ownerUserId FROM machines WHERE id=? AND revokedAt IS NULL')
                        .get(lease.machineId) as { ownerUserId: string } | null;
                    if (!machineRow) throw new BackendError('forbidden');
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
                                actorOwner: actor.userId === machineRow.ownerUserId,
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
            ({ actor }) => {
                const user =
                    actor.kind === 'client' ? new BackendProfiles(store).identityUser(actor.userId) : undefined;
                return {
                    backendId: store.backendId,
                    protocol: BACKEND_PROTOCOL_VERSION,
                    principal: actor,
                    ...(user && { user }),
                };
            },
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
        [
            'POST',
            /^\/v1\/machines\/([^/]+)\/controller-pairings$/,
            ({ actor, params: [machine] }) => machines.createControllerPairing(actor, machine),
        ],
        [
            'POST',
            /^\/v1\/controller-pairings\/redeem$/,
            ({ actor, credentialId, body }) => machines.redeemControllerPairing(actor, credentialId, body, hub.online),
        ],
        [
            'DELETE',
            /^\/v1\/machines\/([^/]+)\/controllers\/([^/]+)$/,
            ({ actor, params: [machine, controller] }) => {
                machines.revokeController(actor, machine, controller);
                return { ok: true };
            },
        ],
        ['GET', /^\/v1\/machines$/, ({ actor, credentialId }) => machines.list(actor, hub.online, credentialId)],
        [
            'GET',
            /^\/v1\/machines\/([^/]+)$/,
            ({ actor, credentialId, params: [machine] }) =>
                machines.get(actor, machine, hub.online(machine), credentialId),
        ],
        [
            'PATCH',
            /^\/v1\/machines\/([^/]+)$/,
            ({ actor, credentialId, params: [machine], body }) => {
                const view = machines.update(actor, machine, body, hub.online(machine), credentialId);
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
        ['GET', /^\/v1\/spaces\/([^/]+)\/folders$/, ({ actor, params: [space] }) => tasks.folders(actor, space)],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/folders$/,
            ({ actor, params: [space], body }) => tasks.createFolder(actor, space, body),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/folders\/([^/]+)$/,
            ({ actor, params: [space, folder], body }) => tasks.updateFolder(actor, space, folder, body),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/folders\/([^/]+)$/,
            ({ actor, params: [space, folder] }) => tasks.deleteFolder(actor, space, folder),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)\/attach$/,
            ({ actor, params: [space, task, attachment], execution }) =>
                tasks.attachAttachment(actor, space, task, attachment, execution),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)$/,
            ({ actor, params: [space, task, attachment], execution }) =>
                tasks.detachAttachment(actor, space, task, attachment, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/import$/,
            ({ actor, params: [space], body }) =>
                tasks.importSpace(actor, space, body as unknown as BackendSpaceImport),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/tasks$/,
            ({ actor, params: [space, chat] }) => tasks.linkedTasks(actor, space, chat),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/chats$/,
            ({ actor, params: [space, task] }) => tasks.taskActivity(actor, space, task),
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

    const readBody = async (request: Request, limit = MAX_JSON_BODY): Promise<Body> => {
        const text = await readText(request, limit);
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

    const dispatch = async (
        request: Request,
        actor: BackendPrincipal,
        credentialId: string | null = null
    ): Promise<Response> => {
        const url = new URL(request.url);
        const bearer = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
        if (bearer) {
            actor = store.authenticate(bearer);
            credentialId = store.credentialId(bearer);
        }
        const executionHeaders = (): BackendExecution => ({
            chatId: header(request, 'x-clowdy-chat'),
            runId: header(request, 'x-clowdy-run'),
            ownerUserId: header(request, 'x-clowdy-chat-owner'),
        });
        const uploadAttachmentMatch = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments$/.exec(url.pathname);
        if (uploadAttachmentMatch && request.method === 'POST') {
            const spaceId = decode(uploadAttachmentMatch[1]!);
            const taskRef = decode(uploadAttachmentMatch[2]!);
            const execution = executionHeaders();
            const bytes = await readBytes(request, MAX_ATTACHMENT_BYTES);
            const attachment = tasks.uploadAttachment(
                actor,
                spaceId,
                taskRef,
                {
                    name: url.searchParams.get('name'),
                    mediaType: request.headers.get('content-type'),
                    bytes,
                },
                execution
            );
            return Response.json(attachment);
        }
        const readAttachmentMatch = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname);
        if (readAttachmentMatch && request.method === 'GET') {
            const spaceId = decode(readAttachmentMatch[1]!);
            const taskRef = decode(readAttachmentMatch[2]!);
            const attachmentId = decode(readAttachmentMatch[3]!);
            const { record, filePath } = tasks.readAttachment(actor, spaceId, taskRef, attachmentId);
            return new Response(Bun.file(filePath), {
                headers: {
                    'content-type': record.mediaType,
                    'x-content-type-options': 'nosniff',
                    'cache-control': 'no-store',
                },
            });
        }
        for (const [method, pattern, route] of routes) {
            const match = pattern.exec(url.pathname);
            if (!match || method !== request.method) continue;
            const limit = isSpaceImportRoute(request.method, url.pathname) ? MAX_IMPORT_JSON_BODY : MAX_JSON_BODY;
            const body =
                method === 'POST' || method === 'PATCH' || method === 'PUT' ? await readBody(request, limit) : {};
            let params: string[];
            try {
                params = match.slice(1).map(decodeURIComponent);
            } catch {
                throw new BackendError('invalid', 'The path is not valid');
            }
            const execution = executionHeaders();
            return Response.json(
                await route({ actor, credentialId, params, body, query: url.searchParams, execution })
            );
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
        const peerAddress = (request: Request, srv: Server<WorkerSocketData>) => {
            const socketIp = srv.requestIP(request)?.address;
            if (trustProxy && isLoopbackAddress(socketIp)) {
                return forwardedClientIp(request) ?? socketIp ?? 'unknown';
            }
            return socketIp ?? 'unknown';
        };
        return Bun.serve<WorkerSocketData>({
            hostname,
            port,
            ...(tls && { tls }),
            maxRequestBodySize:
                Math.max(
                    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
                    MAX_BACKEND_TUNNEL_UPLOAD_BYTES,
                    MAX_ATTACHMENT_BYTES,
                    MAX_IMPORT_JSON_BODY
                ) +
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
                drain: socket => {
                    if (socket.data.tunnelSocket) socket.data.tunnelSocket.bridge.drain();
                    else socket.data.interactive?.drain();
                },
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
                    const largeBodyRoute =
                        /^\/v1\/machines\/[^/]+\/daemon\/v1\//.test(ratePath) ||
                        (request.method === 'POST' && /^\/v1\/machines\/[^/]+\/spaces\/[^/]+\/ensure$/.test(ratePath));
                    const routeLimit = isSpaceImportRoute(request.method, ratePath)
                        ? MAX_IMPORT_JSON_BODY
                        : isTaskAttachmentUploadRoute(request.method, ratePath)
                          ? MAX_ATTACHMENT_BYTES
                          : MAX_JSON_BODY;
                    if (!largeBodyRoute && Number(request.headers.get('content-length') ?? 0) > routeLimit)
                        throw new BackendError('too_large');
                    const credentialRoute =
                        (request.method === 'POST' &&
                            (ratePath.startsWith('/auth/') ||
                                ratePath === '/v1/pair' ||
                                ratePath === '/v1/pairings' ||
                                ratePath === '/v1/controller-pairings/redeem' ||
                                /^\/v1\/users(?:\/[^/]+\/(?:credentials|setup))?$/.test(ratePath))) ||
                        // A provider callback spends a one-time state and calls the provider: counted per peer as well.
                        /^\/auth\/social\/[^/]+\/callback$/.test(ratePath);
                    if (credentialRoute)
                        browserAuth.limiter.consume(`peer:${peerAddress(request, server)}`, AUTH_RATE_PEER_LIMIT);
                    // A start needs no session and keeps a row for ten minutes: far fewer per peer than other routes.
                    if (request.method === 'POST' && ratePath === '/auth/social/start')
                        browserAuth.limiter.consume(
                            `social-start:${peerAddress(request, server)}`,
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
                        const trustedProxy = trustProxy && isLoopbackAddress(server.requestIP(request)?.address);
                        const response = await browserAuth.respond(request, trustedProxy);
                        if (request.method !== 'GET') tunnel.sweep();
                        return response;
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
                    if (url.pathname === '/v1/worker/github/delete-origin' && request.method === 'POST') {
                        if (actor.kind !== 'worker') throw new BackendError('forbidden');
                        if (!githubIssuer) return Response.json({ error: 'not_found' }, { status: 404 });
                        const body = await readBody(request);
                        const textId = (value: unknown): string => {
                            if (
                                typeof value !== 'string' ||
                                !value ||
                                value.length > 200 ||
                                !/^[\x21-\x7e]+$/.test(value)
                            )
                                throw new BackendError('invalid');
                            return value;
                        };
                        const spaceId = textId(body.spaceId);
                        const folderId = textId(body.folderId);
                        const operationId = textId(body.operationId);
                        const journalId = textId(body.journalId);
                        const fingerprint = textId(body.fingerprint);
                        const rawRepo = typeof body.repository === 'string' ? body.repository.toLowerCase() : '';
                        const origin = body.origin as Record<string, unknown> | undefined;
                        if (
                            !/^[a-f0-9]{64}$/.test(fingerprint) ||
                            !origin ||
                            typeof origin !== 'object' ||
                            !validRemoteBranchName(origin.branch) ||
                            typeof origin.commit !== 'string' ||
                            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(origin.commit) ||
                            typeof origin.url !== 'string' ||
                            !origin.url ||
                            origin.url.length > 2048 ||
                            /[\r\n\0]/.test(origin.url)
                        )
                            throw new BackendError('invalid');
                        const currentWorker = store.authenticate(token);
                        if (currentWorker.kind !== 'worker') throw new BackendError('forbidden');
                        const machineRow = store.db
                            .query('SELECT ownerUserId FROM machines WHERE id=? AND revokedAt IS NULL')
                            .get(currentWorker.machineId) as { ownerUserId: string } | null;
                        if (!machineRow) throw new BackendError('forbidden');
                        const actorUserId =
                            body.actorUserId === undefined ? machineRow.ownerUserId : textId(body.actorUserId);
                        const clientActor: BackendPrincipal = {
                            backendId: store.backendId,
                            kind: 'client',
                            userId: actorUserId,
                        };
                        machines.authorizeWorkspace(clientActor, currentWorker.machineId);
                        store.spaceFor(currentWorker, spaceId);
                        const folder = tasks.folders(clientActor, spaceId).find(f => f.id === folderId);
                        const parsedRemote =
                            folder?.git?.url && isGitHubComRemote(folder.git.url) ? parseRemote(folder.git.url) : null;
                        if (!parsedRemote || `${parsedRemote.owner}/${parsedRemote.name}`.toLowerCase() !== rawRepo)
                            throw new BackendError('forbidden');
                        if (!github.get(clientActor, spaceId).some(grant => grant.repository === rawRepo))
                            return Response.json({ error: 'not_found' }, { status: 404 });
                        const originScope = {
                            branch: origin.branch,
                            commit: origin.commit,
                            url: origin.url,
                        };
                        const removal = { operationId, journalId, fingerprint, origin: originScope };
                        const revision = github.removalOriginAuthority(
                            clientActor,
                            spaceId,
                            currentWorker.machineId,
                            rawRepo
                        );
                        const authorization = github.authorizeRemovalOrigin(
                            clientActor,
                            spaceId,
                            currentWorker.machineId,
                            rawRepo,
                            revision,
                            removal
                        );
                        const socket = hub.sockets.get(currentWorker.machineId);
                        if (!socket?.data.ready || !socket.data.git) throw new BackendError('conflict');
                        await github.execute(currentWorker, authorization, githubIssuer, (credential, lease) => {
                            if (
                                lease.operation !== 'delete_branch' ||
                                JSON.stringify(lease.removal) !== JSON.stringify(removal) ||
                                hub.sockets.get(currentWorker.machineId) !== socket
                            )
                                throw new BackendError('forbidden');
                            return socket.data.git!.execute(
                                {
                                    backendId: store.backendId,
                                    machineId: currentWorker.machineId,
                                    spaceId,
                                    chatId: operationId,
                                    folderId,
                                    actorUserId,
                                    actorOwner: actorUserId === machineRow.ownerUserId,
                                    repository: rawRepo,
                                    operation: 'delete_branch',
                                    removal,
                                },
                                credential
                            );
                        });
                        return Response.json({ ok: true });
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
                        server.timeout(request, 160);
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        const machineId = decode(spaceEnsureMatch[1]!);
                        const spaceId = decode(spaceEnsureMatch[2]!);
                        const access = machines.authorizeWorkspace(actor, machineId);
                        if (!store.access.canUseSpace(spaceId, access.userId)) throw new BackendError('not_found');
                        store.spaceFor({ backendId: store.backendId, kind: 'worker', machineId }, spaceId);
                        const spaceRow = store.db
                            .query('SELECT id, name, archivedAt FROM spaces WHERE id=?')
                            .get(spaceId) as { id: string; name: string; archivedAt: number | null } | null;
                        if (!spaceRow) throw new BackendError('not_found');
                        if (spaceRow.archivedAt !== null) throw new BackendError('conflict', 'Space is archived');
                        const rawBody = await readText(request, MAX_BACKEND_WORKSPACE_JSON_BYTES);
                        let parsedRaw: unknown = {};
                        if (rawBody.trim()) {
                            try {
                                parsedRaw = JSON.parse(rawBody);
                            } catch {
                                throw new BackendError('invalid');
                            }
                        }
                        if (
                            typeof parsedRaw !== 'object' ||
                            parsedRaw === null ||
                            Array.isArray(parsedRaw) ||
                            Object.keys(parsedRaw).some(key => key !== 'gitIdentities' && key !== 'folderIds')
                        )
                            throw new BackendError('invalid');
                        const parsedBody = parsedRaw as Record<string, unknown>;
                        const requestedFolderIds = parsedBody.folderIds;
                        let folderIdFilter: Set<string> | undefined;
                        if (requestedFolderIds !== undefined) {
                            if (
                                !Array.isArray(requestedFolderIds) ||
                                requestedFolderIds.some(id => typeof id !== 'string' || !id)
                            )
                                throw new BackendError('invalid');
                            folderIdFilter = new Set(requestedFolderIds);
                        }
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
                        if (
                            access.access !== 'owner' &&
                            gitIdentities &&
                            Object.values(gitIdentities).some(v => v === 'personal')
                        )
                            throw new BackendError(
                                'forbidden',
                                'Only the machine owner can provision with personal Git'
                            );
                        const ensured = await withEnsureLock(`${machineId}\0${spaceId}`, async () => {
                            const currentSpace = store.db
                                .query('SELECT id, name, archivedAt FROM spaces WHERE id=?')
                                .get(spaceId) as { id: string; name: string; archivedAt: number | null } | null;
                            if (!currentSpace) throw new BackendError('not_found');
                            if (currentSpace.archivedAt !== null)
                                throw new BackendError('conflict', 'Space is archived');
                            const allFolders = (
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
                            if (folderIdFilter) {
                                const knownIds = new Set(allFolders.map(folder => folder.id));
                                for (const requestedId of folderIdFilter) {
                                    if (!knownIds.has(requestedId))
                                        throw new BackendError('not_found', 'Space folder not found');
                                }
                            }
                            const folders = folderIdFilter
                                ? allFolders.filter(folder => folderIdFilter.has(folder.id))
                                : allFolders;
                            const folderIds = new Set(folders.map(folder => folder.id));
                            const scopedIdentities = gitIdentities
                                ? Object.fromEntries(
                                      Object.entries(gitIdentities).filter(([folderId]) => folderIds.has(folderId))
                                  )
                                : undefined;
                            const teamFolders = folders.filter(
                                f => f.git && scopedIdentities?.[f.id] === 'team' && isGitHubComRemote(f.git.url)
                            );
                            if (teamFolders.length > 0) {
                                const socket = hub.sockets.get(machineId);
                                if (!githubIssuer || !socket?.data.ready || !socket.data.git)
                                    throw new BackendError('conflict', 'Team Git provisioning is unavailable');
                                const channel = socket.data.git;
                                const ensureOpId = crypto.randomUUID();
                                for (const folder of teamFolders) {
                                    const parsed = parseRemote(folder.git!.url);
                                    if (!parsed) throw new BackendError('invalid');
                                    const lease = github.authorize(actor, spaceId, {
                                        identity: 'team',
                                        machineId,
                                        repository: `${parsed.owner}/${parsed.name}`,
                                        operation: 'clone',
                                    });
                                    const workerActor = {
                                        backendId: store.backendId,
                                        kind: 'worker' as const,
                                        machineId,
                                    };
                                    await github.execute(
                                        workerActor,
                                        lease.authorization,
                                        githubIssuer,
                                        (tokenValue, ctx) => {
                                            if (hub.sockets.get(machineId) !== socket)
                                                throw new BackendError('forbidden');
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
                                                    actorOwner: access.access === 'owner',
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
                            return tunnel.ensureSpace(token, machineId, {
                                spaceId,
                                spaceName: currentSpace.name,
                                folders,
                                ...(scopedIdentities &&
                                    Object.keys(scopedIdentities).length > 0 && { gitIdentities: scopedIdentities }),
                            });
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
                        const peer = peerAddress(request, server);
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
                                                path === '/v1/controller-pairings/redeem' ||
                                                /^\/v1\/users(?:\/[^/]+\/credentials)?$/.test(path))
                                        ) {
                                            browserAuth.limiter.consume(`peer:${peer}`, AUTH_RATE_PEER_LIMIT);
                                            browserAuth.limiter.consume(
                                                `principal:${actor.userId}`,
                                                AUTH_RATE_ACCOUNT_LIMIT
                                            );
                                        }
                                        return await dispatch(
                                            req,
                                            store.authenticate(token),
                                            store.credentialId(token)
                                        );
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
                        // Socket identity only: Host and forwarded headers cannot establish local authority, and proxied requests are never local admin.
                        if (!isLocalPeer(server.requestIP(request)?.address) || hasForwardedHeaders(request))
                            throw new BackendError('unauthorized');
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
                    const answer = await dispatch(request, actor, store.credentialId(token));
                    // A grant, credential, account or enrollment change closes affected tunnel streams now, not at the next sweep.
                    if (request.method !== 'GET') tunnel.sweep();
                    return answer;
                } catch (error) {
                    if (error instanceof BackendError)
                        return Response.json(
                            {
                                error: error.code,
                                ...(error.detail && { message: error.detail }),
                                ...(error.messageDescriptor && { messageDescriptor: error.messageDescriptor }),
                            },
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
                for (const socket of interactiveSockets) socket.data.interactive?.close(1001, 'Backend stopping');
                await Promise.all([stop(closeActiveConnections), networkServer?.stop(closeActiveConnections)]);
            },
        });
    } catch (error) {
        server.stop(true);
        throw error;
    }
}
