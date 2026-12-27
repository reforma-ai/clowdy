import {
    type BackendWorkspaceJsonBodyValidation,
    type BackendWorkspaceOperation,
    type BackendWorkspaceRoute,
    classifyBackendWorkspaceRoute,
    getBackendWorkspaceOperation,
    INTERACTIVE_HIGH_WATER_BYTES,
    isBackendWorkspaceSpaceFolderOperation,
    isTerminalSize,
    MAX_INTERACTIVE_BUFFERED_BYTES,
    type TerminalClientMessage,
    validateBackendWorkspaceJsonBody,
} from '@clowdy/protocol';

import { type ActorContext, assertProjectAccess, LOCAL_OWNER_ACTOR, memberActor } from '../../actor';
import { resolvePlace } from '../../domain/places';
import { requireProject } from '../../domain/projects';
import { CommandError } from '../../errors';
import { InteractiveSession } from '../../http/interactive-session';
import { daemonInteractiveHost } from '../../http/interactive-socket';
import { failure } from '../../http/responses';
import { tunnelFrame, tunnelFrames } from '../workspace/socket';

import type { Services } from '../../commands';
import type { ScreenMessage, TerminalListener } from '../../terminals/session';
import type { WorkerMembership, WorkerStore } from './store';
import type { TunnelActor } from './workspace';

export type InProcessDispatch = (request: Request, actor: ActorContext) => Promise<Response>;

const STREAM_HIGH_WATER = 1024 * 1024;
const INTERACTIVE_STREAM_HIGH_WATER = INTERACTIVE_HIGH_WATER_BYTES;
const WATCH_HIGH_WATER = 1024 * 1024;

function actorContextOf(workerStore: WorkerStore, membership: WorkerMembership, actor: TunnelActor): ActorContext {
    const current = workerStore.membership(membership.backendId);
    if (!current || current.machineId !== membership.machineId) {
        throw new Error('Worker membership changed');
    }
    if (actor.owner) {
        return {
            ...LOCAL_OWNER_ACTOR,
            workerScope: {
                backendId: membership.backendId,
                machineId: membership.machineId,
                spaceIds: new Set(actor.spaceIds),
            },
        };
    }

    const allowedSpaces = new Set(actor.spaceIds);
    const ids = () =>
        workerStore
            .links()
            .filter(link => link.backendId === membership.backendId && allowedSpaces.has(link.spaceId))
            .map(link => link.projectId);
    const visibleProjectIds: ReadonlySet<string> = {
        has: projectId => {
            const link = workerStore.linkOf(projectId);
            return !!link && link.membership.backendId === membership.backendId && allowedSpaces.has(link.spaceId);
        },
        get size() {
            return ids().length;
        },
        [Symbol.iterator]: () => ids()[Symbol.iterator](),
        forEach(cb, thisArg) {
            for (const id of ids()) cb.call(thisArg, id, id, this);
        },
        entries: () =>
            ids()
                .map(id => [id, id] as [string, string])
                [Symbol.iterator](),
        keys: () => ids()[Symbol.iterator](),
        values: () => ids()[Symbol.iterator](),
    };
    return memberActor(membership.backendId, actor.userId, visibleProjectIds);
}

function bodyValidationFailure(
    operation: BackendWorkspaceOperation,
    checked: Extract<BackendWorkspaceJsonBodyValidation, { ok: false }>
): Response {
    const code = checked.reason === 'owner_only' ? 'unauthorized' : 'invalid';
    const status = checked.reason === 'owner_only' ? 403 : 400;
    const message =
        checked.message ??
        (checked.reason === 'owner_only'
            ? 'Only the machine owner can run this command'
            : 'This daemon request body is not supported');
    const requestId = operation === 'workspace-command' ? (checked.requestId ?? '') : undefined;
    return failure(code, message, undefined, requestId, status);
}

