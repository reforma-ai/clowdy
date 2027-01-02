import {
    BROWSER_TUNNEL_REST,
    BROWSER_TUNNEL_SUBPROTOCOL,
    INTERACTIVE_SUBPROTOCOL,
    MAX_BACKEND_WORKSPACE_JSON_BYTES,
    REMOTE_BROWSER_CONTROL_REST,
    REMOTE_BROWSER_CONTROL_SUBPROTOCOL,
    SSH_RELAY_REST,
    SSH_RELAY_SUBPROTOCOL,
    TERMINAL_SUBPROTOCOL,
} from '@clowdy/protocol';
import { HOSTED_BROWSER_STREAM_REST, HOSTED_BROWSER_STREAM_SUBPROTOCOL } from '@clowdy/protocol/hostedBrowserStream';
import { z } from 'zod';

import { isGitHubComRemote, parseRemote } from '../../../git/githubRemote';
import { digest } from '../../crypto';
import { BackendError } from '../../errors';
import { readSpaceFolders } from '../../tasks/folders';
import { TunnelSocketBridge, type TunnelSocketMode } from '../../workspace/socket';
import { FS_WATCH_SUBPROTOCOL } from '../guards';
import { AUTH_RATE_ACCOUNT_LIMIT } from '../rateLimit';
import { parseJson, readJson } from '../validation';
import { AfterBackendCommit } from './types';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { Server } from 'bun';
import type { BackendTransaction } from '../../database';
import type { BackendMachines } from '../../machines';
import type { WorkerSocketData } from '../workerHub';
import type { BackendRouteServices, RouteEntry } from './types';

const createPairingSchema = z.strictObject({
    ownerUserId: z.string().optional(),
    linkClient: z.boolean().optional(),
});

// Field shapes are validated inside machines.pair to preserve exact domain error codes and messages.
const pairSchema = z.strictObject({
    code: z.unknown().optional(),
    machineKey: z.unknown().optional(),
    name: z.unknown().optional(),
    platform: z.unknown().optional(),
    arch: z.unknown().optional(),
    remoteAccess: z.unknown().optional(),
});

const patchMachineSchema = z.strictObject({
    name: z.string().optional(),
    controllerRequired: z.boolean().optional(),
});

const accountPreferenceSchema = z.strictObject({ enabled: z.boolean() });

const createMachineRequestSchema = z.strictObject({
    requestId: z.string(),
    op: z.string(),
    payload: z.unknown().optional(),
    spaceId: z.string().nullable().optional(),
    chatId: z.string().nullable().optional(),
    runId: z.string().nullable().optional(),
    ttlMs: z.unknown().optional(),
});

const ensureSpaceSchema = z.strictObject({
    gitIdentities: z.record(z.string(), z.enum(['team', 'personal'])).optional(),
    folderIds: z.array(z.string().min(1)).optional(),
});

export function machineRoutes(services: BackendRouteServices): RouteEntry[] {
    const { store, hub, tunnel } = services;

    return [
        [
            'POST',
            /^\/v1\/pairings$/,
            ({ machines, tx, actor, credentialId, body }) => {
                const { ownerUserId, linkClient } = parseJson(body, createPairingSchema);
                if (linkClient && (actor.kind !== 'client' || !credentialId || credentialId.startsWith('bs:')))
                    throw new BackendError('forbidden');
                return machines.createPairing(tx, actor, ownerUserId, linkClient ? credentialId : undefined);
            },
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
                machines.get(tx, actor, machine!, hub.online(machine!), credentialId),
            'write',
        ],
        [
            'PUT',
            /^\/v1\/machines\/([^/]+)\/account-preference$/,
            ({ machines, tx, actor, credentialId, params: [machine], body }) => {
                const { enabled } = parseJson(body, accountPreferenceSchema);
                return machines.setAccountPreference(tx, actor, machine!, enabled, hub.online(machine!), credentialId);
            },
        ],
        [
            'PATCH',
            /^\/v1\/machines\/([^/]+)$/,
            async ({ machines, tx, actor, credentialId, params: [machine], body }) => {
                const input = parseJson(body, patchMachineSchema);
                const view = await machines.update(tx, actor, machine!, input, hub.online(machine!), credentialId);
                // Requests of users who lost the machine fail now rather than at the next delivery.
                return new AfterBackendCommit(async () => {
                    hub.notifyMachineName(machine!, view.name);
                    await tunnel.sweep();
                    await hub.flush(machine!);
                    return view;
                });
            },
        ],
        [
            'DELETE',
            /^\/v1\/machines\/([^/]+)$/,
            async ({ machines, tx, actor, params: [machine] }) => {
                await machines.revoke(tx, actor, machine!);
                return new AfterBackendCommit(async () => {
                    hub.disconnect(machine!);
                    await tunnel.sweep();
                    return { ok: true };
                });
            },
        ],
        [
            'POST',
            /^\/v1\/machines\/([^/]+)\/requests$/,
            async ({ machines, tx, token, actor, params: [machine], body }) => {
                const input = parseJson(body, createMachineRequestSchema);
                const request = await machines.createRequest(tx, actor, machine!, input);
                return new AfterBackendCommit(async () => {
                    await hub.flush(machine!);
                    return await store.db.write(async tx =>
                        machines.getRequest(tx, await store.authenticate(tx, token), machine!, request.id)
                    );
                });
            },
        ],
        [
            'GET',
            /^\/v1\/machines\/([^/]+)\/requests\/([^/]+)$/,
            ({ machines, tx, actor, params: [machine, request] }) => machines.getRequest(tx, actor, machine!, request!),
            'write',
        ],
    ];
}

