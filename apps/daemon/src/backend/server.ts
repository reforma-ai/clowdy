import { gitHubIntegration, INTEGRATIONS } from '@clowdy/integrations';
import {
    BACKEND_PROTOCOL_VERSION,
    MAX_ATTACHMENT_BYTES,
    MAX_BACKEND_TUNNEL_UPLOAD_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    tokenFromTerminalProtocols,
} from '@clowdy/protocol';

import { BackendAuth } from './auth';
import { BackendAuthHttp } from './authHttp';
import { BackendAutomationDevices } from './automationDevices';
import { OrganizationGit } from './automationDevices/organizationGit';
import { BackendAutomationStore } from './automations/automations';
import { DeviceRuns } from './automations/deviceRuns';
import { AutomationEventStarts } from './automations/eventStarts';
import { AutomationReplies } from './automations/replies';
import { type AutomationRunnerTimes, BackendAutomationRunner } from './automations/runner';
import { BackendAutomationRuns } from './automations/runs';
import { automationTaskWatcher } from './automations/taskStarts';
import { BackendAutomationWaiting } from './automations/waiting';
import { BackendClientTrust } from './clientTrust';
import { digest } from './crypto';
import { BackendError } from './errors';
import { BackendGitHub } from './github';
import { BackendAccountLimits } from './http/accountLimits';
import { createBackendDispatcher } from './http/dispatch';
import {
    bodyLimitForRoute,
    browserWsProtocolOk,
    createHostChecker,
    errorResponse,
    expectedBrowserWs,
    hasForwardedHeaders,
    INTEGRATION_EVENTS_ROUTE,
    isCredentialRateLimitedRoute,
    isLargeBodyRoute,
    isLocalPeer,
    isLoopbackAddress,
    LOOPBACK,
    originAllowed,
    peerAddress,
    rateNetwork,
    ratePeer,
} from './http/guards';
import { AUTH_RATE_ACCOUNT_LIMIT, AUTH_RATE_PEER_LIMIT, sharedRouteLimit } from './http/rateLimit';
import { AUTOMATION_TUNNEL_ROUTE, handleAutomationDevices } from './http/routes/automationDevices';
import { handleAutomationGit, handleAutomationPullRequests } from './http/routes/automationGitHub';
import { automationRoutes, handleAutomationRetry } from './http/routes/automations';
import { handleFolderGitHub } from './http/routes/folderGitHub';
import {
    handleWorkerGitHubDeleteOrigin,
    handleWorkerGitHubMerge,
    handleWorkerGitHubMergeReadiness,
} from './http/routes/githubExecution';
import { integrationRoutes } from './http/routes/integrations';
import { handleDaemonTunnelRequest, handlePairRequest, handleSpaceEnsure, machineRoutes } from './http/routes/machines';
import { organizationsAndSpacesRoutes } from './http/routes/organizationsAndSpaces';
import { taskRoutes } from './http/routes/tasks';
import { type BackendRouteServices, type RouteEntry } from './http/routes/types';
import { usersAndAuthRoutes } from './http/routes/usersAndAuth';
import { decodeSegment, MAX_IMPORT_JSON_BODY } from './http/validation';
import { WorkerHub, type WorkerSocketData } from './http/workerHub';
import { BackendIdempotency } from './idempotency';
import { BackendIntegrations } from './integrations/connections';
import { IntegrationEvents } from './integrations/events';
import { IntegrationSignIns } from './integrations/signIns';
import { BackendInvitations } from './invitations';
import { BackendMachines } from './machines';
import { BackendMcpService } from './mcp';
import { BackendMemory } from './memory';
import { BackendProfiles } from './profiles';
import { BackendPublicAccounts } from './publicAccounts';
import { BackendPush } from './push/service';
import { BackendSettingsService } from './settings';
import { BackendSocialAuth, SOCIAL_START_PEER_LIMIT } from './social';
import { BackendTaskRetention } from './taskRetention';
import { BackendTasks } from './tasks';
import { BackendDaemonTunnel } from './workspace/tunnel';

import type { GitHubApp } from '@clowdy/integrations';
import type { Server } from 'bun';
import type { TeamGitHubIssuer } from './github';
import type { BackendRequestLimits } from './http/accountLimits';
import type { BackendIntegrationOptions } from './integrations/connections';
import type { BackendMailer } from './mail';
import type { BackendPublicAuthConfig } from './publicAuthConfig';
import type { PushProviders } from './push/config';
import type { BackendSocialOptions } from './social';
import type { BackendStore } from './store';
import type { BackendWeb } from './web';