function openInteractiveTunnel(
    services: Services,
    dispatch: InProcessDispatch,
    actor: ActorContext,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal
): Response {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let session: InteractiveSession | undefined;

    const bufferedAmount = () =>
        closed || controller.desiredSize === null
            ? 0
            : Math.max(0, INTERACTIVE_STREAM_HIGH_WATER - controller.desiredSize);

    const closeAll = () => {
        if (closed) return;
        closed = true;
        try {
            controller.close();
        } catch {
            // Stream may already be closed.
        }
    };

    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            pull: () => {
                if (!closed && bufferedAmount() <= INTERACTIVE_HIGH_WATER_BYTES) {
                    session?.drain();
                }
            },
            cancel: () => {
                session?.closedBySocket();
                closeAll();
            },
        },
        { highWaterMark: INTERACTIVE_STREAM_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
    );

    session = new InteractiveSession(
        {
            send: text => {
                if (closed || controller.desiredSize === null) return 0;
                const frame = tunnelFrame(text);
                if (bufferedAmount() + frame.length > MAX_INTERACTIVE_BUFFERED_BYTES) return 0;
                controller.enqueue(frame);
                return bufferedAmount() > INTERACTIVE_HIGH_WATER_BYTES ? -1 : frame.length;
            },
            bufferedAmount,
            close: () => {
                closeAll();
            },
        },
        daemonInteractiveHost(
            services.store,
            async request => {
                const url = new URL(request.url);
                const route = classifyBackendWorkspaceRoute(request.method, `${url.pathname}${url.search}`, 'http');
                // Folder setup uses a fresh authorization for each request, including its current Space grants.
                if (!route || isBackendWorkspaceSpaceFolderOperation(route.operation)) {
                    return failure('unauthorized', 'This daemon request is not supported', undefined, undefined, 403);
                }
                const spec = getBackendWorkspaceOperation(route.operation);
                if (spec.ownerOnly && !actor.owner) {
                    return failure(
                        'unauthorized',
                        'Only the machine owner can access this endpoint',
                        undefined,
                        undefined,
                        403
                    );
                }
                if (spec.body === 'bytes') {
                    return failure('unauthorized', 'This daemon request is not supported', undefined, undefined, 403);
                }
                if (spec.body === 'json') {
                    const checked = validateBackendWorkspaceJsonBody(
                        route.operation,
                        await request.text(),
                        actor.owner
                    );
                    if (!checked.ok) {
                        return bodyValidationFailure(route.operation, checked);
                    }
                    if (route.operation === 'workspace-command') {
                        const parsed = JSON.parse(checked.canonical) as {
                            type?: unknown;
                            requestId?: string;
                            backend?: unknown;
                        };
                        // Linked Space creation requires a fresh per-request Space authorization on HTTP.
                        if (parsed.type === 'project.add' && parsed.backend !== undefined) {
                            return failure(
                                'unauthorized',
                                'This Space link requires a direct HTTP request',
                                undefined,
                                parsed.requestId ?? '',
                                403
                            );
                        }
                    }
                    const nextHeaders = new Headers(request.headers);
                    nextHeaders.set('content-type', 'application/json');
                    return dispatch(
                        new Request(request.url, {
                            method: request.method,
                            headers: nextHeaders,
                            body: checked.canonical,
                            signal: request.signal,
                        }),
                        actor
                    );
                }
                return dispatch(
                    request.body !== null
                        ? new Request(request.url, { method: request.method, signal: request.signal })
                        : request,
                    actor
                );
            },
            actor
        ),
        undefined,
        'backend-tunnel'
    );

    const onAbort = () => {
        session?.closedBySocket();
        closeAll();
    };
    signal.addEventListener('abort', onAbort, { once: true });
    session.open();

    void (async () => {
        try {
            for await (const data of tunnelFrames(input)) {
                if (closed || signal.aborted) break;
                session.message(data);
            }
        } catch {
            // Stream closed or invalid client frame.
        } finally {
            signal.removeEventListener('abort', onAbort);
            session.closedBySocket();
            closeAll();
        }
    })();

    return new Response(output);
}

function openTerminalTunnel(
    services: Services,
    actor: ActorContext,
    target: string,
    input: ReadableStream<Uint8Array>,
    signal: AbortSignal
): Response {
    const match = /^\/v1\/terminals\/([^/]+)\/stream$/.exec(target);
    let terminalId = match?.[1] ?? '';
    try {
        terminalId = decodeURIComponent(terminalId);
    } catch {
        // Leave literal id to fail not_found cleanly.
    }

    const session = services.terminals.find(terminalId, actor);
    if (!session) return failure('not_found', `Terminal ${terminalId} does not exist`);

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let behind = false;

    const closeAll = () => {
        if (closed) return;
        closed = true;
        session.detach(listener);
        try {
            controller.close();
        } catch {
            // Already closed.
        }
    };

    const listener: TerminalListener = {
        screen: (message: ScreenMessage) => {
            if (closed) return;
            behind = false;
            const frame = tunnelFrame(JSON.stringify(message));
            if ((controller.desiredSize ?? 0) >= frame.length) controller.enqueue(frame);
        },
        output: (data: Uint8Array) => {
            if (closed || behind) return;
            const frame = tunnelFrame(data);
            if ((controller.desiredSize ?? 0) < frame.length) {
                behind = true;
                return;
            }
            controller.enqueue(frame);
        },
        busy: (busy: boolean) => {
            if (closed) return;
            const frame = tunnelFrame(JSON.stringify({ type: 'busy', busy }));
            if ((controller.desiredSize ?? 0) >= frame.length) controller.enqueue(frame);
        },
        exit: (exitCode: number) => {
            if (closed) return;
            const frame = tunnelFrame(JSON.stringify({ type: 'exit', exitCode }));
            if ((controller.desiredSize ?? 0) >= frame.length) controller.enqueue(frame);
        },
        gone: () => closeAll(),
    };

    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            pull: () => {
                if (behind && !closed && (controller.desiredSize ?? 0) > STREAM_HIGH_WATER / 2) {
                    behind = false;
                    void session.attach(listener);
                }
            },
            cancel: closeAll,
        },
        { highWaterMark: STREAM_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
    );

    const onAbort = () => closeAll();
    signal.addEventListener('abort', onAbort, { once: true });
    void session.attach(listener);

    void (async () => {
        try {
            for await (const data of tunnelFrames(input)) {
                if (closed || signal.aborted) break;
                if (typeof data !== 'string') {
                    session.write(data);
                    continue;
                }
                const parsed = JSON.parse(data) as TerminalClientMessage;
                if (parsed?.type === 'resize' && isTerminalSize(parsed.cols, parsed.rows)) {
                    session.resize(parsed.cols, parsed.rows);
                } else {
                    break;
                }
            }
        } catch {
            // Stream closed or invalid input frame.
        } finally {
            signal.removeEventListener('abort', onAbort);
            closeAll();
        }
    })();

    return new Response(output);
}

