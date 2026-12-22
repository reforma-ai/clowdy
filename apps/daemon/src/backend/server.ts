import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
    BACKEND_PROTOCOL_VERSION,
    INTERACTIVE_SUBPROTOCOL,
    MAX_ATTACHMENT_BYTES,
    MAX_BACKEND_TUNNEL_UPLOAD_BYTES,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    PROTOCOL_VERSION,
    TERMINAL_SUBPROTOCOL,
    tokenFromTerminalProtocols,
} from '@clowdy/protocol';

import { isGitHubComRemote, parseRemote } from '../git/githubRemote';
import { isLoopbackHost } from '../http/guard';
import { InteractiveSession } from '../http/interactive-session';
import { BackendAuth } from './auth';
import { AUTH_RATE_ACCOUNT_LIMIT, AUTH_RATE_PEER_LIMIT, AUTH_RATE_WINDOW_MS, BackendAuthHttp } from './authHttp';
import { BackendClientTrust } from './clientTrust';
import { digest } from './crypto';
import { BackendError } from './errors';
import { BackendGitHub } from './github';
import { EphemeralGitChannel, validRemoteBranchName } from './githubChannel';
import { createTeamPullRequest } from './githubOperations';
import { BackendInvitations } from './invitations';
import { BackendMachines } from './machines';
import { BackendMemory } from './memory';
import { BackendProfiles } from './profiles';
import { BackendPublicAccounts, OWN_ORGANIZATION_LIMIT } from './publicAccounts';
import { BackendSettingsService } from './settings';
import { BackendSocialAuth, SOCIAL_START_PEER_LIMIT } from './social';
import { MAX_SPACE_ICON_BYTES } from './store/spaceIcons';
import { BackendTaskRetention, preserveImportedTaskArchive } from './taskRetention';
import { BackendTaskFileEffects, BackendTasks, NeedsSpaceInitError } from './tasks';
import { TunnelSocketBridge, type TunnelSocketMode } from './workspace/socket';
import { BackendDaemonTunnel } from './workspace/tunnel';

import type {
    BackendPrincipal,
    BackendServerMessage,
    BackendSpaceImport,
    BackendWorkerMessage,
} from '@clowdy/protocol';
import type { Server, ServerWebSocket } from 'bun';
import type { BackendTransaction } from './database';
import type { TeamGitHubIssuer } from './github';
import type { BackendMailer } from './mail';
import type { BackendPublicAuthConfig } from './publicAuthConfig';
import type { BackendSocialOptions } from './social';
import type { BackendStore } from './store';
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
const GZIP_MIN_BYTES = 1024;

function acceptsGzip(request: Request): boolean {
    const header = request.headers.get('accept-encoding');
    if (!header) return false;
    let gzipQ: number | undefined;
    let starQ: number | undefined;
    for (const part of header.split(',')) {
        const [rawCoding, ...params] = part.split(';');
        const coding = rawCoding?.trim().toLowerCase();
        if (!coding) continue;
        let q = 1;
        for (const param of params) {
            const [key, value] = param.split('=');
            if (key?.trim().toLowerCase() === 'q' && value !== undefined) {
                const parsed = Number(value.trim());
                if (Number.isFinite(parsed)) q = parsed;
            }
        }
        if (coding === 'gzip' || coding === 'x-gzip') {
            gzipQ = Math.max(gzipQ ?? 0, q);
        } else if (coding === '*') {
            starQ = q;
        }
    }
    return (gzipQ ?? starQ ?? 0) > 0;
}

function jsonResponse(request: Request, data: unknown, init?: ResponseInit): Response {
    const json = JSON.stringify(data);
    if (json === undefined) {
        return new Response(null, { status: init?.status ?? 200, headers: init?.headers });
    }
    const headers = new Headers(init?.headers);
    headers.set('content-type', 'application/json; charset=utf-8');
    const raw = Buffer.from(json, 'utf8');
    if (raw.byteLength >= GZIP_MIN_BYTES) {
        if (!headers.get('vary')?.toLowerCase().includes('accept-encoding')) headers.append('vary', 'Accept-Encoding');
        if (acceptsGzip(request)) {
            const compressed = Bun.gzipSync(raw);
            headers.set('content-encoding', 'gzip');
            return new Response(compressed, { status: init?.status ?? 200, headers });
        }
    }
    return new Response(raw, { status: init?.status ?? 200, headers });
}
/** Space imports and memory imports (up to `MEMORY_LIMITS.notes` full notes) carry more than an ordinary request. */
const isSpaceImportRoute = (method: string, pathname: string) =>
    method === 'POST' && /^\/v1\/(?:spaces\/[^/]+\/(?:memory\/)?|memory\/)import$/.test(pathname);
const isTaskAttachmentUploadRoute = (method: string, pathname: string) =>
    method === 'POST' && /^\/v1\/spaces\/[^/]+\/tasks\/[^/]+\/attachments$/.test(pathname);
const isSpaceIconUploadRoute = (method: string, pathname: string) =>
    method === 'PUT' && /^\/v1\/spaces\/[^/]+\/icon$/.test(pathname);
const taskRoute = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/;
const githubExecuteRoute = /^\/v1\/spaces\/([^/]+)\/github\/execute$/;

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
    tx: BackendTransaction;
    token: string;
    actor: BackendPrincipal;
    credentialId: string | null;
    machines: BackendMachines;
    params: string[];
    body: Body;
    query: URLSearchParams;
    execution: BackendExecution;
}) => unknown;

class AfterBackendCommit {
    constructor(readonly run: () => unknown | Promise<unknown>) {}
}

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
    /** Internal embedded deployment mode from CLOWDY_BACKEND_LOCAL, never inferred from request or bind address. */
    local?: boolean;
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
const FS_WATCH_SUBPROTOCOL = 'clowdy.fs-watch.v1';
function expectedBrowserWs(pathname: string): { subprotocol: string; queryProtocol: number } | undefined {
    if (pathname === '/v1/interactive')
        return { subprotocol: INTERACTIVE_SUBPROTOCOL, queryProtocol: BACKEND_PROTOCOL_VERSION };
    const match = /^\/v1\/machines\/[^/]+\/daemon\/v1\/(.+)$/.exec(pathname);
    if (!match) return undefined;
    const rest = match[1]!;
    if (rest === 'interactive') return { subprotocol: INTERACTIVE_SUBPROTOCOL, queryProtocol: PROTOCOL_VERSION };
    if (/^terminals\/[^/]+\/stream$/.test(rest))
        return { subprotocol: TERMINAL_SUBPROTOCOL, queryProtocol: PROTOCOL_VERSION };
    if (/^projects\/[^/]+\/fs\/watch-socket$/.test(rest))
        return { subprotocol: FS_WATCH_SUBPROTOCOL, queryProtocol: PROTOCOL_VERSION };
    return undefined;
}
interface WorkerSocketData {
    tunnelSocket?: { bridge: TunnelSocketBridge; response: Response };
    workspaceToken?: string;
    interactive?: InteractiveSession;
    workerToken?: string;
    machineId: string;
    ready: boolean;
    git?: EphemeralGitChannel;
}

/** Keeps the live connection of each machine and puts its requests on it. */
class WorkerHub {
    readonly sockets = new Map<string, ServerWebSocket<WorkerSocketData>>();
    private readonly queues = new WeakMap<
        ServerWebSocket<WorkerSocketData>,
        { tail: Promise<void>; jobs: number; bytes: number }
    >();
    constructor(
        private readonly store: BackendStore,
        private readonly machines: BackendMachines,
        private readonly tasks: BackendTasks
    ) {}

    online = (machineId: string) => this.sockets.get(machineId)?.data.ready === true;

    send(socket: ServerWebSocket<WorkerSocketData>, message: BackendServerMessage): boolean {
        // 0: dropped because the connection is closing; -1 (queued) and a byte count both mean it is on its way.
        return socket.send(JSON.stringify(message)) !== 0;
    }

    async flush(machineId: string): Promise<void> {
        const socket = this.sockets.get(machineId);
        if (!socket?.data.ready) return;
        await this.enqueue(socket, 0, () => this.flushSocket(socket));
    }