export { isLocalPeer, isLoopbackAddress };

export interface BackendServeOptions {
    port?: number;
    githubIssuer?: TeamGitHubIssuer;
    /** The App as a service that Organizations connect. Without it only the Git of automations works with it. */
    githubApp?: GitHubApp;
    /** Optional HTTP client for backend GitHub API calls; tests inject a stubbed GitHub API here. */
    githubFetch?: typeof fetch;
    /** `127.0.0.1` unless set. Any other address needs `tls`. */
    hostname?: string;
    /** PEM certificate chain and key: required to listen beyond loopback. */
    tls?: { cert: string; key: string };
    /** Host names (no port) that requests may be addressed to besides loopback names; the hostname is one of them. */
    allowedHosts?: string[];
    /** Trust `X-Forwarded-Proto` and `X-Forwarded-For` from loopback reverse proxies; requires a loopback `hostname`. */
    trustProxy?: boolean;
    /** How often one account may call the API; no limit without it. */
    requestLimits?: BackendRequestLimits;
    /** The web pages to serve (`web.ts`); none without it. */
    web?: BackendWeb;
    /** Public accounts (`publicAuthConfig.ts`); registration, email flows and social sign-in stay off without it. */
    publicAuth?: { config: BackendPublicAuthConfig; mailer?: BackendMailer; social?: BackendSocialOptions };
    /** The clock and the pace of automations, for tests. */
    automations?: { now?: () => number; times?: Partial<AutomationRunnerTimes> };
    /** The services Cloud can connect, and how it reaches them. Those of `@clowdy/integrations` unless a test brings its own. */
    integrations?: Omit<BackendIntegrationOptions, 'now'>;
    /** What takes pushes to phones, by platform (`push/config.ts`). A platform without one is off. */
    push?: PushProviders;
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
        requestLimits,
        githubIssuer,
        githubApp,
        githubFetch,
        web,
        publicAuth,
        push: pushProviders,
        automations,
        integrations,
    } = typeof options === 'number' ? { port: options } : options;
    if (!LOOPBACK.has(hostname) && !tls) throw new Error('A backend beyond loopback needs a TLS certificate and key');
    if (trustProxy && !LOOPBACK.has(hostname)) throw new Error('Trusted proxy mode requires a loopback listener');
    if ((hostname === '0.0.0.0' || hostname === '::') && !allowedHosts.length)
        throw new Error('A backend on every address needs the host names it is reached by');

    const auth = new BackendAuth(store);
    const publicAccounts = publicAuth && new BackendPublicAccounts(auth, publicAuth.config, publicAuth.mailer);
    const social = publicAuth?.config.social && new BackendSocialAuth(auth, publicAuth.config, publicAuth.social);
    const github = new BackendGitHub(store);
    const connected = new BackendIntegrations(store, {
        modules: integrations?.modules ?? [...INTEGRATIONS, ...(githubApp ? [gitHubIntegration(githubApp)] : [])],
        owners: {
            github: {
                ownerOf: (tx, key) => github.installationOwner(tx, Number(key)),
                take: (tx, key, teamId) => github.takeInstallation(tx, Number(key), teamId),
                release: (tx, key) => github.releaseInstallation(tx, Number(key)),
            },
        },
        ...(integrations?.fetch && { fetch: integrations.fetch }),
        ...(integrations?.callMs && { callMs: integrations.callMs }),
        ...(automations?.now && { now: automations.now }),
    });
    const browserAuth = new BackendAuthHttp(
        auth,
        undefined,
        publicAccounts,
        social,
        async machineIds => {
            for (const id of machineIds) hub.disconnect(id);
            await tunnel.sweep();
        },
        new IntegrationSignIns(connected, automations?.now)
    );
    const idempotency = new BackendIdempotency();
    const invitations = new BackendInvitations(store);
    const profiles = new BackendProfiles(store);
    const machines = new BackendMachines(store);
    const clientTrust = new BackendClientTrust(store);
    const tasks = new BackendTasks(store, machines, automationTaskWatcher(store, automations?.now));
    const retention = new BackendTaskRetention(store, tasks);
    const settings = new BackendSettingsService(store);
    const memory = new BackendMemory(store, machines);
    const mcp = new BackendMcpService(store, machines);
    const tunnel = new BackendDaemonTunnel(store, machines);
    const integrationEvents = new IntegrationEvents(store, connected, () => automationRunner.wake(), automations?.now);
    const accountLimits = new BackendAccountLimits(requestLimits);
    const push = new BackendPush(store, pushProviders);
    const hub = new WorkerHub(store, machines, tasks, accountLimits, push);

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

    const automationStore = new BackendAutomationStore(store, automations?.now, connected.describe);
    const deviceRuns = new DeviceRuns(tunnel);
    const automationRuns = new BackendAutomationRuns(
        store,
        automationStore,
        machineId => deviceRuns.isOnline(machineId),
        automations?.now
    );
    const automationWaiting = new BackendAutomationWaiting(
        automationRuns,
        machineId => deviceRuns.isOnline(machineId),
        automations?.now
    );
    const organizationGit = new OrganizationGit({ store, github, hub, ...(githubIssuer && { githubIssuer }) });
    const automationRunner = new BackendAutomationRunner(
        {
            store,
            tunnel,
            withEnsureLock,
            automations: automationStore,
            runs: automationRuns,
            waiting: automationWaiting,
            device: deviceRuns,
            events: integrationEvents,
            eventStarts: new AutomationEventStarts(store, connected, automations?.now),
            organizationGit,
            push,
        },
        automations?.times,
        automations?.now
    );

    const services: BackendRouteServices = {
        store,
        automationStore,
        automationRuns,
        automationWaiting,
        automationRunner,
        automationReplies: new AutomationReplies(tasks, connected, automations?.now),
        integrations: connected,
        automationDevices: new BackendAutomationDevices({ store, tunnel, withEnsureLock, organizationGit }),
        auth,
        limiter: browserAuth.limiter,
        accountLimits,
        publicAccounts,
        publicAuth,
        social,
        github,
        githubIssuer,
        githubFetch,
        idempotency,
        invitations,
        profiles,
        clientTrust,
        tasks,
        retention,
        settings,
        memory,
        mcp,
        tunnel,
        hub,
        push,
        withEnsureLock,
    };

    const routes: RouteEntry[] = [
        ...organizationsAndSpacesRoutes(services),
        ...usersAndAuthRoutes(services),
        ...machineRoutes(services),
        ...taskRoutes(services),
        ...automationRoutes(services),
        ...integrationRoutes(services),
    ];

    const {
        dispatch,
        withTaskFileEffects,
        sweepAttachmentDeletions,
        openInteractive,
        closeInteractive,
        stopInteractive,
        upgradeInteractive,
    } = createBackendDispatcher(services, routes);

    const listen = (
        bindHostname: string,
        bindPort: number,
        bindTls: BackendServeOptions['tls'],
        listenerHosts: string[],
        activeMachines: BackendMachines
    ): Server<WorkerSocketData> => {
        const hostAllowed = createHostChecker(bindHostname, listenerHosts);
        return Bun.serve<WorkerSocketData>({
            hostname: bindHostname,
            port: bindPort,
            ...(bindTls && { tls: bindTls }),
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
                    if (socket.data.interactive) openInteractive(socket);
                    else hub.open(socket);
                },
                close: socket => {
                    if (socket.data.tunnelSocket) return socket.data.tunnelSocket.bridge.close();
                    if (socket.data.workspaceToken) return tunnel.close(socket);
                    if (socket.data.interactive) closeInteractive(socket);
                    else hub.close(socket);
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
                    const url = new URL(request.url);
                    const ratePath = url.pathname;
                    if (
                        !isLargeBodyRoute(request.method, ratePath) &&
                        Number(request.headers.get('content-length') ?? 0) > bodyLimitForRoute(request.method, ratePath)
                    )
                        throw new BackendError('too_large');
                    const socketIp = server.requestIP(request)?.address;
                    const clientAddress = peerAddress(request, socketIp, trustProxy);
                    const peer = ratePeer(clientAddress);
                    const credentialRoute = isCredentialRateLimitedRoute(request.method, ratePath);
                    if (credentialRoute) browserAuth.limiter.consume(`peer:${peer}`, AUTH_RATE_PEER_LIMIT);
                    // A start needs no session and keeps a row for ten minutes: far fewer per peer than other routes.
                    if (request.method === 'POST' && ratePath === '/auth/social/start')
                        browserAuth.limiter.consume(`social-start:${peer}`, SOCIAL_START_PEER_LIMIT);
                    const shared = sharedRouteLimit(request.method, ratePath);
                    if (shared) {
                        browserAuth.limiter.consume(`${shared.bucket}:${peer}`, shared.peer);
                        const network = rateNetwork(peer);
                        if (network) browserAuth.limiter.consume(`${shared.bucket}:${network}`, shared.network);
                    }

                    const isWsUpgrade =
                        request.method === 'GET' && request.headers.get('upgrade')?.toLowerCase() === 'websocket';
                    // Static pages answer before the API's guards: exact build files and clean SPA routes only.
                    if (web && !isWsUpgrade && hostAllowed(request.headers.get('host'))) {
                        const page = web.respond(request.method, url.pathname);
                        if (page) return page;
                    }
                    const trustedProxy = trustProxy && isLoopbackAddress(socketIp);
                    if (web && url.pathname.startsWith('/auth/')) {
                        if (!hostAllowed(request.headers.get('host'))) throw new BackendError('forbidden');
                        const response = await browserAuth.respond(
                            request,
                            trustedProxy,
                            clientAddress === 'unknown' ? undefined : clientAddress
                        );
                        if (request.method !== 'GET') {
                            tunnel.sweep();
                            automationRunner.wake();
                            hub.syncPush();
                        }
                        return response;
                    }
                    if (!hostAllowed(request.headers.get('host'))) throw new BackendError('forbidden');
                    const suppliedOrigin = request.headers.get('origin');
                    if (
                        !originAllowed(request, url, {
                            browserEnabled: Boolean(web || publicAuth?.config.publicOrigin),
                            trustedProxy,
                            configuredOrigin: publicAuth?.config.publicOrigin,
                        })
                    )
                        throw new BackendError('forbidden');

                    const offeredProtocols = isWsUpgrade
                        ? (request.headers.get('sec-websocket-protocol') ?? '')
                              .split(',')
                              .map(part => part.trim())
                              .filter(Boolean)
                        : [];
                    // A service has no credential of Cloud and does not speak its protocol: its signature is the proof.
                    const sender = request.method === 'POST' ? INTEGRATION_EVENTS_ROUTE.exec(url.pathname) : null;
                    if (sender) return await integrationEvents.receive(request, decodeSegment(sender[1]!), peer);
                    const protocolHeader = request.headers.get('x-clowdy-backend-protocol');
                    const expectedWs = isWsUpgrade ? expectedBrowserWs(url.pathname) : undefined;
                    if (
                        protocolHeader !== String(BACKEND_PROTOCOL_VERSION) &&
                        !browserWsProtocolOk(request, url, {
                            isWsUpgrade,
                            suppliedOrigin,
                            offeredProtocols,
                            expectedWs,
                        })
                    )
                        return Response.json({ error: 'protocol_mismatch' }, { status: 426 });

                    // The only route without a bearer: the one-time code is the credential.
                    if (request.method === 'POST' && url.pathname === '/v1/pair') {
                        return await handlePairRequest(services, request, activeMachines, suppliedOrigin);
                    }
                    const headerToken = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
                    const wsProtocolToken =
                        isWsUpgrade && expectedWs !== undefined
                            ? tokenFromTerminalProtocols(request.headers.get('sec-websocket-protocol'))
                            : undefined;
                    const token = headerToken ?? wsProtocolToken;
                    if (!token) throw new BackendError('unauthorized');
                    const actor = await store.db.read(tx => store.authenticate(tx, token));
                    if (suppliedOrigin !== null && actor.kind !== 'client') throw new BackendError('forbidden');

                    const daemonTunnelMatch = /^\/v1\/machines\/([^/]+)\/daemon\/v1\/(.+)$/.exec(url.pathname);
                    if (!isWsUpgrade && !daemonTunnelMatch && !AUTOMATION_TUNNEL_ROUTE.test(url.pathname))
                        await accountLimits.request(store.db, actor, request.method, url.pathname);

                    if (url.pathname === '/v1/worker/github/delete-origin' && request.method === 'POST') {
                        return await handleWorkerGitHubDeleteOrigin(services, request, token, actor, activeMachines);
                    }
                    const workerGitHubMergeMatch = /^\/v1\/spaces\/([^/]+)\/github\/merge$/.exec(url.pathname);
                    if (workerGitHubMergeMatch && request.method === 'POST') {
                        return await handleWorkerGitHubMerge(
                            services,
                            request,
                            token,
                            actor,
                            activeMachines,
                            decodeSegment(workerGitHubMergeMatch[1]!)
                        );
                    }
                    const workerGitHubMergeReadinessMatch = /^\/v1\/spaces\/([^/]+)\/github\/merge-readiness$/.exec(
                        url.pathname
                    );
                    if (workerGitHubMergeReadinessMatch && request.method === 'POST') {
                        return await handleWorkerGitHubMergeReadiness(
                            services,
                            request,
                            token,
                            actor,
                            activeMachines,
                            decodeSegment(workerGitHubMergeReadinessMatch[1]!)
                        );
                    }
                    const automationGitHubMatch = /^\/v1\/spaces\/([^/]+)\/github\/(git|pull-requests)$/.exec(
                        url.pathname
                    );
                    if (automationGitHubMatch && request.method === 'POST') {
                        const handle =
                            automationGitHubMatch[2] === 'git' ? handleAutomationGit : handleAutomationPullRequests;
                        return await handle(services, request, server, token, decodeSegment(automationGitHubMatch[1]!));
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
                        return await handleSpaceEnsure(
                            services,
                            request,
                            server,
                            token,
                            actor,
                            activeMachines,
                            decodeSegment(spaceEnsureMatch[1]!),
                            decodeSegment(spaceEnsureMatch[2]!)
                        );
                    }
                    const automated = await handleAutomationDevices(
                        services,
                        request,
                        server,
                        url,
                        token,
                        actor,
                        activeMachines
                    );
                    if (automated) return automated;
                    const ofFolder = await handleFolderGitHub(services, request, url, token);
                    if (ofFolder) return ofFolder;
                    const retried = await handleAutomationRetry(services, request, server, url, token, activeMachines);
                    if (retried) return retried;
                    if (daemonTunnelMatch) {
                        return await handleDaemonTunnelRequest(
                            services,
                            request,
                            server,
                            url,
                            token,
                            actor,
                            activeMachines,
                            decodeSegment(daemonTunnelMatch[1]!),
                            daemonTunnelMatch[2]!,
                            isWsUpgrade,
                            offeredProtocols
                        );
                    }
                    if (url.pathname === '/v1/interactive') {
                        return upgradeInteractive(
                            request,
                            server,
                            token,
                            actor,
                            activeMachines,
                            peer,
                            isWsUpgrade,
                            offeredProtocols
                        );
                    }
                    if (actor.kind === 'admin') {
                        // Socket identity only: Host and forwarded headers cannot establish local authority, and proxied requests are never local admin.
                        if (!isLocalPeer(socketIp) || hasForwardedHeaders(request))
                            throw new BackendError('unauthorized');
                    }
                    if (credentialRoute)
                        browserAuth.limiter.consume(
                            `principal:${actor.kind === 'client' ? actor.userId : digest(token)}`,
                            AUTH_RATE_ACCOUNT_LIMIT
                        );
                    if (request.method === 'POST' && url.pathname === '/v1/session/revoke') {
                        if (suppliedOrigin !== null) throw new BackendError('forbidden');
                        const revokedMachines = await store.db.write(async tx => {
                            const current = await store.authenticate(tx, token);
                            if (current.kind !== 'client') throw new BackendError('forbidden');
                            return auth.revokeToken(tx, current.userId, token);
                        });
                        for (const id of revokedMachines) hub.disconnect(id);
                        await tunnel.sweep();
                        hub.syncPush();
                        return Response.json({ ok: true });
                    }
                    const setup = /^\/v1\/users\/([^/]+)\/setup$/.exec(url.pathname);
                    if (setup && request.method === 'POST')
                        return Response.json({
                            token: await store.db.write(async tx =>
                                auth.setupLink(tx, await store.authenticate(tx, token), decodeSegment(setup[1]!))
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
                    const answer = await dispatch(request, token, activeMachines);
                    // A grant, credential, account or enrollment change closes affected tunnel streams now, not at the next sweep.
                    if (request.method !== 'GET') {
                        tunnel.sweep();
                        automationRunner.wake();
                        hub.syncPush(
                            answer.ok &&
                                (request.method === 'PUT' || request.method === 'DELETE') &&
                                url.pathname === '/v1/session/push' &&
                                actor.kind === 'client'
                                ? actor.userId
                                : undefined
                        );
                    }
                    return answer;
                } catch (error) {
                    return errorResponse(error);
                }
            },
        });
    };

    const server = listen(hostname, port, tls, allowedHosts, machines);
    const stop = server.stop.bind(server);
    retention.start(withTaskFileEffects, sweepAttachmentDeletions);
    automationRunner.start();
    return Object.assign(server, {
        workers: hub,
        automationDevices: services.automationDevices,
        automationRunner,
        stop: async (closeActiveConnections?: boolean) => {
            const automationsEnded = automationRunner.stop();
            tunnel.stop();
            hub.stop();
            stopInteractive();
            await Promise.all([stop(closeActiveConnections), retention.stop(), automationsEnded]);
        },
    });
}
