import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { isLoopbackHost } from '../http/guard';
import { BackendError, type BackendStore } from './store';
import { BackendTasks } from './tasks';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendExecution } from './tasks';

const STATUS = { unauthorized: 401, forbidden: 403, invalid: 400, not_found: 404, conflict: 409 } as const;

type Body = Record<string, unknown>;
type Route = (context: {
    actor: BackendPrincipal;
    params: string[];
    body: Body;
    query: URLSearchParams;
    execution: BackendExecution;
}) => unknown;

/** An execution ID header: short printable text, since it is stored with claims, locations and authorship. */
function header(request: Request, name: string): string | undefined {
    const value = request.headers.get(name);
    if (!value) return undefined;
    if (value.length > 200 || !/^[\x21-\x7e]+$/.test(value))
        throw new BackendError('invalid', `${name} is not a valid ID`);
    return value;
}

/** Loopback only until an authenticated TLS deployment is provided explicitly. */
export function startBackend(store: BackendStore, port = 0) {
    const tasks = new BackendTasks(store);
    const routes: [method: string, pattern: RegExp, route: Route][] = [
        [
            'GET',
            /^\/v1\/identity$/,
            ({ actor }) => ({ backendId: store.backendId, protocol: BACKEND_PROTOCOL_VERSION, principal: actor }),
        ],
        ['GET', /^\/v1\/users$/, ({ actor, query }) => store.users(actor, query.get('teamId') ?? undefined)],
        ['POST', /^\/v1\/users$/, ({ actor, body }) => store.createUser(actor, body.name as string)],
        ['GET', /^\/v1\/teams$/, ({ actor }) => store.teams(actor)],
        ['POST', /^\/v1\/teams$/, ({ actor, body }) => store.createTeam(actor, body.name as string)],
        ['GET', /^\/v1\/memberships$/, ({ actor, query }) => store.memberships(actor, query.get('teamId') ?? '')],
        [
            'POST',
            /^\/v1\/memberships$/,
            ({ actor, body }) => {
                if (typeof body.teamId !== 'string' || typeof body.userId !== 'string')
                    throw new BackendError('invalid');
                store.setMembership(actor, body.teamId, body.userId, body.role as 'admin' | 'member' | null);
                return { ok: true };
            },
        ],
        [
            'POST',
            /^\/v1\/machines$/,
            ({ actor, body }) => store.createMachine(actor, body.name as string, body.ownerUserId as string),
        ],
        [
            'POST',
            /^\/v1\/machine-grants$/,
            ({ actor, body }) => {
                if (typeof body.machineId !== 'string' || typeof body.spaceId !== 'string')
                    throw new BackendError('invalid');
                store.setMachineGrant(actor, body.machineId, body.spaceId, body.granted as boolean);
                return { ok: true };
            },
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

    return Bun.serve({
        hostname: '127.0.0.1',
        port,
        maxRequestBodySize: 256 * 1024,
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
                for (const [method, pattern, route] of routes) {
                    const match = pattern.exec(url.pathname);
                    if (!match || method !== request.method) continue;
                    let body: Body = {};
                    if (method === 'POST' || method === 'PATCH') {
                        const text = await request.text();
                        if (text) {
                            try {
                                body = JSON.parse(text);
                            } catch {
                                throw new BackendError('invalid');
                            }
                        }
                        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BackendError('invalid');
                    }
                    let params: string[];
                    try {
                        params = match.slice(1).map(decodeURIComponent);
                    } catch {
                        throw new BackendError('invalid', 'The path is not valid');
                    }
                    const execution: BackendExecution = {
                        chatId: header(request, 'x-clowdy-chat'),
                        runId: header(request, 'x-clowdy-run'),
                    };
                    return Response.json(route({ actor, params, body, query: url.searchParams, execution }));
                }
                return Response.json({ error: 'not_found' }, { status: 404 });
            } catch (error) {
                if (error instanceof BackendError)
                    return Response.json(
                        { error: error.code, ...(error.detail && { message: error.detail }) },
                        { status: STATUS[error.code] }
                    );
                console.error('Backend request failed', error instanceof Error ? error.name : 'unknown');
                return Response.json({ error: 'internal' }, { status: 500 });
            }
        },
    });
}
