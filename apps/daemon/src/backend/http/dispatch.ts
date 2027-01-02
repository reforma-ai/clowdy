import { BACKEND_PROTOCOL_VERSION, INTERACTIVE_SUBPROTOCOL, MAX_ATTACHMENT_BYTES } from '@clowdy/protocol';
import { z } from 'zod';

import { InteractiveSession } from '../../http/interactive-session';
import { BackendError } from '../errors';
import { parseIdempotencyHeader } from '../idempotency';
import { MAX_SPACE_ICON_BYTES } from '../store/spaceIcons';
import { BackendTaskFileEffects, NeedsSpaceInitError } from '../tasks';
import { textWrite } from '../textQuota';
import { errorResponse, isSpaceImportRoute, jsonResponse } from './guards';
import { AUTH_RATE_ACCOUNT_LIMIT, AUTH_RATE_PEER_LIMIT } from './rateLimit';
import { executeSpaceGitHub } from './routes/githubExecution';
import { AfterBackendCommit, type BackendRouteServices, type RouteEntry } from './routes/types';
import {
    decodeSegment,
    executionHeaders,
    MAX_IMPORT_JSON_BODY,
    MAX_JSON_BODY,
    parseJson,
    readBytes,
    readJson,
} from './validation';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { Server, ServerWebSocket } from 'bun';
import type { BackendTransaction } from '../database';
import type { BackendMachines } from '../machines';
import type { WorkerSocketData } from './workerHub';

// Callers may pass an untrusted `email` (tested by backend-remote-setup); recovery always mails the confirmed account email.
const clientTrustRecoverySchema = z.strictObject({
    requestId: z.string(),
    email: z.string().optional(),
});

const CLIENT_TRUST_RECOVERY_ROUTE = '/v1/client-trust/recovery';

const MAX_INTERACTIVE_SOCKETS = 1024;
/** One account's part of the sockets, so it cannot keep everyone else out. */
const MAX_USER_INTERACTIVE_SOCKETS = 32;

const TASK_ROUTE = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)$/;
const GITHUB_EXECUTE_ROUTE = /^\/v1\/spaces\/([^/]+)\/github\/execute$/;

const UPLOAD_ATTACHMENT_ROUTE = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments$/;
const ORGANIZATION_ICON_ROUTE = /^\/v1\/organizations\/([^/]+)\/icon$/;
const SPACE_ICON_ROUTE = /^\/v1\/spaces\/([^/]+)\/icon$/;
const READ_ATTACHMENT_ROUTE = /^\/v1\/spaces\/([^/]+)\/tasks\/([^/]+)\/attachments\/([^/]+)$/;