async function openFsWatchSocketTunnel(
    services: Services,
    actor: ActorContext,
    target: string,
    signal: AbortSignal,
    heartbeatMs?: number
): Promise<Response> {
    const url = new URL(`http://127.0.0.1${target}`);
    const match = /^\/v1\/projects\/([^/]+)\/fs\/watch-socket$/.exec(url.pathname);
    if (!match) return failure('not_found', `No route ${url.pathname}`);
    let projectId = match[1]!;
    try {
        projectId = decodeURIComponent(projectId);
    } catch {
        return failure('invalid', 'The path contains a malformed escape sequence');
    }

    try {
        assertProjectAccess(actor, projectId);
        const project = requireProject(services.store, projectId);
        const place = resolvePlace(
            services.store,
            project,
            url.searchParams.get('folderId') ?? '',
            url.searchParams.get('workspaceId') ?? undefined,
            actor
        );
        const rawStream = await services.fs.watch(project, place, heartbeatMs);
        const reader = rawStream.getReader();
        const decoder = new TextDecoder();

        let closed = false;
        const output = new ReadableStream<Uint8Array>(
            {
                async pull(controller) {
                    try {
                        const chunk = await reader.read();
                        if (chunk.done || closed) {
                            await reader.cancel().catch(() => undefined);
                            controller.close();
                            return;
                        }
                        const frame = tunnelFrame(decoder.decode(chunk.value, { stream: true }));
                        controller.enqueue(frame);
                    } catch {
                        await reader.cancel().catch(() => undefined);
                        try {
                            controller.close();
                        } catch {
                            // Ignore.
                        }
                    }
                },
                cancel: async () => {
                    closed = true;
                    await reader.cancel().catch(() => undefined);
                },
            },
            { highWaterMark: WATCH_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
        );

        signal.addEventListener(
            'abort',
            () => {
                closed = true;
                void reader.cancel().catch(() => undefined);
            },
            { once: true }
        );

        return new Response(output);
    } catch (error) {
        if (error instanceof CommandError) return failure(error.code, error.message, error.details);
        return failure('internal', 'The daemon failed to open the file watch');
    }
}

/** In-process worker tunnel handler invoking daemon routes, interactive sockets, terminals, and file watches directly. */
export function createWorkerTunnelHandler(
    services: Services,
    workerStore: WorkerStore,
    httpDispatch: InProcessDispatch,
    heartbeatMs?: number
) {
    return async (
        route: BackendWorkspaceRoute,
        init: {
            headers: Record<string, string>;
            body?: ReadableStream<Uint8Array> | string;
            signal: AbortSignal;
            membership?: WorkerMembership;
            actor?: TunnelActor;
        }
    ): Promise<Response> => {
        if (!init.membership || !init.actor) {
            return failure('unauthorized', 'Tunnel actor identity is required', undefined, undefined, 403);
        }

        const actorContext = actorContextOf(workerStore, init.membership, init.actor);
        const spec = getBackendWorkspaceOperation(route.operation);

        if (spec.ownerOnly && !actorContext.owner) {
            return failure(
                'unauthorized',
                'Only the machine owner can access this endpoint',
                undefined,
                undefined,
                403
            );
        }

        let body = init.body;
        if (spec.body === 'json' && typeof body === 'string') {
            const checked = validateBackendWorkspaceJsonBody(route.operation, body, actorContext.owner);
            if (!checked.ok) {
                return bodyValidationFailure(route.operation, checked);
            }
            body = checked.canonical;
        }

        if (route.operation === 'interactive') {
            if (!(body instanceof ReadableStream)) {
                return failure('invalid', 'Interactive stream input required');
            }
            return openInteractiveTunnel(services, httpDispatch, actorContext, body, init.signal);
        }

        if (route.operation === 'terminal-stream') {
            if (!(body instanceof ReadableStream)) {
                return failure('invalid', 'Terminal stream input required');
            }
            return openTerminalTunnel(services, actorContext, route.target, body, init.signal);
        }

        if (route.operation === 'fs-watch-socket') {
            return openFsWatchSocketTunnel(services, actorContext, route.target, init.signal, heartbeatMs);
        }

        const request = new Request(`http://127.0.0.1${route.target}`, {
            method: route.method,
            headers: init.headers,
            ...(body !== undefined && {
                body,
                ...(typeof body !== 'string' && { duplex: 'half' }),
            }),
            signal: init.signal,
        } as RequestInit);

        return httpDispatch(request, actorContext);
    };
}