export async function handlePairRequest(
    services: BackendRouteServices,
    request: Request,
    machines: BackendMachines,
    suppliedOrigin: string | null
): Promise<Response> {
    if (suppliedOrigin !== null) throw new BackendError('forbidden');
    const raw = await readJson(request);
    if (typeof raw.code === 'string') services.limiter.consume(`pair:${digest(raw.code)}`, AUTH_RATE_ACCOUNT_LIMIT);
    const body = parseJson(raw, pairSchema);
    const paired = await services.store.db.write(tx => machines.pair(tx, body));
    services.hub.disconnect(paired.machine.id);
    return Response.json(paired);
}

export async function handleSpaceEnsure(
    services: BackendRouteServices,
    request: Request,
    server: Server<WorkerSocketData>,
    token: string,
    actor: BackendPrincipal,
    machines: BackendMachines,
    machineId: string,
    spaceId: string
): Promise<Response> {
    const { store, github, githubIssuer, hub, tunnel, withEnsureLock } = services;
    server.timeout(request, 160);
    if (actor.kind !== 'client') throw new BackendError('forbidden');
    const checkAccess = async (tx: BackendTransaction) => {
        const current = await store.authenticate(tx, token);
        if (current.kind !== 'client') throw new BackendError('forbidden');
        const access = await machines.authorizeWorkspace(tx, current, machineId, await store.credentialId(tx, token));
        if (!(await store.access.canUseSpace(tx, spaceId, access.userId))) throw new BackendError('not_found');
        const { space } = await store.spaceFor(tx, current, spaceId);
        if (
            access.access === 'member' &&
            (access.usableTeamIds === 'all' || !access.usableTeamIds.includes(space.teamId))
        )
            throw new BackendError('not_found');
        await store.spaceFor(tx, { backendId: store.backendId, kind: 'worker', machineId }, spaceId);
        return { actor: current, access, space };
    };
    await store.db.read(checkAccess);
    const rawBody = await readJson(request, { limit: MAX_BACKEND_WORKSPACE_JSON_BYTES });
    const { folderIds: requestedFolderIds, gitIdentities } = parseJson(rawBody, ensureSpaceSchema);
    const folderIdFilter = requestedFolderIds ? new Set(requestedFolderIds) : undefined;
    const ensured = await withEnsureLock(`${machineId}\0${spaceId}`, async () => {
        const { space, allFolders, personal } = await store.db.read(async tx => {
            const { access, space } = await checkAccess(tx);
            const allFolders = (await readSpaceFolders(tx, spaceId)).map(({ id, name, git }) => ({ id, name, git }));
            const personal = await tx.one('SELECT 1 FROM personal_spaces WHERE "spaceId"=$1 AND "userId"=$2', [
                spaceId,
                access.userId,
            ]);
            return { space, allFolders, personal: Boolean(personal) };
        });
        if (folderIdFilter) {
            const knownIds = new Set(allFolders.map(folder => folder.id));
            for (const requestedId of folderIdFilter) {
                if (!knownIds.has(requestedId)) throw new BackendError('not_found', 'Space folder not found');
            }
        }
        const folders = folderIdFilter ? allFolders.filter(folder => folderIdFilter.has(folder.id)) : allFolders;
        const folderIds = new Set(folders.map(folder => folder.id));
        const scopedIdentities = gitIdentities
            ? Object.fromEntries(Object.entries(gitIdentities).filter(([folderId]) => folderIds.has(folderId)))
            : undefined;
        const teamFolders = folders.filter(
            folder => folder.git && scopedIdentities?.[folder.id] === 'team' && isGitHubComRemote(folder.git.url)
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
                        repository: `${parsed.owner}/${parsed.name}`,
                        operation: 'clone',
                    });
                });
                const workerActor = { backendId: store.backendId, kind: 'worker' as const, machineId };
                await github.execute(workerActor, lease.authorization, githubIssuer, async (tokenValue, ctx) => {
                    const access = await store.db.read(async tx => {
                        const { access } = await checkAccess(tx);
                        const currentFolder = await tx.one<{ gitUrl: string | null }>(
                            'SELECT "gitUrl" FROM space_folders WHERE id=$1 AND "spaceId"=$2',
                            [folder.id, spaceId]
                        );
                        if (currentFolder?.gitUrl !== folder.git?.url) throw new BackendError('conflict');
                        return access;
                    });
                    if (hub.sockets.get(machineId) !== socket) throw new BackendError('forbidden');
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
                });
            }
        }
        return tunnel.ensureSpace(
            token,
            machineId,
            {
                spaceId,
                spaceName: space.name,
                folders,
                personal,
                ...(scopedIdentities &&
                    Object.keys(scopedIdentities).length > 0 && { gitIdentities: scopedIdentities }),
            },
            machines
        );
    });
    tunnel.sweep();
    return Response.json(ensured);
}

