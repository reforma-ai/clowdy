import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { isLoopbackHost } from '../http/guard';
import { BackendError, BackendStore } from './store';

/** Loopback only until an authenticated TLS deployment is provided explicitly. */
export function startBackend(store: BackendStore, port = 0) {
    return Bun.serve({
        hostname: '127.0.0.1',
        port,
        maxRequestBodySize: 64 * 1024,
        async fetch(request) {
            try {
                if (!isLoopbackHost(request.headers.get('host')) || request.headers.has('origin'))
                    throw new BackendError('forbidden');
                if (request.headers.get('x-clowdy-backend-protocol') !== String(BACKEND_PROTOCOL_VERSION))
                    return Response.json({ error: 'protocol_mismatch' }, { status: 426 });
                const token = /^Bearer (.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
                if (!token) throw new BackendError('unauthorized');
                const actor = store.authenticate(token);
                const url = new URL(request.url);
                const path = url.pathname;
                if (request.method === 'GET' && path === '/v1/identity')
                    return Response.json({
                        backendId: store.backendId,
                        protocol: BACKEND_PROTOCOL_VERSION,
                        principal: actor,
                    });
                if (request.method === 'GET' && path === '/v1/users')
                    return Response.json(store.users(actor, url.searchParams.get('teamId') ?? undefined));
                if (request.method === 'GET' && path === '/v1/teams') return Response.json(store.teams(actor));
                if (request.method === 'GET' && path === '/v1/memberships')
                    return Response.json(store.memberships(actor, url.searchParams.get('teamId') ?? ''));
                if (request.method === 'GET' && path.startsWith('/v1/spaces/'))
                    return Response.json(store.space(actor, path.slice('/v1/spaces/'.length)));
                if (request.method === 'POST') {
                    const body = await request.json().catch(() => {
                        throw new BackendError('invalid');
                    });
                    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BackendError('invalid');
                    if (path === '/v1/users') return Response.json(store.createUser(actor, body.name));
                    if (path === '/v1/teams') return Response.json(store.createTeam(actor, body.name));
                    if (path === '/v1/memberships') {
                        if (typeof body.teamId !== 'string' || typeof body.userId !== 'string')
                            throw new BackendError('invalid');
                        store.setMembership(actor, body.teamId, body.userId, body.role);
                        return Response.json({ ok: true });
                    }
                    if (path === '/v1/spaces') {
                        if (typeof body.teamId !== 'string') throw new BackendError('invalid');
                        return Response.json(store.createSpace(actor, body.teamId, body.name));
                    }
                }
                return Response.json({ error: 'not_found' }, { status: 404 });
            } catch (error) {
                if (error instanceof BackendError)
                    return Response.json(
                        { error: error.code },
                        { status: { unauthorized: 401, forbidden: 403, invalid: 400, not_found: 404 }[error.code] }
                    );
                console.error('Backend request failed', error instanceof Error ? error.name : 'unknown');
                return Response.json({ error: 'internal' }, { status: 500 });
            }
        },
    });
}
