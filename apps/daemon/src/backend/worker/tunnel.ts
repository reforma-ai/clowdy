import {
    AUTOMATION_READINESS_OPERATION,
    automationReadinessRequestSchema,
    type BackendWorkspaceJsonBodyValidation,
    type BackendWorkspaceOperation,
    type BackendWorkspaceRoute,
    classifyBackendWorkspaceRoute,
    getBackendWorkspaceOperation,
    INTERACTIVE_HIGH_WATER_BYTES,
    isAutomationCloudOperation,
    isBackendWorkspaceSpaceFolderOperation,
    MAX_INTERACTIVE_BUFFERED_BYTES,
    REMOTE_BROWSER_CONTROL_OPERATION,
    SSH_RELAY_OPERATION,
    validateBackendWorkspaceJsonBody,
} from '@clowdy/protocol';
import { HOSTED_BROWSER_STREAM_REST } from '@clowdy/protocol/hostedBrowserStream';

import {
    type ActorContext,
    actorChatOwner,
    type CloudExecutionGrant,
    LOCAL_OWNER_ACTOR,
    memberActor,
    registerAuthenticatedWorkerAuthority,
} from '../../actor';
import { saveMemberProfile } from '../../db/memberProfiles';
import { CommandError } from '../../errors';
import { followFsWatch, openProjectFsWatch } from '../../http/fs-watch-socket';
import { InteractiveSession } from '../../http/interactive-session';
import { daemonInteractiveHost } from '../../http/interactive-socket';
import { failure } from '../../http/responses';
import { handleTerminalClientMessage, SocketClient } from '../../http/terminals';
import { openSshRelay, type SshDesktopBinder } from '../../ssh/channel';
import { tunnelFrame, tunnelFrames } from '../workspace/socket';
import { guardAutomationRequest } from './automationAccess';
import { type BrowserTunnelPolicyOptions, openBrowserTunnel } from './browserTunnel';
import { openHostedBrowserStream } from './hostedBrowserStream';
import { openRemoteBrowserControl, type RemoteBrowserControlBinder } from './remoteBrowserControl';

import type { Services } from '../../commands';
import type { AutomationReadinessCheck } from './automationReadiness';
import type { AutomationRunsHandler } from './automationRuns';
import type { WorkerExecutionGrantChannel } from './executionGrants';
import type { WorkerMembership, WorkerStore } from './store';
import type { TunnelActor } from './workspace';

export type InProcessDispatch = (request: Request, actor: ActorContext) => Promise<Response>;

const STREAM_HIGH_WATER = 1024 * 1024;
const INTERACTIVE_STREAM_HIGH_WATER = INTERACTIVE_HIGH_WATER_BYTES;
const WATCH_HIGH_WATER = 1024 * 1024;

