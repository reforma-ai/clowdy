import {
    BACKEND_PROTOCOL_VERSION,
    MAX_ATTACHMENT_BYTES,
    MAX_BACKEND_TUNNEL_UPLOAD_BYTES,
    MAX_BACKEND_WORKSPACE_WRITE_BYTES,
    tokenFromTerminalProtocols,
} from '@clowdy/protocol';
import { z } from 'zod';

import { BackendAuth } from './auth';
import { BackendAuthHttp } from './authHttp';
import { BackendClientTrust } from './clientTrust';
import { digest } from './crypto';
import { BackendError } from './errors';
import { BackendGitHub } from './github';
import { createBackendDispatcher } from './http/dispatch';
import {
    bodyLimitForRoute,
    browserWsProtocolOk,
    createHostChecker,
    errorResponse,
    expectedBrowserWs,
    hasForwardedHeaders,
    isCredentialRateLimitedRoute,
    isLargeBodyRoute,
    isLocalPeer,
    isLoopbackAddress,
    LOOPBACK,
    originAllowed,
    peerAddress,
} from './http/guards';
import { AUTH_RATE_ACCOUNT_LIMIT, AUTH_RATE_PEER_LIMIT } from './http/rateLimit';
import { handleWorkerGitHubDeleteOrigin } from './http/routes/githubExecution';
import { handleDaemonTunnelRequest, handlePairRequest, handleSpaceEnsure, machineRoutes } from './http/routes/machines';
import { organizationsAndSpacesRoutes } from './http/routes/organizationsAndSpaces';
import { taskRoutes } from './http/routes/tasks';
import { type BackendRouteServices, type RouteEntry } from './http/routes/types';
import { usersAndAuthRoutes } from './http/routes/usersAndAuth';
import { decodeSegment, MAX_IMPORT_JSON_BODY, parseJson, readJson } from './http/validation';
import { WorkerHub, type WorkerSocketData } from './http/workerHub';
import { BackendInvitations } from './invitations';
import { BackendMachines } from './machines';
import { BackendMemory } from './memory';
import { BackendProfiles } from './profiles';
import { BackendPublicAccounts } from './publicAccounts';
import { BackendSettingsService } from './settings';
import { BackendSocialAuth, SOCIAL_START_PEER_LIMIT } from './social';
import { BackendTaskRetention } from './taskRetention';
import { BackendTasks } from './tasks';
import { BackendDaemonTunnel } from './workspace/tunnel';

import type { Server } from 'bun';
import type { TeamGitHubIssuer } from './github';
import type { BackendMailer } from './mail';
import type { BackendPublicAuthConfig } from './publicAuthConfig';
import type { BackendSocialOptions } from './social';
import type { BackendStore } from './store';
import type { BackendWeb } from './web';

export { isLocalPeer, isLoopbackAddress };

// Callers may pass an untrusted `email` (tested by backend-remote-setup); recovery always mails the confirmed account email.
const clientTrustRecoverySchema = z.strictObject({
    requestId: z.string(),
    email: z.string().optional(),
});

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

    const services: BackendRouteServices = {
        store,
        auth,
        limiter: browserAuth.limiter,
        publicAccounts,
        publicAuth,
        github,
        githubIssuer,
        invitations,
        profiles,
        clientTrust,
        tasks,
        retention,
        settings,
        memory,
        tunnel,
        hub,
        withEnsureLock,
    };

    const routes: RouteEntry[] = [
        ...organizationsAndSpacesRoutes(services),
        ...usersAndAuthRoutes(services),
        ...machineRoutes(services),
        ...taskRoutes(services),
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
                    const peer = peerAddress(request, socketIp, trustProxy);
                    const credentialRoute = isCredentialRateLimitedRoute(request.method, ratePath);
                    if (credentialRoute) browserAuth.limiter.consume(`peer:${peer}`, AUTH_RATE_PEER_LIMIT);
                    // A start needs no session and keeps a row for ten minutes: far fewer per peer than other routes.
                    if (request.method === 'POST' && ratePath === '/auth/social/start')
                        browserAuth.limiter.consume(`social-start:${peer}`, SOCIAL_START_PEER_LIMIT);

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
                        const response = await browserAuth.respond(request, trustedProxy);
                        if (request.method !== 'GET') tunnel.sweep();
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

                    if (url.pathname === '/v1/worker/github/delete-origin' && request.method === 'POST') {
                        return await handleWorkerGitHubDeleteOrigin(services, request, token, actor, activeMachines);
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
                    const daemonTunnelMatch = /^\/v1\/machines\/([^/]+)\/daemon\/v1\/(.+)$/.exec(url.pathname);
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
                    if (request.method === 'POST' && url.pathname === '/v1/client-trust/recovery') {
                        if (!publicAuth?.mailer) throw new BackendError('forbidden');
                        const rawBody = await readJson(request);
                        const { expiresAt, ...message } = await store.db.write(async tx => {
                            const current = await store.authenticate(tx, token);
                            if (current.kind !== 'client') throw new BackendError('forbidden');
                            browserAuth.limiter.consume(`trust-recovery:${current.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                            const { requestId } = parseJson(rawBody, clientTrustRecoverySchema);
                            return clientTrust.recovery(
                                tx,
                                current.userId,
                                await store.credentialId(tx, token),
                                requestId,
                                publicAuth.config.publicOrigin ?? url.origin
                            );
                        });
                        await publicAuth.mailer.send(message);
                        return Response.json({ ok: true, expiresAt });
                    }
                    if (request.method === 'POST' && url.pathname === '/v1/session/revoke') {
                        if (suppliedOrigin !== null) throw new BackendError('forbidden');
                        await store.db.write(async tx => {
                            const current = await store.authenticate(tx, token);
                            if (current.kind !== 'client') throw new BackendError('forbidden');
                            await auth.revokeToken(tx, current.userId, token);
                        });
                        tunnel.sweep();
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
                    if (request.method !== 'GET') tunnel.sweep();
                    return answer;
                } catch (error) {
                    return errorResponse(error);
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
                stopInteractive();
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