export async function handleDaemonTunnelRequest(
    services: BackendRouteServices,
    request: Request,
    server: Server<WorkerSocketData>,
    url: URL,
    token: string,
    actor: BackendPrincipal,
    machines: BackendMachines,
    machineId: string,
    rest: string,
    isWsUpgrade: boolean,
    offeredProtocols: string[]
): Promise<Response | undefined> {
    if (actor.kind !== 'client') throw new BackendError('forbidden');
    if (isWsUpgrade) {
        let mode: TunnelSocketMode | undefined;
        let subprotocol: string | undefined;
        if (rest === 'interactive') {
            if (!offeredProtocols.includes(INTERACTIVE_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'interactive';
            subprotocol = INTERACTIVE_SUBPROTOCOL;
        } else if (/^terminals\/[^/]+\/stream$/.test(rest)) {
            mode = 'terminal';
            if (offeredProtocols.includes(TERMINAL_SUBPROTOCOL)) subprotocol = TERMINAL_SUBPROTOCOL;
        } else if (/^projects\/[^/]+\/fs\/watch-socket$/.test(rest)) {
            if (!offeredProtocols.includes(FS_WATCH_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'fs-watch';
            subprotocol = FS_WATCH_SUBPROTOCOL;
        } else if (rest === BROWSER_TUNNEL_REST) {
            if (!offeredProtocols.includes(BROWSER_TUNNEL_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'browser-tunnel';
            subprotocol = BROWSER_TUNNEL_SUBPROTOCOL;
        } else if (rest === REMOTE_BROWSER_CONTROL_REST) {
            if (!offeredProtocols.includes(REMOTE_BROWSER_CONTROL_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'remote-browser-control';
            subprotocol = REMOTE_BROWSER_CONTROL_SUBPROTOCOL;
        } else if (rest === SSH_RELAY_REST) {
            if (!offeredProtocols.includes(SSH_RELAY_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'ssh-agent-relay';
            subprotocol = SSH_RELAY_SUBPROTOCOL;
        } else if (HOSTED_BROWSER_STREAM_REST.test(rest)) {
            if (!offeredProtocols.includes(HOSTED_BROWSER_STREAM_SUBPROTOCOL)) throw new BackendError('invalid');
            mode = 'hosted-browser-stream';
            subprotocol = HOSTED_BROWSER_STREAM_SUBPROTOCOL;
        } else {
            throw new BackendError('invalid');
        }
        const bridge = new TunnelSocketBridge(mode);
        const disconnected = () => bridge.close();
        request.signal.addEventListener('abort', disconnected, { once: true });
        try {
            const response = await services.tunnel.request(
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
                return undefined;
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
        return await services.tunnel.request(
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