function actorContextOf(
    workerStore: WorkerStore,
    membership: WorkerMembership,
    actor: TunnelActor,
    requestId?: string,
    executionGrants?: WorkerExecutionGrantChannel,
    requestSignal?: AbortSignal
): ActorContext {
    const current = workerStore.membership(membership.backendId);
    if (
        !current ||
        current.machineId !== membership.machineId ||
        current.token !== membership.token ||
        current.url !== membership.url ||
        current.ca !== membership.ca
    ) {
        throw new Error('Worker membership changed');
    }
    const automation: ActorContext['automation'] = actor.automations && {
        caller: actor.automations,
        spaceId: actor.spaceIds[0] ?? '',
        ...(actor.person && { person: actor.person }),
    };
    if (actor.owner) {
        const enrollmentId = workerStore.membershipGeneration(membership.backendId);
        if (!actor.userId || !enrollmentId) throw new Error('Worker owner identity is unavailable');
        const backendId = membership.backendId;
        const machineId = membership.machineId;
        const userId = actor.userId;
        const clientId = actor.clientId;
        const spaces = new Set(actor.spaceIds);
        const projects = new Map<string, string>();
        const context: ActorContext = {
            ...LOCAL_OWNER_ACTOR,
            backendId,
            userId,
            ...(automation && { automation }),
            workerScope: { backendId, machineId, enrollmentId, spaceIds: new Set(spaces) },
        };
        const assertCurrent = (projectId: string) => {
            if (workerStore.isClosed || workerStore.membershipGeneration(backendId) !== enrollmentId)
                throw new Error('Worker enrollment changed');
            const link = workerStore.linkOf(projectId);
            if (
                !link ||
                link.membership.backendId !== backendId ||
                link.membership.machineId !== machineId ||
                !spaces.has(link.spaceId)
            )
                throw new Error('Worker project scope changed');
            const capturedSpace = projects.get(projectId);
            if (capturedSpace !== undefined && capturedSpace !== link.spaceId)
                throw new Error('Worker project scope changed');
            projects.set(projectId, link.spaceId);
        };
        const acquireExecutionGrant =
            requestId && clientId && executionGrants?.negotiated
                ? async (
                      projectId: string,
                      options?: { ttlMs?: number; signal?: AbortSignal }
                  ): Promise<CloudExecutionGrant> => {
                      assertCurrent(projectId);
                      const link = workerStore.linkOf(projectId);
                      if (
                          !link ||
                          link.membership.backendId !== backendId ||
                          link.membership.machineId !== machineId ||
                          !spaces.has(link.spaceId)
                      ) {
                          throw new Error('Worker project scope changed');
                      }
                      const spaceId = link.spaceId;
                      const acquireSignal =
                          requestSignal && options?.signal
                              ? AbortSignal.any([requestSignal, options.signal])
                              : (options?.signal ?? requestSignal);
                      const lease = await executionGrants.acquire(requestId, spaceId, {
                          ...(options?.ttlMs !== undefined && { ttlMs: options.ttlMs }),
                          ...(acquireSignal && { signal: acquireSignal }),
                      });
                      if (acquireSignal?.aborted || lease.clientId !== clientId) {
                          lease.release();
                          throw new Error(
                              acquireSignal?.aborted
                                  ? 'Execution grant acquisition aborted'
                                  : 'Execution grant client identity mismatch'
                          );
                      }
                      const grantAbort = new AbortController();
                      const assertLocal = () => {
                          if (grantAbort.signal.aborted) throw new Error('Execution grant is no longer active');
                          lease.assertCurrent();
                          if (workerStore.isClosed || workerStore.membershipGeneration(backendId) !== enrollmentId) {
                              throw new Error('Worker enrollment changed');
                          }
                          const currentLink = workerStore.linkOf(projectId);
                          if (
                              !currentLink ||
                              currentLink.membership.backendId !== backendId ||
                              currentLink.membership.machineId !== machineId ||
                              currentLink.spaceId !== spaceId
                          ) {
                              throw new Error('Worker project scope changed');
                          }
                      };
                      let cleaned = false;
                      let offMembership = () => {};
                      let offLink = () => {};
                      let offLease = () => {};
                      const teardown = (releaseRemote: boolean) => {
                          if (cleaned) return;
                          cleaned = true;
                          offMembership();
                          offLink();
                          offLease();
                          if (!grantAbort.signal.aborted) grantAbort.abort();
                          if (releaseRemote) lease.release();
                      };
                      const onLocalChange = () => {
                          try {
                              assertLocal();
                          } catch {
                              teardown(true);
                          }
                      };
                      offMembership = workerStore.subscribeMemberships(id => {
                          if (id === backendId) onLocalChange();
                      });
                      offLink = workerStore.subscribeLinks(id => {
                          if (id === projectId) onLocalChange();
                      });
                      offLease = lease.subscribe(() => teardown(false));
                      // Re-validate after awaiting the remote acquire in case enrollment or Space link changed mid-flight.
                      onLocalChange();
                      if (grantAbort.signal.aborted) {
                          throw new Error('Execution grant invalidated during acquisition');
                      }

                      return Object.freeze({
                          grantId: lease.grantId,
                          backendId,
                          machineId,
                          userId,
                          clientId: lease.clientId,
                          enrollmentId,
                          projectId,
                          spaceId,
                          get expiresAt() {
                              return lease.expiresAt;
                          },
                          signal: grantAbort.signal,
                          assertCurrent: () => {
                              try {
                                  assertLocal();
                              } catch (error) {
                                  teardown(true);
                                  throw error;
                              }
                          },
                          verify: async (signal?: AbortSignal) => {
                              signal?.throwIfAborted();
                              try {
                                  assertLocal();
                              } catch (error) {
                                  teardown(true);
                                  throw error;
                              }
                              await lease.verify(signal);
                              try {
                                  assertLocal();
                              } catch (error) {
                                  teardown(true);
                                  throw error;
                              }
                          },
                          subscribe: (onLoss: () => void) => {
                              if (grantAbort.signal.aborted) {
                                  onLoss();
                                  return () => undefined;
                              }
                              grantAbort.signal.addEventListener('abort', onLoss, { once: true });
                              return () => grantAbort.signal.removeEventListener('abort', onLoss);
                          },
                          release: () => teardown(true),
                      });
                  }
                : undefined;

        registerAuthenticatedWorkerAuthority(
            context,
            Object.freeze({
                backendId,
                machineId,
                userId,
                enrollmentId,
                ...(clientId && { clientId }),
                assertCurrent,
                subscribe(projectId: string, onLoss: () => void) {
                    const changed = () => {
                        try {
                            assertCurrent(projectId);
                        } catch {
                            onLoss();
                        }
                    };
                    const offMembership = workerStore.subscribeMemberships(id => {
                        if (id === backendId) changed();
                    });
                    const offLink = workerStore.subscribeLinks(id => {
                        if (id === projectId) changed();
                    });
                    changed();
                    return () => {
                        offMembership();
                        offLink();
                    };
                },
                ...(acquireExecutionGrant && { acquireExecutionGrant }),
            })
        );
        return context;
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
    const member = memberActor(membership.backendId, actor.userId, visibleProjectIds);
    return automation ? { ...member, spaceId: automation.spaceId, chatsOnly: true, automation } : member;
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
    signal: AbortSignal,
    allowedOperations?: ReadonlySet<string>
): Response {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let session: InteractiveSession | undefined;
    const stopInput = new AbortController();

    const bufferedAmount = () =>
        closed || controller.desiredSize === null
            ? 0
            : Math.max(0, INTERACTIVE_STREAM_HIGH_WATER - controller.desiredSize);

    const closeAll = () => {
        if (closed) return;
        closed = true;
        stopInput.abort();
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
                if (
                    !route ||
                    isBackendWorkspaceSpaceFolderOperation(route.operation) ||
                    (allowedOperations && !allowedOperations.has(route.operation))
                ) {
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
            for await (const data of tunnelFrames(input, undefined, stopInput.signal)) {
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
    if (!session) {
        void input.cancel().catch(() => {});
        return failure('not_found', `Terminal ${terminalId} does not exist`);
    }

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    const stopInput = new AbortController();

    const bufferedAmount = () =>
        closed || controller.desiredSize === null ? 0 : Math.max(0, STREAM_HIGH_WATER - controller.desiredSize);

    const closeAll = () => {
        if (closed) return;
        closed = true;
        stopInput.abort();
        session.detach(client);
        try {
            controller.close();
        } catch {
            // Already closed.
        }
    };

    const client = new SocketClient(
        {
            send: data => {
                if (closed) return;
                controller.enqueue(tunnelFrame(data));
            },
            getBufferedAmount: bufferedAmount,
            close: () => closeAll(),
        },
        listener => session.attach(listener)
    );

    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            pull: () => {
                client.drained();
            },
            cancel: closeAll,
        },
        { highWaterMark: STREAM_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
    );

    const onAbort = () => closeAll();
    signal.addEventListener('abort', onAbort, { once: true });
    void session.attach(client);

    void (async () => {
        try {
            for await (const data of tunnelFrames(input, undefined, stopInput.signal)) {
                if (closed || signal.aborted) break;
                if (!handleTerminalClientMessage(session, data)) break;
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
    let reader: ReadableStreamDefaultReader<Uint8Array>;
    try {
        reader = await openProjectFsWatch(url, services, actor, heartbeatMs);
    } catch (error) {
        if (error instanceof CommandError) return failure(error.code, error.message, error.details);
        return failure('internal', 'The daemon failed to open the file watch');
    }
    if (signal.aborted) {
        await reader.cancel().catch(() => undefined);
        return new Response(null, { status: 499 });
    }

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let closed = false;
    let wakePull: (() => void) | undefined;

    const wake = () => {
        const resolve = wakePull;
        wakePull = undefined;
        resolve?.();
    };

    const closeAll = () => {
        if (closed) return;
        closed = true;
        wake();
        try {
            controller.close();
        } catch {
            // Ignore.
        }
    };

    const output = new ReadableStream<Uint8Array>(
        {
            start: c => {
                controller = c;
            },
            pull: () => {
                wake();
            },
            cancel: async () => {
                closed = true;
                wake();
                await reader.cancel().catch(() => undefined);
            },
        },
        { highWaterMark: WATCH_HIGH_WATER, size: chunk => chunk?.length ?? 0 }
    );

    const onAbort = () => {
        closeAll();
        void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    void followFsWatch(reader, {
        send: async text => {
            while (!closed && (controller.desiredSize ?? 0) <= 0) {
                await new Promise<void>(resolve => {
                    wakePull = resolve;
                });
            }
            if (closed) return false;
            controller.enqueue(tunnelFrame(text));
            return true;
        },
        close: () => {
            signal.removeEventListener('abort', onAbort);
            closeAll();
        },
    });

    return new Response(output);
}

/** In-process worker tunnel handler invoking daemon routes, interactive sockets, terminals, file watches, and browser tunnels directly. */
export function createWorkerTunnelHandler(
    services: Services,
    workerStore: WorkerStore,
    httpDispatch: InProcessDispatch,
    heartbeatMs?: number,
    browserTunnelOptions?: BrowserTunnelPolicyOptions,
    remoteBrowserControl?: RemoteBrowserControlBinder,
    sshAgentRelay?: SshDesktopBinder,
    automationReadiness?: AutomationReadinessCheck,
    automationRuns?: AutomationRunsHandler
) {
    return async (
        route: BackendWorkspaceRoute,
        init: {
            headers: Record<string, string>;
            body?: ReadableStream<Uint8Array> | string;
            signal: AbortSignal;
            membership?: WorkerMembership;
            actor?: TunnelActor;
            requestId?: string;
            executionGrants?: WorkerExecutionGrantChannel;
            operations?: readonly string[];
        }
    ): Promise<Response> => {
        if (!init.membership || !init.actor) {
            return failure('unauthorized', 'Tunnel actor identity is required', undefined, undefined, 403);
        }

        const actorContext = actorContextOf(
            workerStore,
            init.membership,
            init.actor,
            init.requestId,
            init.executionGrants,
            init.signal
        );
        const spec = getBackendWorkspaceOperation(route.operation);
        const member = actorChatOwner(actorContext);

        if (member && init.actor.profile !== undefined)
            saveMemberProfile(services.store.db, member, init.actor.profile);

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
        if (init.actor.automations) {
            try {
                route = {
                    ...route,
                    target: guardAutomationRequest(
                        services.store,
                        init.actor.automations,
                        actorContext,
                        route,
                        init.body
                    ),
                };
            } catch (error) {
                if (error instanceof CommandError) return failure(error.code, error.message, error.details);
                throw error;
            }
            if (route.operation === AUTOMATION_READINESS_OPERATION) {
                const request = automationReadinessRequestSchema.safeParse(JSON.parse(String(body)));
                if (!request.success || !automationReadiness) return failure('invalid', 'The check is not supported');
                return Response.json(await automationReadiness(request.data, init.membership, actorContext));
            }
            if (isAutomationCloudOperation(route.operation)) {
                const answer = await automationRuns?.(
                    route.operation,
                    JSON.parse(String(body)),
                    init.membership,
                    actorContext,
                    init.signal
                );
                return answer ? Response.json(answer) : failure('invalid', 'The request is not supported');
            }
        } else if (isAutomationCloudOperation(route.operation)) {
            return failure('unauthorized', 'Only Cloud can ask a device for this', undefined, undefined, 403);
        }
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
            const allowedOps = init.operations ? new Set(init.operations) : undefined;
            return openInteractiveTunnel(services, httpDispatch, actorContext, body, init.signal, allowedOps);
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

        if (route.operation === 'browser-tunnel') {
            if (!(body instanceof ReadableStream)) {
                return failure('invalid', 'Browser tunnel stream input required');
            }
            return openBrowserTunnel(workerStore, body, init.signal, browserTunnelOptions);
        }

        if (route.operation === REMOTE_BROWSER_CONTROL_OPERATION) {
            if (!(body instanceof ReadableStream)) {
                return failure('invalid', 'Remote browser controller stream input required');
            }
            if (init.operations && !init.operations.includes(REMOTE_BROWSER_CONTROL_OPERATION)) {
                return failure(
                    'unavailable',
                    'Remote browser controller is not enabled on this device',
                    undefined,
                    undefined,
                    501
                );
            }
            return openRemoteBrowserControl(workerStore, actorContext, body, init.signal, remoteBrowserControl);
        }

        if (route.operation === SSH_RELAY_OPERATION) {
            if (!(body instanceof ReadableStream)) {
                return failure('invalid', 'SSH key relay stream input required');
            }
            return openSshRelay(actorContext, body, init.signal, sshAgentRelay);
        }

        if (route.operation === 'hosted-browser-stream') {
            const url = new URL(route.target, 'http://127.0.0.1');
            const projectId = HOSTED_BROWSER_STREAM_REST.exec(url.pathname.slice(4))?.[1];
            const sessionId = url.searchParams.get('sessionId');
            if (!(body instanceof ReadableStream) || !projectId || !sessionId) {
                return failure('invalid', 'Browser stream requires a project, session and input');
            }
            try {
                return await openHostedBrowserStream(services, actorContext, projectId, sessionId, body, init.signal);
            } catch (error) {
                if (error instanceof CommandError) return failure(error.code, error.message, error.details);
                throw error;
            }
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