    private current(socket: ServerWebSocket<WorkerSocketData>): boolean {
        return this.sockets.get(socket.data.machineId) === socket;
    }

    private async authorized(tx: BackendTransaction, socket: ServerWebSocket<WorkerSocketData>) {
        const { workerToken, machineId } = socket.data;
        if (!this.current(socket)) return false;
        if (!workerToken) throw new BackendError('unauthorized');
        const actor = await this.store.authenticate(tx, workerToken);
        if (actor.kind !== 'worker' || actor.machineId !== machineId) throw new BackendError('unauthorized');
        return this.current(socket);
    }

    private async flushSocket(socket: ServerWebSocket<WorkerSocketData>): Promise<void> {
        const { machineId } = socket.data;
        const envelopes = await this.store.db.write(async tx =>
            (await this.authorized(tx, socket)) ? this.machines.outgoing(tx, machineId) : []
        );
        if (!this.current(socket)) return;
        const delivered: string[] = [];
        for (const envelope of envelopes) {
            if (!this.send(socket, envelope)) break;
            delivered.push(envelope.id);
        }
        if (delivered.length)
            await this.store.db.write(async tx => {
                if (!(await this.authorized(tx, socket))) return;
                for (const id of delivered) await this.machines.delivered(tx, machineId, id);
            });
    }