export function createBackendDispatcher(services: BackendRouteServices, routes: readonly RouteEntry[]) {
    const { store, tasks, publicAuth, clientTrust, limiter } = services;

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

    const dispatch = async (
        request: Request,
        token: string,
        activeMachines: BackendMachines,
        recoveryOrigin = new URL(request.url).origin
    ): Promise<Response> => {
        const url = new URL(request.url);
        const idempotencyKey = parseIdempotencyHeader(request);
        if (request.method === 'POST' && url.pathname === CLIENT_TRUST_RECOVERY_ROUTE) {
            if (!publicAuth?.mailer) throw new BackendError('forbidden');
            const rawBody = await readJson(request);
            const { expiresAt, ...message } = await store.db.write(async tx => {
                const current = await store.authenticate(tx, token);
                if (current.kind !== 'client') throw new BackendError('forbidden');
                limiter.consume(`trust-recovery:${current.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                const { requestId } = parseJson(rawBody, clientTrustRecoverySchema);
                return clientTrust.recovery(
                    tx,
                    current.userId,
                    await store.credentialId(tx, token),
                    requestId,
                    publicAuth.config.publicOrigin ?? recoveryOrigin
                );
            });
            await publicAuth.mailer.send(message);
            return Response.json({ ok: true, expiresAt });
        }

        const githubMatch = GITHUB_EXECUTE_ROUTE.exec(url.pathname);
        if (request.method === 'POST' && githubMatch) {
            const body = await readJson(request);
            return Response.json(await executeSpaceGitHub(services, token, decodeSegment(githubMatch[1]!), body));
        }
        const taskMatch = TASK_ROUTE.exec(url.pathname);
        if (request.method === 'DELETE' && taskMatch) {
            const spaceId = decodeSegment(taskMatch[1]!);
            const taskRef = decodeSegment(taskMatch[2]!);
            const remove = async (tx: BackendTransaction, files: BackendTaskFileEffects) => {
                const actor = await store.authenticate(tx, token);
                if (!idempotencyKey) return tasks.remove(tx, files, actor, spaceId, taskRef);
                const { machine } = await store.spaceFor(tx, actor, spaceId);
                if (machine || actor.kind !== 'client')
                    throw new BackendError('forbidden', 'Only a member can do this');
                await store.assertSpaceExists(tx, spaceId);
                return services.idempotency.run(tx, {
                    scope: `space:${spaceId}`,
                    actor,
                    key: idempotencyKey,
                    route: `DELETE /v1/spaces/${spaceId}/tasks/${taskRef}`,
                    payload: null,
                    work: () => tasks.remove(tx, files, actor, spaceId, taskRef),
                });
            };
            return Response.json(
                await withTaskFileEffects((tx, files) =>
                    store.textQuota.around(tx, { spaceId, kind: 'delete' }, () => remove(tx, files))
                )
            );
        }
        const uploadAttachmentMatch = UPLOAD_ATTACHMENT_ROUTE.exec(url.pathname);
        if (uploadAttachmentMatch && request.method === 'POST') {
            const spaceId = decodeSegment(uploadAttachmentMatch[1]!);
            const taskRef = decodeSegment(uploadAttachmentMatch[2]!);
            const execution = executionHeaders(request);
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
        const spaceIconMatch = SPACE_ICON_ROUTE.exec(url.pathname);
        if (spaceIconMatch && request.method === 'PUT') {
            const spaceId = decodeSegment(spaceIconMatch[1]!);
            const bytes = await readBytes(request, MAX_SPACE_ICON_BYTES);
            return Response.json(
                await store.db.write(tx =>
                    store.textQuota.around(
                        tx,
                        { spaceId, kind: 'add' },
                        async () =>
                            store.setSpaceIcon(tx, await store.authenticate(tx, token), spaceId, {
                                bytes,
                                mediaType: request.headers.get('content-type'),
                            }),
                        // Kept as Base64.
                        () => Math.ceil((bytes.byteLength * 4) / 3)
                    )
                )
            );
        }
        if (spaceIconMatch && request.method === 'GET') {
            const spaceId = decodeSegment(spaceIconMatch[1]!);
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
        const organizationIconMatch = ORGANIZATION_ICON_ROUTE.exec(url.pathname);
        if (organizationIconMatch && request.method === 'PUT') {
            const teamId = decodeSegment(organizationIconMatch[1]!);
            const bytes = await readBytes(request, MAX_SPACE_ICON_BYTES);
            return Response.json(
                await store.db.write(async tx =>
                    store.setOrganizationIcon(tx, await store.authenticate(tx, token), teamId, {
                        bytes,
                        mediaType: request.headers.get('content-type'),
                    })
                )
            );
        }

        if (organizationIconMatch && request.method === 'GET') {
            const teamId = decodeSegment(organizationIconMatch[1]!);
            const icon = await store.db.read(async tx =>
                store.organizationIcon(tx, await store.authenticate(tx, token), teamId)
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
        const readAttachmentMatch = READ_ATTACHMENT_ROUTE.exec(url.pathname);
        if (readAttachmentMatch && request.method === 'GET') {
            const spaceId = decodeSegment(readAttachmentMatch[1]!);
            const taskRef = decodeSegment(readAttachmentMatch[2]!);
            const attachmentId = decodeSegment(readAttachmentMatch[3]!);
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
                method === 'POST' || method === 'PATCH' || method === 'PUT' ? await readJson(request, { limit }) : {};
            const params = match.slice(1).map(segment => decodeSegment(segment, 'The path is not valid'));
            const execution = executionHeaders(request);
            const transaction = method === 'GET' && scope !== 'write' ? 'read' : 'write';
            const written =
                store.textQuota.limitBytes === null ? undefined : textWrite(request.method, url.pathname, body);
            const runRoute = () =>
                store.db[transaction](async tx => {
                    const answer = async () =>
                        route({
                            tx,
                            token,
                            actor: await store.authenticate(tx, token),
                            credentialId: await store.credentialId(tx, token),
                            machines: activeMachines,
                            params,
                            body,
                            query: url.searchParams,
                            execution,
                            idempotencyKey,
                        });
                    if (!written) return answer();
                    return store.textQuota.around(tx, written, answer, result => {
                        if (services.idempotency.repeated(tx)) return undefined;
                        // What is measured needs no estimate, and may be large.
                        if (written.measure) return 0;
                        // The answer to a request with a key is stored too, and may be far larger than the request.
                        const stored = idempotencyKey || body.idempotencyKey ? [body, result] : body;
                        return Buffer.byteLength(JSON.stringify(stored));
                    });
                });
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
    const interactiveByUser = new Map<string, number>();
    const interactiveSockets = new Set<ServerWebSocket<WorkerSocketData>>();
    const pendingInteractive = new Map<InteractiveSession, (socket: ServerWebSocket<WorkerSocketData>) => void>();

    const openInteractive = (socket: ServerWebSocket<WorkerSocketData>) => {
        const session = socket.data.interactive;
        if (!session) return;
        pendingInteractive.get(session)?.(socket);
        pendingInteractive.delete(session);
        interactiveSockets.add(socket);
        interactiveCount++;
        const userId = socket.data.interactiveUserId!;
        interactiveByUser.set(userId, (interactiveByUser.get(userId) ?? 0) + 1);
        session.open();
    };

    const closeInteractive = (socket: ServerWebSocket<WorkerSocketData>) => {
        const session = socket.data.interactive;
        if (!session) return;
        interactiveSockets.delete(socket);
        interactiveCount--;
        const userId = socket.data.interactiveUserId!;
        const left = (interactiveByUser.get(userId) ?? 1) - 1;
        if (left > 0) interactiveByUser.set(userId, left);
        else interactiveByUser.delete(userId);
        session.closedBySocket();
    };

    const stopInteractive = () => {
        for (const socket of interactiveSockets) socket.data.interactive?.close(1001, 'Backend stopping');
    };

    const upgradeInteractive = (
        request: Request,
        server: Server<WorkerSocketData>,
        token: string,
        actor: BackendPrincipal,
        activeMachines: BackendMachines,
        peer: string,
        isWsUpgrade: boolean,
        offeredProtocols: string[]
    ): Response | undefined => {
        if (actor.kind !== 'client') throw new BackendError('forbidden');
        if (!isWsUpgrade || !offeredProtocols.includes(INTERACTIVE_SUBPROTOCOL)) throw new BackendError('invalid');
        if (
            interactiveCount >= MAX_INTERACTIVE_SOCKETS ||
            (interactiveByUser.get(actor.userId) ?? 0) >= MAX_USER_INTERACTIVE_SOCKETS
        )
            return Response.json({ error: 'busy' }, { status: 503 });
        const data: WorkerSocketData = { machineId: '', ready: false, interactiveUserId: actor.userId };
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
                diagnostics: { describeRoute: () => 'backend-route' },
                admit: (method, path) => {
                    if (
                        !routes.some(([m, pattern]) => m === method && pattern.test(path)) &&
                        !(method === 'DELETE' && TASK_ROUTE.test(path)) &&
                        !(method === 'POST' && GITHUB_EXECUTE_ROUTE.test(path)) &&
                        !(method === 'POST' && path === CLIENT_TRUST_RECOVERY_ROUTE)
                    )
                        return;
                    if (path.includes('/local-chats')) return;
                    return method === 'GET' ? ['control', 'interactive', 'background'] : ['control', 'interactive'];
                },
                authorize: async () => {
                    try {
                        return await store.db.read(async tx => (await store.authenticate(tx, token)).kind === 'client');
                    } catch {
                        return false;
                    }
                },
                dispatch: async req => {
                    try {
                        const path = new URL(req.url).pathname;
                        services.accountLimits.user(actor.userId, req.method, path);
                        if (
                            req.method === 'POST' &&
                            (path === '/v1/pairings' ||
                                path === '/v1/controller-pairings/redeem' ||
                                /^\/v1\/users(?:\/[^/]+\/credentials)?$/.test(path))
                        ) {
                            services.limiter.consume(`peer:${peer}`, AUTH_RATE_PEER_LIMIT);
                            services.limiter.consume(`principal:${actor.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                        }
                        // Socket requests have a synthetic URL; mail links use the guarded upgrade origin instead.
                        const answer = await dispatch(req, token, activeMachines, new URL(request.url).origin);
                        if (req.method !== 'GET') {
                            void services.tunnel.sweep();
                            services.automationRunner.wake();
                            services.hub.syncPush(
                                answer.ok &&
                                    (req.method === 'PUT' || req.method === 'DELETE') &&
                                    path === '/v1/session/push'
                                    ? actor.userId
                                    : undefined
                            );
                        }
                        return answer;
                    } catch (error) {
                        return errorResponse(error);
                    }
                },
            },
            undefined,
            'backend-socket'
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
            return undefined;
        pendingInteractive.delete(original);
        throw new BackendError('invalid');
    };

    return {
        dispatch,
        withTaskFileEffects,
        sweepAttachmentDeletions,
        openInteractive,
        closeInteractive,
        stopInteractive,
        upgradeInteractive,
    };
}