    private enqueue(socket: ServerWebSocket<WorkerSocketData>, bytes: number, work: () => Promise<void>) {
        let queue = this.queues.get(socket);
        if (!queue) {
            queue = { tail: Promise.resolve(), jobs: 0, bytes: 0 };
            this.queues.set(socket, queue);
        }
        if (queue.jobs === 64 || queue.bytes + bytes > 8 * 1024 * 1024) {
            this.close(socket);
            socket.close(1013, 'Worker is sending messages too quickly');
            return Promise.resolve();
        }
        const pending = queue;
        pending.jobs++;
        pending.bytes += bytes;
        pending.tail = pending.tail
            .then(async () => {
                if (this.current(socket)) await work();
            })
            .catch(error => {
                if (!this.current(socket)) return;
                this.close(socket);
                if (error instanceof BackendError) socket.close(4002, error.code);
                else socket.close(1011, 'Worker message failed');
            })
            .finally(() => {
                pending.jobs--;
                pending.bytes -= bytes;
            });
        return pending.tail;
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

    message(socket: ServerWebSocket<WorkerSocketData>, raw: string | Buffer): void {
        void this.enqueue(socket, Buffer.byteLength(raw), () => this.handleMessage(socket, raw));
    }

    private async handleMessage(socket: ServerWebSocket<WorkerSocketData>, raw: string | Buffer): Promise<void> {
        const { machineId } = socket.data;
        const { backendId } = this.store;
        let message: BackendWorkerMessage | import('./githubChannel').EphemeralGitResponse;
        try {
            message = JSON.parse(String(raw));
        } catch {
            throw new BackendError('invalid');
        }
        if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
            throw new BackendError('invalid');
        }
        if (message.type === 'hello') {
            const committed = await this.store.db.write(async tx => {
                if (!(await this.authorized(tx, socket))) return false;
                await this.machines.hello(tx, machineId, message);
                return true;
            });
            if (!committed || !this.current(socket)) return;
            socket.data.ready = true;
            socket.data.git?.disconnect();
            socket.data.git = new EphemeralGitChannel(
                { backendId, machineId },
                message => socket.send(JSON.stringify(message)) !== 0
            );
            this.send(socket, { type: 'welcome', backendId, machineId });
            await this.flushSocket(socket);
            return;
        }
        const chatActivityOnly = message.type === 'chat-activity';
        if (!socket.data.ready || (!chatActivityOnly && typeof (message as { id?: unknown }).id !== 'string')) {
            throw new BackendError('invalid');
        }
        if (message.type === 'github.git.result') {
            if ((await this.store.db.read(tx => this.authorized(tx, socket))) && this.current(socket))
                socket.data.git?.receive(message);
            return;
        }
        const reply = await this.store.db.write(async tx => {
            if (!(await this.authorized(tx, socket))) return;
            await this.machines.seen(tx, machineId);
            if (message.type === 'ack') {
                await this.machines.ack(tx, machineId, message.id, message.state, message.reason);
            } else if (message.type === 'result') {
                await this.machines.result(tx, machineId, message);
                return { type: 'result-ack', id: message.id } as const;
            } else if (message.type === 'chat-activity') {
                if (!Array.isArray(message.entries) || message.entries.length > 500) throw new BackendError('invalid');
                await this.tasks.upsertMachineChats(tx, machineId, message.entries);
                return { type: 'chat-activity-ack', id: message.id } as const;
            }
        });
        if (reply && this.current(socket)) this.send(socket, reply);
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
        local = false,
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
    const publicAccounts = publicAuth && new BackendPublicAccounts(auth, publicAuth.config, publicAuth.mailer);
    const browserAuth = new BackendAuthHttp(
        auth,
        undefined,
        publicAccounts,
        publicAuth?.config.social && new BackendSocialAuth(auth, publicAuth.config, publicAuth.social)
    );
    const github = new BackendGitHub(store);
    const invitations = new BackendInvitations(store);
    const profiles = new BackendProfiles(store);
    const machines = new BackendMachines(store, local);
    const hostedMachines = new BackendMachines(store);
    const clientTrust = new BackendClientTrust(store);
    const tasks = new BackendTasks(store, machines);
    const retention = new BackendTaskRetention(store, tasks);
    const settings = new BackendSettingsService(store);
    const memory = new BackendMemory(store, machines);
    const tunnel = new BackendDaemonTunnel(store, machines);
    const hub = new WorkerHub(store, machines, tasks);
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
    const executeGitHub = async (bearer: string, spaceId: string, body: Body) => {
        if (!githubIssuer) throw new BackendError('forbidden');
        const { pullRequest, chatId, folderId, ...selection } = body;
        if (typeof chatId !== 'string' || typeof folderId !== 'string') throw new BackendError('invalid');
        const validateTarget = async (tx: BackendTransaction) => {
            const actor = await store.authenticate(tx, bearer);
            if (actor.kind !== 'client') throw new BackendError('forbidden');
            const native = await tx.one<{ machineId: string; ownerUserId: string }>(
                'SELECT "machineId", "ownerUserId" FROM machine_chats WHERE id=$1 AND "spaceId"=$2',
                [chatId, spaceId]
            );
            if (!native || native.ownerUserId !== actor.userId) throw new BackendError('not_found');
            if (native.machineId !== selection.machineId) throw new BackendError('forbidden');
            const folder = (await tasks.folders(tx, actor, spaceId)).find(folder => folder.id === folderId);
            const remote = folder?.git?.url;
            const repository = remote && isGitHubComRemote(remote) && parseRemote(remote);
            if (!repository || `${repository.owner}/${repository.name}`.toLowerCase() !== selection.repository)
                throw new BackendError('forbidden');
            return actor;
        };
        const lease = await store.db.write(async tx =>
            github.authorize(tx, await validateTarget(tx), spaceId, selection)
        );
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
            await createTeamPullRequest(
                github,
                githubIssuer,
                worker,
                lease.authorization,
                pullRequest as { title: string; body: string; head: string; base: string },
                undefined,
                async () => {
                    await store.db.write(validateTarget);
                }
            );
        } else {
            if (pullRequest !== undefined) throw new BackendError('invalid');
            const socket = hub.sockets.get(lease.machineId);
            if (!socket?.data.ready || !socket.data.git) throw new BackendError('conflict', 'The machine is offline');
            const channel = socket.data.git;
            await github.execute(worker, lease.authorization, githubIssuer, async (token, context) => {
                const { actor, machineRow } = await store.db.write(async tx => {
                    const actor = await validateTarget(tx);
                    const machineRow = await tx.one<{ ownerUserId: string }>(
                        'SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
                        [lease.machineId]
                    );
                    if (!machineRow) throw new BackendError('forbidden');
                    return { actor, machineRow };
                });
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
    };
    /** The memory routes of one scope: a Space's notes (its ID is the first parameter) or the caller's personal notes. */
    const memoryRoutes = (prefix: string, spaceOf: (params: string[]) => string | null): [string, RegExp, Route][] => {
        const at = (suffix = '') => new RegExp(`^${prefix}${suffix}$`);
        const noteOf = (params: string[]) => params[params.length - 1]!;
        return [
            ['GET', at(), ({ tx, actor, params, execution }) => memory.list(tx, actor, spaceOf(params), execution)],
            [
                'POST',
                at(),
                ({ tx, actor, params, body, execution }) => memory.create(tx, actor, spaceOf(params), body, execution),
            ],
            [
                'POST',
                at('/import'),
                ({ tx, actor, params, body, execution }) => memory.import(tx, actor, spaceOf(params), body, execution),
            ],
            [
                'GET',
                at('/([^/]+)'),
                ({ tx, actor, params, execution }) => memory.get(tx, actor, spaceOf(params), noteOf(params), execution),
            ],
            [
                'PATCH',
                at('/([^/]+)'),
                ({ tx, actor, params, body, execution }) =>
                    memory.update(tx, actor, spaceOf(params), noteOf(params), body, execution),
            ],
            [
                'DELETE',
                at('/([^/]+)'),
                ({ tx, actor, params, execution }) =>
                    memory.remove(tx, actor, spaceOf(params), noteOf(params), execution),
            ],
        ];
    };
    const routes: [method: string, pattern: RegExp, route: Route, scope?: 'write'][] = [
        [
            'POST',
            /^\/v1\/github\/installations$/,
            async ({ tx, actor, body }) => {
                if (
                    Object.keys(body).some(key => !['installationId', 'teamId'].includes(key)) ||
                    !(body.teamId === null || typeof body.teamId === 'string')
                )
                    throw new BackendError('invalid');
                await github.bindInstallation(tx, actor, body.installationId as number, body.teamId);
                return { ok: true };
            },
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)\/github$/, ({ tx, actor, params: [space] }) => github.get(tx, actor, space)],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/github$/,
            ({ tx, actor, params: [space], body }) => github.put(tx, actor, space, body),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/github\/authorizations$/,
            ({ tx, actor, params: [space], body }) => github.authorize(tx, actor, space, body),
        ],
        ['GET', /^\/v1\/settings\/user$/, ({ tx, actor }) => settings.get(tx, actor, 'user')],
        ['PUT', /^\/v1\/settings\/user$/, ({ tx, actor, body }) => settings.put(tx, actor, 'user', undefined, body)],
        [
            'GET',
            /^\/v1\/teams\/([^/]+)\/settings$/,
            ({ tx, actor, params: [id] }) => settings.get(tx, actor, 'team', id),
        ],
        [
            'PUT',
            /^\/v1\/teams\/([^/]+)\/settings$/,
            ({ tx, actor, params: [id], body }) => settings.put(tx, actor, 'team', id, body),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/settings$/,
            ({ tx, actor, params: [id] }) => settings.get(tx, actor, 'space', id),
        ],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/settings$/,
            ({ tx, actor, params: [id], body }) => settings.put(tx, actor, 'space', id, body),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/settings\/resolved$/,
            ({ tx, actor, params: [id] }) => settings.resolved(tx, actor, id),
        ],
        // Before the note routes, which would read `summary` as a note.
        ['GET', /^\/v1\/memory\/summary$/, ({ tx, actor }) => memory.summary(tx, actor)],
        ...memoryRoutes('/v1/spaces/([^/]+)/memory', params => params[0]!),
        ...memoryRoutes('/v1/memory', () => null),
        [
            'GET',
            /^\/v1\/identity$/,
            async ({ tx, actor }) => {
                const user =
                    actor.kind === 'client'
                        ? await new BackendProfiles(store).identityUser(tx, actor.userId)
                        : undefined;
                return {
                    backendId: store.backendId,
                    protocol: BACKEND_PROTOCOL_VERSION,
                    principal: actor,
                    ...(user && { user }),
                };
            },
        ],
        ['GET', /^\/v1\/users$/, ({ tx, actor, query }) => store.users(tx, actor, query.get('teamId') ?? undefined)],
        ['POST', /^\/v1\/users$/, ({ tx, actor, body }) => store.createUser(tx, actor, body.name as string)],
        [
            'POST',
            /^\/v1\/users\/([^/]+)\/state$/,
            async ({ tx, actor, params: [user], body }) => {
                const view = await store.setUserDisabled(tx, actor, user, body.disabled);
                // The account's machines act for it: their connections close and reconnect is refused until it is enabled.
                if (!view.disabled) return view;
                const machineIds = await tx.all<{ id: string }>(
                    'SELECT id FROM machines WHERE "ownerUserId"=$1 AND "revokedAt" IS NULL',
                    [user]
                );
                return new AfterBackendCommit(() => {
                    for (const { id } of machineIds) hub.disconnect(id);
                    return view;
                });
            },
        ],
        [
            'POST',
            /^\/v1\/users\/([^/]+)\/credentials$/,
            ({ tx, actor, params: [user] }) => store.resetCredential(tx, actor, user),
        ],
        ['GET', /^\/v1\/teams$/, ({ tx, actor }) => store.teams(tx, actor)],
        [
            'GET',
            /^\/v1\/organizations$/,
            async ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const teams = await store.teams(tx, actor);
                const orgs = await Promise.all(teams.map(team => store.browserOrganization(tx, team)));
                orgs.sort((a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal)));
                return orgs;
            },
        ],
        [
            'POST',
            /^\/v1\/organizations$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                if (
                    publicAccounts &&
                    publicAuth &&
                    !publicAccounts.capabilities(publicAuth.config.publicOrigin ?? '').organizationCreation
                )
                    throw new BackendError('not_found');
                if (Object.keys(body).some(key => key !== 'name')) throw new BackendError('invalid');
                return await store.createClientOrganization(tx, actor.userId, body.name, {
                    requireVerifiedEmail: Boolean(publicAuth),
                    maxOwned: publicAuth ? OWN_ORGANIZATION_LIMIT : undefined,
                });
            },
        ],
        [
            'GET',
            /^\/v1\/directory$/,
            async ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const account = await profiles.get(tx, actor.userId);
                let teams = await store.teams(tx, actor);
                let organizations = await Promise.all(teams.map(team => store.browserOrganization(tx, team)));
                if (publicAccounts && !organizations.some(org => org.personal)) {
                    await publicAccounts.personalOrganization(tx, actor.userId);
                    teams = await store.teams(tx, actor);
                    organizations = await Promise.all(teams.map(team => store.browserOrganization(tx, team)));
                }
                organizations.sort((a, b) => Number(Boolean(b.personal)) - Number(Boolean(a.personal)));
                const personalOrg = organizations.find(org => org.personal);
                const spaces = await store.spaces(tx, actor, true);
                const pendingInvitations = await invitations.mine(tx, actor);
                return {
                    account,
                    ...(personalOrg && { personalOrganizationId: personalOrg.id }),
                    organizations,
                    spaces,
                    ...(pendingInvitations.length > 0 && { pendingInvitations }),
                };
            },
            'write',
        ],
        [
            'GET',
            /^\/v1\/profile$/,
            ({ tx, actor }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                return profiles.get(tx, actor.userId);
            },
        ],
        [
            'POST',
            /^\/v1\/profile$/,
            ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                if (Object.keys(body).some(key => !['name', 'avatar', 'preferredLocale'].includes(key)))
                    throw new BackendError('invalid');
                return profiles.update(tx, actor.userId, body);
            },
        ],
        [
            'GET',
            /^\/v1\/client-trust$/,
            ({ tx, actor, credentialId }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                return clientTrust.status(tx, actor.userId, credentialId);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/request$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                browserAuth.limiter.consume(`client-trust:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const result = await clientTrust.request(tx, actor.userId, credentialId, body);

                return result;
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/code$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                browserAuth.limiter.consume(`client-trust:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const result = await clientTrust.code(tx, actor.userId, credentialId, body.requestId);

                return result;
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/confirm$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                browserAuth.limiter.consume(`client-trust:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const result = await clientTrust.confirm(tx, actor.userId, credentialId, body.requestId, body.code);
                if (!result) throw new BackendError('invalid');
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/approve$/,
            async ({ tx, actor, credentialId, body }) => {
                if (actor.kind !== 'client' || !credentialId) throw new BackendError('forbidden');
                browserAuth.limiter.consume(`client-trust-approve:${credentialId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const result = await clientTrust.approveNumber(
                    tx,
                    actor.userId,
                    credentialId,
                    body.requestId,
                    body.number
                );
                if (result === true) return { ok: true };
                return new AfterBackendCommit(() => {
                    throw new BackendError(
                        result,
                        result === 'rate_limited'
                            ? 'Too many attempts for this sign-in request'
                            : 'The number does not match'
                    );
                });
            },
        ],
        [
            'GET',
            /^\/v1\/client-trust\/physical-requests$/,
            ({ tx, actor, token }) => {
                if (actor.kind !== 'worker') throw new BackendError('forbidden');
                return clientTrust.physicalRequests(tx, token);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/physical-code$/,
            ({ tx, actor, token, body }) => {
                if (actor.kind !== 'worker') throw new BackendError('forbidden');
                browserAuth.limiter.consume(`physical-trust:${actor.machineId}`, AUTH_RATE_ACCOUNT_LIMIT);
                return clientTrust.physicalCode(tx, token, body.requestId);
            },
        ],
        [
            'POST',
            /^\/v1\/client-trust\/physical-confirm-desktop$/,
            ({ tx, actor, token, body }) => {
                if (actor.kind !== 'worker') throw new BackendError('forbidden');
                browserAuth.limiter.consume(`physical-trust:${actor.machineId}`, AUTH_RATE_ACCOUNT_LIMIT);
                return clientTrust.confirmLocalDesktop(tx, token, body.desktopToken, body.name);
            },
        ],
        [
            'DELETE',
            /^\/v1\/client-trust\/([^/]+)$/,
            async ({ tx, actor, credentialId, params: [id] }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                await clientTrust.revoke(tx, actor.userId, credentialId, id);
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/sessions$/,
            async ({ tx, actor, token }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const identity = await auth.clientIdentity(tx, actor.userId, token);
                return auth.sessions(tx, actor.userId, identity.kind === 'browser' ? identity.id : undefined);
            },
        ],
        [
            'POST',
            /^\/v1\/sessions\/revoke$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                if (typeof body.id !== 'string' || !body.id) throw new BackendError('invalid');
                await auth.revoke(tx, actor.userId, body.id);
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/sessions\/revoke-others$/,
            async ({ tx, actor, token }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                await auth.revokeOthers(tx, actor.userId, await auth.clientIdentity(tx, actor.userId, token));
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/credentials$/,
            async ({ tx, actor, token }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                const identity = await auth.clientIdentity(tx, actor.userId, token);
                return auth.credentials(tx, actor.userId, identity.kind === 'desktop' ? identity.id : undefined);
            },
        ],
        [
            'POST',
            /^\/v1\/credentials\/revoke$/,
            async ({ tx, actor, body }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                if (typeof body.id !== 'string' || !body.id) throw new BackendError('invalid');
                await auth.revokeCredential(tx, actor.userId, body.id);
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/invitations$/,
            ({ tx, actor, query }) => invitations.list(tx, actor, query.get('teamId') ?? ''),
            'write',
        ],
        [
            'POST',
            /^\/v1\/invitations$/,
            ({ tx, actor, body }) =>
                invitations.issue(tx, actor, body as unknown as import('@clowdy/protocol').BackendInvitationInput),
        ],
        [
            'POST',
            /^\/v1\/invitations\/revoke$/,
            async ({ tx, actor, body }) => {
                if (typeof body.teamId !== 'string' || typeof body.id !== 'string') throw new BackendError('invalid');
                await invitations.revoke(tx, actor, body.teamId, body.id);
                return { ok: true };
            },
        ],
        ['GET', /^\/v1\/invitations\/mine$/, ({ tx, actor }) => invitations.mine(tx, actor), 'write'],
        [
            'POST',
            /^\/v1\/invitations\/([^/]+)\/accept$/,
            ({ tx, actor, params: [id] }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                return invitations.acceptById(tx, actor.userId, id);
            },
        ],
        [
            'POST',
            /^\/v1\/invitations\/([^/]+)\/decline$/,
            ({ tx, actor, params: [id] }) => {
                if (actor.kind !== 'client') throw new BackendError('forbidden');
                return invitations.declineById(tx, actor.userId, id);
            },
        ],
        [
            'GET',
            /^\/v1\/members$/,
            async ({ tx, actor, query }) => {
                const teamId = query.get('teamId') ?? '';
                const memberships = await store.memberships(tx, actor, teamId);
                const users = await Promise.all(
                    (await store.users(tx, actor, teamId)).map(async user => ({
                        ...user,
                        avatar: await profiles.avatar(tx, user.id),
                    }))
                );
                return { memberships, users };
            },
        ],
        [
            'POST',
            /^\/v1\/members$/,
            async ({ tx, actor, body }) => {
                if (typeof body.teamId !== 'string' || typeof body.userId !== 'string')
                    throw new BackendError('invalid');
                await store.setMembership(
                    tx,
                    actor,
                    body.teamId,
                    body.userId,
                    body.membership as Parameters<typeof store.setMembership>[4]
                );
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/teams$/,
            async ({ tx, actor, body }) => {
                // An Organization starts with its first administrator; one without could never be managed.
                if (typeof body.adminUserId !== 'string')
                    throw new BackendError('invalid', 'An Organization needs its first administrator');
                return store.createTeam(tx, actor, body.name as string, body.adminUserId);
            },
        ],
        [
            'GET',
            /^\/v1\/memberships$/,
            ({ tx, actor, query }) => store.memberships(tx, actor, query.get('teamId') ?? ''),
        ],
        [
            'POST',
            /^\/v1\/memberships$/,
            async ({ tx, actor, body }) => {
                if (
                    typeof body.teamId !== 'string' ||
                    typeof body.userId !== 'string' ||
                    Object.keys(body).some(
                        key => !['teamId', 'userId', 'role', 'spaceAccess', 'spaceIds'].includes(key)
                    )
                )
                    throw new BackendError('invalid');
                await store.setMembership(
                    tx,
                    actor,
                    body.teamId,
                    body.userId,
                    body.role === null
                        ? null
                        : ({ role: body.role, spaceAccess: body.spaceAccess, spaceIds: body.spaceIds } as Parameters<
                              typeof store.setMembership
                          >[4])
                );
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/audit$/,
            ({ tx, actor, query }) =>
                store.auditEvents(tx, actor, {
                    teamId: query.get('teamId'),
                    after: query.get('after'),
                    limit: query.get('limit'),
                }),
        ],
        [
            'POST',
            /^\/v1\/pairings$/,
            ({ machines, tx, actor, body }) => machines.createPairing(tx, actor, body.ownerUserId),
        ],
        [
            'GET',
            /^\/v1\/machines$/,
            ({ machines, tx, actor, credentialId }) => machines.list(tx, actor, hub.online, credentialId),
        ],
        [
            'GET',
            /^\/v1\/machines\/([^/]+)$/,
            ({ machines, tx, actor, credentialId, params: [machine] }) =>
                machines.get(tx, actor, machine, hub.online(machine), credentialId),
            'write',
        ],
        [
            'PATCH',
            /^\/v1\/machines\/([^/]+)$/,
            async ({ machines, tx, actor, credentialId, params: [machine], body }) => {
                const view = await machines.update(tx, actor, machine, body, hub.online(machine), credentialId);
                // Requests of users who lost the machine fail now rather than at the next delivery.
                return new AfterBackendCommit(async () => {
                    await hub.flush(machine);
                    return view;
                });
            },
        ],
        [
            'DELETE',
            /^\/v1\/machines\/([^/]+)$/,
            async ({ machines, tx, actor, params: [machine] }) => {
                await machines.revoke(tx, actor, machine);
                return new AfterBackendCommit(() => {
                    hub.disconnect(machine);
                    return { ok: true };
                });
            },
        ],
        [
            'POST',
            /^\/v1\/machines\/([^/]+)\/spaces$/,
            async ({ machines, tx, actor, params: [machine], body }) => {
                await machines.setSpaceGrant(tx, actor, machine, body.spaceId, body.granted);
                return { ok: true };
            },
        ],
        [
            'PUT',
            /^\/v1\/machines\/([^/]+)\/workspace-grants\/([^/]+)$/,
            ({ machines, tx, actor, params: [machine, user], body }) =>
                machines.grantWorkspace(tx, actor, machine, user, body),
        ],
        [
            'DELETE',
            /^\/v1\/machines\/([^/]+)\/workspace-grants\/([^/]+)$/,
            async ({ machines, tx, actor, params: [machine, user] }) => {
                await machines.revokeWorkspace(tx, actor, machine, user);
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/machines\/([^/]+)\/requests$/,
            async ({ machines, tx, token, actor, params: [machine], body }) => {
                const request = await machines.createRequest(tx, actor, machine, body);
                return new AfterBackendCommit(async () => {
                    await hub.flush(machine);
                    return await store.db.write(async tx =>
                        machines.getRequest(tx, await store.authenticate(tx, token), machine, request.id)
                    );
                });
            },
        ],
        [
            'GET',
            /^\/v1\/machines\/([^/]+)\/requests\/([^/]+)$/,
            ({ machines, tx, actor, params: [machine, request] }) => machines.getRequest(tx, actor, machine, request),
            'write',
        ],
        ['GET', /^\/v1\/spaces$/, ({ tx, actor, query }) => store.spaces(tx, actor, query.get('archived') === '1')],
        [
            'POST',
            /^\/v1\/spaces$/,
            async ({ tx, actor, body }) => {
                if (Object.keys(body).some(key => !['teamId', 'name', 'personal'].includes(key)))
                    throw new BackendError('invalid');
                if (typeof body.teamId !== 'string') throw new BackendError('invalid');
                if (body.personal !== undefined && typeof body.personal !== 'boolean')
                    throw new BackendError('invalid');
                if (body.name !== undefined || !body.personal) {
                    if (typeof body.name !== 'string' || !body.name.trim()) throw new BackendError('invalid');
                }
                return store.createSpace(tx, actor, body.teamId, (body.name as string | undefined) ?? 'Personal', {
                    ...(body.personal && { personal: true }),
                });
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/transfer$/,
            ({ tx, actor, body }) => {
                if (
                    Object.keys(body).some(key => !['teamId', 'name', 'sourceBackendId', 'sourceSpaceId'].includes(key))
                )
                    throw new BackendError('invalid');
                const { teamId, name, sourceBackendId, sourceSpaceId } = body;
                const idPattern = /^[A-Za-z0-9_-]{1,200}$/;
                if (
                    typeof teamId !== 'string' ||
                    typeof name !== 'string' ||
                    !name.trim() ||
                    typeof sourceBackendId !== 'string' ||
                    !idPattern.test(sourceBackendId) ||
                    typeof sourceSpaceId !== 'string' ||
                    !idPattern.test(sourceSpaceId)
                )
                    throw new BackendError('invalid');
                return store.createSpace(tx, actor, teamId, name, {
                    transferSource: { backendId: sourceBackendId, spaceId: sourceSpaceId },
                });
            },
        ],
        ['GET', /^\/v1\/spaces\/([^/]+)$/, ({ tx, actor, params: [space] }) => store.space(tx, actor, space)],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/task-attachment-usage$/,
            async ({ tx, actor, params: [spaceId] }) => {
                const { space } = await store.spaceFor(tx, actor, spaceId);
                return store.attachmentQuota.usage(tx, space.teamId);
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/task-retention$/,
            ({ tx, actor, params: [space] }) => retention.get(tx, actor, space),
        ],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/task-retention$/,
            ({ tx, actor, params: [space], body }) => retention.put(tx, actor, space, body),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/task-retention\/preview$/,
            ({ tx, actor, params: [space], body }) => retention.preview(tx, actor, space, body),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)$/,
            async ({ tx, actor, params: [spaceId], body }) => {
                if (Object.keys(body).some(key => !['name', 'archived', 'teamId'].includes(key)))
                    throw new BackendError('invalid');
                const current = await store.space(tx, actor, spaceId);
                const changes: Record<string, unknown> = {};
                if (body.name !== undefined) changes.name = body.name;
                if (body.archived !== undefined) changes.archived = body.archived;
                if (body.teamId !== undefined) changes.targetTeamId = body.teamId;
                return store.updateSpace(tx, actor, current.teamId, spaceId, changes);
            },
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/icon$/,
            async ({ tx, actor, params: [spaceId] }) => {
                await store.clearSpaceIcon(tx, actor, spaceId);
                return { ok: true };
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/folders$/,
            ({ tx, actor, params: [space] }) => tasks.folders(tx, actor, space),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/folders$/,
            ({ tx, actor, params: [space], body }) => tasks.createFolder(tx, actor, space, body),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/folders\/([^/]+)$/,
            ({ tx, actor, params: [space, folder], body }) => tasks.updateFolder(tx, actor, space, folder, body),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/folders\/([^/]+)$/,
            ({ tx, actor, params: [space, folder] }) => tasks.deleteFolder(tx, actor, space, folder),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)\/attach$/,
            ({ tx, actor, params: [space, task, attachment], execution }) =>
                tasks.attachAttachment(tx, actor, space, task, attachment, execution),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)$/,
            ({ tx, actor, params: [space, task, attachment], execution }) =>
                tasks.detachAttachment(tx, actor, space, task, attachment, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/import$/,
            async ({ tx, actor, params: [space], body }) => {
                const input = body as unknown as BackendSpaceImport;
                const result = await tasks.importSpace(tx, actor, space, input);
                if (result.imported > 0) {
                    const importedIds = result.importedTaskIds && new Set(result.importedTaskIds);
                    if (input.tasks.some(task => task.archivedAt != null && (!importedIds || importedIds.has(task.id))))
                        await preserveImportedTaskArchive(tx, space);
                }
                return result;
            },
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/chats\/([^/]+)\/tasks$/,
            ({ tx, actor, params: [space, chat] }) => tasks.linkedTasks(tx, actor, space, chat, { readOnly: true }),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/chats$/,
            ({ tx, actor, params: [space, task] }) => tasks.taskActivity(tx, actor, space, task, { readOnly: true }),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/local-chats$/,
            ({ tx, actor, params: [space, task], body, execution }) =>
                tasks.recordLocalChat(tx, actor, space, task, execution, body),
        ],
        [
            'PUT',
            /^\/v1\/spaces\/([^/]+)\/machine-chats\/([^/]+)$/,
            ({ tx, actor, params: [space, chat], body, execution }) =>
                tasks.registerMachineChat(tx, actor, space, chat, body, execution),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/archive$/,
            ({ tx, actor, params: [space], query }) =>
                tasks.archived(
                    tx,
                    actor,
                    space,
                    { limit: query.get('limit'), after: query.get('after') },
                    { readOnly: true }
                ),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/labels$/,
            ({ tx, actor, params: [space], body }) => tasks.createLabel(tx, actor, space, body),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ tx, actor, params: [space, label], body }) => tasks.updateLabel(tx, actor, space, label, body),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/labels\/([^/]+)$/,
            ({ tx, actor, params: [space, label] }) => tasks.deleteLabel(tx, actor, space, label),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/archive$/,
            async ({ tx, actor, params: [space], body, execution }) => {
                if (body.cancel !== undefined && typeof body.cancel !== 'boolean') throw new BackendError('invalid');
                return tasks.archiveBatch(tx, actor, space, body, execution);
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/archive$/,
            async ({ tx, actor, params: [space, task], body, execution }) => {
                if (body.cancel !== undefined && typeof body.cancel !== 'boolean') throw new BackendError('invalid');
                return tasks.archive(tx, actor, space, task, body.cancel === true, execution);
            },
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/unarchive$/,
            ({ tx, actor, params: [space, task] }) => tasks.unarchive(tx, actor, space, task),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ tx, actor, params: [space, task, comment], body, execution }) =>
                tasks.editComment(tx, actor, space, task, comment, body.body, execution),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments\/([^/]+)$/,
            ({ tx, actor, params: [space, task, comment], execution }) =>
                tasks.deleteComment(tx, actor, space, task, comment, execution),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            ({ tx, actor, params: [space, task, location], body, execution }) =>
                tasks.updateLocation(tx, actor, space, task, location, body, execution),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/ai-members$/,
            ({ tx, actor, params: [space] }) => tasks.aiMembers(tx, actor, space),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/ai-members$/,
            ({ tx, actor, params: [space], body }) => tasks.saveAiMember(tx, actor, space, body),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/assignees$/,
            ({ tx, actor, params: [space] }) => tasks.assignees(tx, actor, space),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/revision$/,
            ({ tx, actor, params: [space] }) => tasks.revision(tx, actor, space, { readOnly: true }),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks$/,
            ({ tx, actor, params: [space] }) => tasks.board(tx, actor, space, { readOnly: true }),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks$/,
            ({ tx, actor, params: [space], body, execution }) =>
                tasks.create(tx, actor, space, body as { title: string }, execution),
        ],
        [
            'GET',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ tx, actor, params: [space, task] }) => tasks.detail(tx, actor, space, task, { readOnly: true }),
        ],
        [
            'PATCH',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/,
            ({ tx, actor, params: [space, task], body, execution }) =>
                tasks.update(tx, actor, space, task, body, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/comments$/,
            ({ tx, actor, params: [space, task], body, execution }) =>
                tasks.comment(tx, actor, space, task, body.body, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/claims$/,
            ({ tx, actor, params: [space, task], execution }) => tasks.claim(tx, actor, space, task, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/claims\/([^/]+)$/,
            ({ tx, actor, params: [space, claim], body, execution }) =>
                tasks.settleClaim(tx, actor, space, claim, body.state, body.reason, execution),
        ],
        [
            'POST',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations$/,
            ({ tx, actor, params: [space, task], body, execution }) =>
                tasks.addLocation(tx, actor, space, task, body, execution),
        ],
        [
            'DELETE',
            /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/locations\/([^/]+)$/,
            async ({ tx, actor, params: [space, task, location] }) => {
                await tasks.removeLocation(tx, actor, space, task, location);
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

    const withTaskFileEffects = async <T>(
        work: (tx: BackendTransaction, files: BackendTaskFileEffects) => Promise<T>
    ): Promise<T> => {
        const files = new BackendTaskFileEffects();
        const result = await store.db.write(async tx => {
            try {
                return await work(tx, files);
            } catch (error) {
                const failures = files.rollback();
                if (failures.length)
                    console.warn('Could not clean up task attachments after rollback', failures.length);
                throw error;
            }
        });
        const { failures, queuedIds } = files.commit();
        if (failures.length) console.warn('Could not settle task attachment effects', failures.length);
        if (queuedIds.length) {
            try {
                const { failed } = await store.db.write(tx => store.attachmentQuota.cleanupRemoved(tx, queuedIds));
                if (failed) console.warn('Could not remove some task attachments', failed);
            } catch {
                console.warn('Could not clean up removed task attachments');
            }
        }
        return result;
    };

    const sweepAttachmentDeletions = async () => {
        try {
            const { failed } = await store.db.write(tx => store.attachmentQuota.cleanup(tx));
            if (failed) console.warn('Could not remove some task attachments', failed);
        } catch {
            console.warn('Could not check pending task attachment deletions');
        }
    };

    const dispatch = async (request: Request, token: string, machines: BackendMachines): Promise<Response> => {
        const url = new URL(request.url);
        const executionHeaders = (): BackendExecution => ({
            chatId: header(request, 'x-clowdy-chat'),
            runId: header(request, 'x-clowdy-run'),
            ownerUserId: header(request, 'x-clowdy-chat-owner'),
        });
        const githubMatch = githubExecuteRoute.exec(url.pathname);
        if (request.method === 'POST' && githubMatch) {
            const body = await readBody(request);
            return Response.json(await executeGitHub(token, decode(githubMatch[1]!), body));
        }
        const taskMatch = taskRoute.exec(url.pathname);
        if (request.method === 'DELETE' && taskMatch) {
            const spaceId = decode(taskMatch[1]!);
            const taskRef = decode(taskMatch[2]!);
            return Response.json(
                await withTaskFileEffects(async (tx, files) =>
                    tasks.remove(tx, files, await store.authenticate(tx, token), spaceId, taskRef)
                )
            );
        }
        const uploadAttachmentMatch = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments$/.exec(url.pathname);
        if (uploadAttachmentMatch && request.method === 'POST') {
            const spaceId = decode(uploadAttachmentMatch[1]!);
            const taskRef = decode(uploadAttachmentMatch[2]!);
            const execution = executionHeaders();
            const bytes = await readBytes(request, MAX_ATTACHMENT_BYTES);
            const attachment = await withTaskFileEffects(async (tx, files) =>
                tasks.uploadAttachment(
                    tx,
                    files,
                    await store.authenticate(tx, token),
                    spaceId,
                    taskRef,
                    {
                        name: url.searchParams.get('name'),
                        mediaType: request.headers.get('content-type'),
                        bytes,
                        sourceAttachmentId: url.searchParams.get('sourceAttachmentId'),
                    },
                    execution
                )
            );
            return Response.json(attachment);
        }
        const spaceIconMatch = /^\/v1\/spaces\/([^/]+)\/icon$/.exec(url.pathname);
        if (spaceIconMatch && request.method === 'PUT') {
            const spaceId = decode(spaceIconMatch[1]!);
            const bytes = await readBytes(request, MAX_SPACE_ICON_BYTES);
            return Response.json(
                await store.db.write(async tx =>
                    store.setSpaceIcon(tx, await store.authenticate(tx, token), spaceId, {
                        bytes,
                        mediaType: request.headers.get('content-type'),
                    })
                )
            );
        }
        if (spaceIconMatch && request.method === 'GET') {
            const spaceId = decode(spaceIconMatch[1]!);
            const icon = await store.db.read(async tx =>
                store.spaceIcon(tx, await store.authenticate(tx, token), spaceId)
            );
            if (!icon) throw new BackendError('not_found');
            return new Response(Buffer.from(icon.bytes), {
                headers: {
                    'content-type': icon.mediaType,
                    'x-content-type-options': 'nosniff',
                    'content-security-policy': "default-src 'none'; sandbox",
                    'cache-control': 'no-store',
                },
            });
        }
        const readAttachmentMatch = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(url.pathname);
        if (readAttachmentMatch && request.method === 'GET') {
            const spaceId = decode(readAttachmentMatch[1]!);
            const taskRef = decode(readAttachmentMatch[2]!);
            const attachmentId = decode(readAttachmentMatch[3]!);
            const readAttachment = () =>
                store.db.read(async tx =>
                    tasks.readAttachment(tx, await store.authenticate(tx, token), spaceId, taskRef, attachmentId, {
                        readOnly: true,
                    })
                );
            let loaded: Awaited<ReturnType<typeof readAttachment>>;
            try {
                loaded = await readAttachment();
            } catch (error) {
                if (error instanceof NeedsSpaceInitError) {
                    await store.db.write(async tx =>
                        tasks.initializeSpaceFor(tx, await store.authenticate(tx, token), error.spaceId)
                    );
                    loaded = await readAttachment();
                } else {
                    throw error;
                }
            }
            const { record, filePath } = loaded;
            return new Response(Bun.file(filePath), {
                headers: {
                    'content-type': record.mediaType,
                    'x-content-type-options': 'nosniff',
                    'cache-control': 'no-store',
                },
            });
        }
        for (const [method, pattern, route, scope] of routes) {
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
            const transaction = method === 'GET' && scope !== 'write' ? 'read' : 'write';
            const runRoute = () =>
                store.db[transaction](async tx =>
                    route({
                        tx,
                        token,
                        actor: await store.authenticate(tx, token),
                        credentialId: await store.credentialId(tx, token),
                        machines,
                        params,
                        body,
                        query: url.searchParams,
                        execution,
                    })
                );
            let result: unknown;
            try {
                result = await runRoute();
            } catch (error) {
                if (transaction === 'read' && error instanceof NeedsSpaceInitError) {
                    await store.db.write(async tx =>
                        tasks.initializeSpaceFor(tx, await store.authenticate(tx, token), error.spaceId)
                    );
                    result = await runRoute();
                } else {
                    throw error;
                }
            }
            const responseOptions =
                url.pathname === '/v1/client-trust' || url.pathname.startsWith('/v1/client-trust/')
                    ? { headers: { 'cache-control': 'no-store' } }
                    : undefined;
            return jsonResponse(
                request,
                result instanceof AfterBackendCommit ? await result.run() : result,
                responseOptions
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
        allowedHosts: string[],
        machines: BackendMachines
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
                    hub.message(socket, raw);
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
                          : isSpaceIconUploadRoute(request.method, ratePath)
                            ? MAX_SPACE_ICON_BYTES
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
                    const url = new URL(request.url);
                    const isWsUpgrade =
                        request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket';
                    // The static pages answer before the API's guards: no credential, no protocol header, and module scripts carry an
                    // `Origin`. Exact build files and clean SPA routes only, to GET and HEAD, from an allowed host; anything else meets
                    // the guards below.
                    if (web && !isWsUpgrade && hostAllowed(request.headers.get('host'))) {
                        const page = web.respond(request.method, url.pathname);
                        if (page) return page;
                    }
                    if (web && url.pathname.startsWith('/auth/')) {
                        if (!hostAllowed(request.headers.get('host'))) throw new BackendError('forbidden');
                        const trustedProxy = trustProxy && isLoopbackAddress(server.requestIP(request)?.address);
                        const response = await browserAuth.respond(request, trustedProxy);
                        if (request.method !== 'GET') tunnel.sweep();
                        return response;
                    }
                    if (!hostAllowed(request.headers.get('host'))) throw new BackendError('forbidden');
                    const suppliedOrigin = request.headers.get('origin');
                    if (suppliedOrigin !== null) {
                        const browserEnabled = Boolean(web || publicAuth?.config.publicOrigin);
                        const trustedProxy = trustProxy && isLoopbackAddress(server.requestIP(request)?.address);
                        const forwardedProto = trustedProxy
                            ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
                            : undefined;
                        const protocol = forwardedProto === 'https' ? 'https:' : url.protocol;
                        const expectedOrigin = `${protocol}//${url.host}`;
                        const configuredOrigin = publicAuth?.config.publicOrigin;
                        if (
                            !browserEnabled ||
                            !url.pathname.startsWith('/v1/') ||
                            request.headers.get('host') !== url.host ||
                            suppliedOrigin !== expectedOrigin ||
                            (configuredOrigin && suppliedOrigin !== configuredOrigin) ||
                            request.headers.get('sec-fetch-site') === 'cross-site'
                        )
                            throw new BackendError('forbidden');
                    }
                    const offeredProtocols = isWsUpgrade
                        ? (request.headers.get('sec-websocket-protocol') ?? '')
                              .split(',')
                              .map(part => part.trim())
                              .filter(Boolean)
                        : [];
                    const protocolHeader = request.headers.get('x-clowdy-backend-protocol');
                    const expectedWs = isWsUpgrade ? expectedBrowserWs(url.pathname) : undefined;
                    const expectedSubprotocol = expectedWs?.subprotocol;
                    const hasExpectedSubprotocol =
                        expectedSubprotocol !== undefined && offeredProtocols.includes(expectedSubprotocol);
                    const queryProtocol = url.searchParams.get('protocol');
                    const browserWsProtocolOk =
                        isWsUpgrade &&
                        suppliedOrigin !== null &&
                        protocolHeader === null &&
                        expectedWs !== undefined &&
                        (queryProtocol === null || queryProtocol === String(expectedWs.queryProtocol)) &&
                        (queryProtocol === String(expectedWs.queryProtocol) || hasExpectedSubprotocol);
                    if (protocolHeader !== String(BACKEND_PROTOCOL_VERSION) && !browserWsProtocolOk)
                        return Response.json({ error: 'protocol_mismatch' }, { status: 426 });
                    // The only route without a bearer: the one-time code is the credential.
                    if (request.method === 'POST' && url.pathname === '/v1/pair') {
                        if (suppliedOrigin !== null) throw new BackendError('forbidden');
                        const body = await readBody(request);
                        if (typeof body.code === 'string')
                            browserAuth.limiter.consume(`pair:${digest(body.code)}`, AUTH_RATE_ACCOUNT_LIMIT);
                        const paired = await store.db.write(tx => machines.pair(tx, body));
                        hub.disconnect(paired.machine.id);
                        return Response.json(paired);
                    }
                    const headerToken = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
                    const wsProtocolToken =
                        isWsUpgrade && expectedSubprotocol !== undefined
                            ? tokenFromTerminalProtocols(request.headers.get('sec-websocket-protocol'))
                            : undefined;
                    const token = headerToken ?? wsProtocolToken;
                    if (!token) throw new BackendError('unauthorized');
                    const actor = await store.db.read(tx => store.authenticate(tx, token));
                    if (suppliedOrigin !== null && actor.kind !== 'client') throw new BackendError('forbidden');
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
                        const removal = {
                            operationId,
                            journalId,
                            fingerprint,
                            origin: { branch: origin.branch, commit: origin.commit, url: origin.url },
                        };
                        const { currentWorker, machineRow, actorUserId, authorization } = await store.db.write(
                            async tx => {
                                const currentWorker = await store.authenticate(tx, token);
                                if (currentWorker.kind !== 'worker') throw new BackendError('forbidden');
                                const machineRow = await tx.one<{ ownerUserId: string }>(
                                    'SELECT "ownerUserId" FROM machines WHERE id=$1 AND "revokedAt" IS NULL',
                                    [currentWorker.machineId]
                                );
                                if (!machineRow) throw new BackendError('forbidden');
                                const actorUserId =
                                    body.actorUserId === undefined ? machineRow.ownerUserId : textId(body.actorUserId);
                                const clientActor: BackendPrincipal = {
                                    backendId: store.backendId,
                                    kind: 'client',
                                    userId: actorUserId,
                                };
                                await machines.authorizeWorkspace(tx, clientActor, currentWorker.machineId);
                                await store.spaceFor(tx, currentWorker, spaceId);
                                const folder = (await tasks.folders(tx, clientActor, spaceId)).find(
                                    f => f.id === folderId
                                );
                                const parsedRemote =
                                    folder?.git?.url && isGitHubComRemote(folder.git.url)
                                        ? parseRemote(folder.git.url)
                                        : null;
                                if (
                                    !parsedRemote ||
                                    (parsedRemote.owner + '/' + parsedRemote.name).toLowerCase() !== rawRepo
                                )
                                    throw new BackendError('forbidden');
                                if (
                                    !(await github.get(tx, clientActor, spaceId)).some(
                                        grant => grant.repository === rawRepo
                                    )
                                )
                                    throw new BackendError('not_found');
                                const revision = await github.removalOriginAuthority(
                                    tx,
                                    clientActor,
                                    spaceId,
                                    currentWorker.machineId,
                                    rawRepo
                                );
                                const authorization = await github.authorizeRemovalOrigin(
                                    tx,
                                    clientActor,
                                    spaceId,
                                    currentWorker.machineId,
                                    rawRepo,
                                    revision,
                                    removal
                                );
                                return { currentWorker, machineRow, actorUserId, authorization };
                            }
                        );
                        const socket = hub.sockets.get(currentWorker.machineId);
                        if (!socket?.data.ready || !socket.data.git) throw new BackendError('conflict');
                        await github.execute(currentWorker, authorization, githubIssuer, async (credential, lease) => {
                            const active = await store.db.read(tx => store.authenticate(tx, token));
                            if (
                                active.kind !== 'worker' ||
                                active.machineId !== currentWorker.machineId ||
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
                        const checkAccess = async (tx: BackendTransaction) => {
                            const actor = await store.authenticate(tx, token);
                            if (actor.kind !== 'client') throw new BackendError('forbidden');
                            const access = await machines.authorizeWorkspace(
                                tx,
                                actor,
                                machineId,
                                await store.credentialId(tx, token)
                            );
                            if (!(await store.access.canUseSpace(tx, spaceId, access.userId)))
                                throw new BackendError('not_found');
                            const { space } = await store.spaceFor(
                                tx,
                                { backendId: store.backendId, kind: 'worker', machineId },
                                spaceId
                            );
                            if (space.archivedAt !== null) throw new BackendError('conflict', 'Space is archived');
                            return { actor, access, space };
                        };
                        await store.db.read(checkAccess);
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
                        const ensured = await withEnsureLock(String(machineId) + '\0' + spaceId, async () => {
                            const { space, allFolders } = await store.db.read(async tx => {
                                const { access, space } = await checkAccess(tx);
                                if (
                                    access.access !== 'owner' &&
                                    gitIdentities &&
                                    Object.values(gitIdentities).some(v => v === 'personal')
                                )
                                    throw new BackendError(
                                        'forbidden',
                                        'Only the machine owner can provision with personal Git'
                                    );
                                const rows = await tx.all<{ id: string; name: string; gitUrl: string | null }>(
                                    'SELECT id, name, "gitUrl" FROM space_folders WHERE "spaceId"=$1 ORDER BY "createdAt", id',
                                    [spaceId]
                                );
                                const allFolders = rows.map(row => ({
                                    id: row.id,
                                    name: row.name,
                                    git: row.gitUrl ? { url: row.gitUrl } : null,
                                }));
                                return { space, allFolders };
                            });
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
                                    const lease = await store.db.write(async tx => {
                                        const { actor } = await checkAccess(tx);
                                        return github.authorize(tx, actor, spaceId, {
                                            identity: 'team',
                                            machineId,
                                            repository: parsed.owner + '/' + parsed.name,
                                            operation: 'clone',
                                        });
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
                                        async (tokenValue, ctx) => {
                                            const access = await store.db.read(async tx => {
                                                const { access } = await checkAccess(tx);
                                                const currentFolder = await tx.one<{ gitUrl: string | null }>(
                                                    'SELECT "gitUrl" FROM space_folders WHERE id=$1 AND "spaceId"=$2',
                                                    [folder.id, spaceId]
                                                );
                                                if (currentFolder?.gitUrl !== folder.git?.url)
                                                    throw new BackendError('conflict');
                                                return access;
                                            });
                                            if (hub.sockets.get(machineId) !== socket)
                                                throw new BackendError('forbidden');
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
                            return tunnel.ensureSpace(
                                token,
                                machineId,
                                {
                                    spaceId,
                                    spaceName: space.name,
                                    folders,
                                    ...(scopedIdentities &&
                                        Object.keys(scopedIdentities).length > 0 && {
                                            gitIdentities: scopedIdentities,
                                        }),
                                },
                                machines
                            );
                        });
                        tunnel.sweep();
                        return Response.json(ensured);
                    }

                    const daemonTunnelMatch = /^\/v1\/machines\/([^/]+)\/daemon\/v1\/(.+)$/.exec(url.pathname);
                    if (daemonTunnelMatch) {
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        const machineId = decode(daemonTunnelMatch[1]!);
                        const rest = daemonTunnelMatch[2]!;
                        if (isWsUpgrade) {
                            let mode: TunnelSocketMode | undefined;
                            let subprotocol: string | undefined;
                            if (rest === 'interactive') {
                                if (!offeredProtocols.includes(INTERACTIVE_SUBPROTOCOL))
                                    throw new BackendError('invalid');
                                mode = 'interactive';
                                subprotocol = INTERACTIVE_SUBPROTOCOL;
                            } else if (/^terminals\/[^/]+\/stream$/.test(rest)) {
                                mode = 'terminal';
                                if (offeredProtocols.includes(TERMINAL_SUBPROTOCOL)) subprotocol = TERMINAL_SUBPROTOCOL;
                            } else if (/^projects\/[^/]+\/fs\/watch-socket$/.test(rest)) {
                                if (!offeredProtocols.includes(FS_WATCH_SUBPROTOCOL)) throw new BackendError('invalid');
                                mode = 'fs-watch';
                                subprotocol = FS_WATCH_SUBPROTOCOL;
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
                                    true,
                                    machines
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
                            return await tunnel.request(
                                token,
                                machineId,
                                request,
                                rest,
                                url.search,
                                idle => server.timeout(request, idle),
                                false,
                                machines
                            );
                        }
                        throw new BackendError('invalid');
                    }

                    if (url.pathname === '/v1/interactive') {
                        if (actor.kind !== 'client') throw new BackendError('forbidden');
                        if (!isWsUpgrade || !offeredProtocols.includes(INTERACTIVE_SUBPROTOCOL))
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
                                    if (
                                        !routes.some(([m, pattern]) => m === method && pattern.test(path)) &&
                                        !(method === 'DELETE' && taskRoute.test(path)) &&
                                        !(method === 'POST' && githubExecuteRoute.test(path))
                                    )
                                        return;
                                    if (path.includes('/local-chats')) return;
                                    return method === 'GET'
                                        ? ['control', 'interactive', 'background']
                                        : ['control', 'interactive'];
                                },
                                authorize: async () => {
                                    try {
                                        return await store.db.read(
                                            async tx => (await store.authenticate(tx, token)).kind === 'client'
                                        );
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
                                        return await dispatch(req, token, machines);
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
                    if (request.method === 'POST' && url.pathname === '/v1/client-trust/recovery') {
                        if (!publicAuth?.mailer) throw new BackendError('forbidden');
                        const body = await readBody(request, MAX_JSON_BODY);
                        const mail = await store.db.write(async tx => {
                            const current = await store.authenticate(tx, token);
                            if (current.kind !== 'client') throw new BackendError('forbidden');
                            browserAuth.limiter.consume(`trust-recovery:${current.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                            return clientTrust.recovery(
                                tx,
                                current.userId,
                                await store.credentialId(tx, token),
                                body.requestId
                            );
                        });
                        await publicAuth.mailer.send(mail);
                        return Response.json({ ok: true, expiresAt: mail.expiresAt });
                    }
                    if (request.method === 'POST' && url.pathname === '/v1/session/revoke') {
                        if (suppliedOrigin !== null) throw new BackendError('forbidden');
                        await store.db.write(async tx => {
                            const actor = await store.authenticate(tx, token);
                            if (actor.kind !== 'client') throw new BackendError('forbidden');
                            await auth.revokeToken(tx, actor.userId, token);
                        });
                        return Response.json({ ok: true });
                    }
                    const setup = /^\/v1\/users\/([^/]+)\/setup$/.exec(url.pathname);
                    if (setup && request.method === 'POST')
                        return Response.json({
                            token: await store.db.write(async tx =>
                                auth.setupLink(tx, await store.authenticate(tx, token), decode(setup[1]!))
                            ),
                        });
                    if (url.pathname === '/v1/worker/connect') {
                        if (request.method !== 'GET' || actor.kind !== 'worker') throw new BackendError('forbidden');
                        if (
                            server.upgrade(request, {
                                data: { machineId: actor.machineId, ready: false, workerToken: token },
                            })
                        )
                            return;
                        throw new BackendError('invalid', 'Expected a WebSocket upgrade');
                    }
                    const answer = await dispatch(request, token, machines);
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
    const server = listen(hostname, port, tls, allowedHosts, machines);
    try {
        if (network && (!LOOPBACK.has(hostname) || tls || !network.tls))
            throw new Error('An additional network listener requires a plain loopback primary listener');
        const networkServer =
            network && listen(network.hostname, network.port, network.tls, network.allowedHosts, hostedMachines);
        const stop = server.stop.bind(server);
        retention.start(withTaskFileEffects, sweepAttachmentDeletions);
        return Object.assign(server, {
            workers: hub,
            network: networkServer,
            stop: async (closeActiveConnections?: boolean) => {
                tunnel.stop();
                for (const socket of interactiveSockets) socket.data.interactive?.close(1001, 'Backend stopping');
                await Promise.all([
                    stop(closeActiveConnections),
                    networkServer?.stop(closeActiveConnections),
                    retention.stop(),
                ]);
            },
        });
    } catch (error) {
        server.stop(true);
        throw error;
    }
}
