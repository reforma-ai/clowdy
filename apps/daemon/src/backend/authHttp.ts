import { randomBytes } from 'node:crypto';

import { BackendAuth } from './auth';
import { BackendInvitations } from './invitations';
import { BackendSettingsService } from './settings';
import { BackendError, digest } from './store';
import { BackendTasks } from './tasks';

export const AUTH_RATE_WINDOW_MS = 60_000;
export const AUTH_RATE_PEER_LIMIT = 300;
export const AUTH_RATE_ACCOUNT_LIMIT = 60;
export const AUTH_RATE_MAX_BUCKETS = 10_000;

/** Shared across listeners, bounded even when identifiers are continually replaced. */
export class BackendAuthRateLimiter {
    private readonly buckets = new Map<string, { count: number; until: number }>();
    consume(key: string, limit: number, now = Date.now()): void {
        let bucket = this.buckets.get(key);
        if (!bucket || bucket.until <= now) {
            if (this.buckets.size >= AUTH_RATE_MAX_BUCKETS) {
                // Evict expired entries first, then the oldest reservation.
                for (const [id, value] of this.buckets) if (value.until <= now) this.buckets.delete(id);
                if (this.buckets.size >= AUTH_RATE_MAX_BUCKETS) this.buckets.delete(this.buckets.keys().next().value!);
            }
            bucket = { count: 0, until: now + AUTH_RATE_WINDOW_MS };
            this.buckets.set(key, bucket);
        }
        if (++bucket.count > limit) throw new BackendError('rate_limited');
    }
}

/** Dedicated browser boundary; never forwards cookies or Origins into the native API. */
export class BackendAuthHttp {
    constructor(
        readonly auth: BackendAuth,
        readonly limiter = new BackendAuthRateLimiter()
    ) {}
    async respond(request: Request): Promise<Response> {
        const url = new URL(request.url);
        const origin = url.origin;
        const native = /^\/auth\/desktop\/(start|poll|cancel)$/.test(url.pathname);
        if (request.headers.get('host') !== url.host) throw new BackendError('forbidden');
        if (native) {
            if (request.headers.has('origin') || request.headers.get('x-clowdy-backend-protocol') !== '1')
                throw new BackendError('forbidden');
        } else {
            const supplied = request.headers.get('origin');
            if (
                supplied
                    ? supplied !== origin
                    : request.method !== 'GET' || request.headers.get('sec-fetch-site') !== 'same-origin'
            )
                throw new BackendError('forbidden');
            if (request.headers.get('sec-fetch-site') === 'cross-site') throw new BackendError('forbidden');
        }
        const name = `clowdy_${digest(this.auth.store.backendId + origin).slice(0, 24)}`;
        // A sibling can toss a second cookie of the same name: try each, the proof decides.
        const cookies = (request.headers.get('cookie') ?? '')
            .split(';')
            .map(s => s.trim())
            .filter(s => s.startsWith(`${name}=`))
            .slice(0, 4)
            .map(s => s.slice(name.length + 1));
        const proof = request.headers.get('x-clowdy-proof') ?? '';
        const headers = new Headers({
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
        });
        const setCookie = (value: string, age: number) =>
            headers.set(
                'set-cookie',
                `${name}=${value}; Path=/auth/; HttpOnly; SameSite=Strict; Max-Age=${age}${url.protocol === 'https:' ? '; Secure' : ''}`
            );
        const reply = (body: unknown) => Response.json(body, { headers });
        let body: Record<string, unknown> = {};
        if (request.method === 'POST') {
            if (request.headers.get('content-type') !== 'application/json') throw new BackendError('invalid');
            const reader = request.body?.getReader();
            const chunks: Uint8Array[] = [];
            let bytes = 0;
            if (reader)
                for (;;) {
                    const next = await reader.read();
                    if (next.done) break;
                    bytes += next.value.byteLength;
                    if (bytes > (url.pathname === '/auth/ai-members' ? 100_000 : 4096)) {
                        await reader.cancel();
                        throw new BackendError('invalid');
                    }
                    chunks.push(next.value);
                }
            try {
                body = JSON.parse(Buffer.concat(chunks).toString());
            } catch {
                throw new BackendError('invalid');
            }
            if (!body || Array.isArray(body) || typeof body !== 'object') throw new BackendError('invalid');
        } else if (request.method !== 'GET') throw new BackendError('not_found');
        const string = (key: string) => {
            const value = body[key];
            if (typeof value !== 'string' || value.length > 1024) throw new BackendError('invalid');
            return value;
        };
        const path = url.pathname;
        if (request.method === 'POST') {
            // Hash identifiers so rate-limit memory retains neither login names nor one-time secrets.
            const identifier =
                path === '/auth/login'
                    ? body.login
                    : path.startsWith('/auth/desktop/')
                      ? body.id
                      : path === '/auth/setup' || path.startsWith('/auth/invitations/')
                        ? body.token
                        : undefined;
            if (typeof identifier === 'string')
                this.limiter.consume(`account:${digest(identifier.trim().toLowerCase())}`, AUTH_RATE_ACCOUNT_LIMIT);
        }
        const invitations = new BackendInvitations(this.auth.store);
        if (request.method === 'POST') {
            if (path === '/auth/desktop/start') return reply(this.auth.start(string('state')));
            if (path === '/auth/desktop/poll' || path === '/auth/desktop/cancel')
                return reply(
                    this.auth.poll(string('id'), string('pollSecret'), string('state'), path.endsWith('/cancel'))
                );
            if (path === '/auth/invitations/inspect') return reply(invitations.inspect(string('token')));
            if (path === '/auth/invitations/register')
                return reply(
                    await invitations.register(string('token'), string('name'), string('login'), string('password'))
                );
            if (path === '/auth/setup') {
                await this.auth.setup(string('token'), string('login'), string('password'));
                return reply({ ok: true });
            }
            if (path === '/auth/login') {
                const session = await this.auth.login(string('login'), string('password'), origin);
                setCookie(session.token, 604800);
                return reply({
                    backendId: this.auth.store.backendId,
                    userId: session.userId,
                    csrf: session.csrf,
                    proof: session.proof,
                    expiresAt: session.expiresAt,
                });
            }
        }
        const session = this.sessionOf(cookies, proof, origin);
        const actor = { kind: 'client' as const, backendId: this.auth.store.backendId, userId: session.userId };
        if (request.method === 'POST') this.limiter.consume(`user:${session.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
        if (request.method === 'GET') {
            if (path === '/auth/ai-members')
                return reply(new BackendTasks(this.auth.store).aiMembers(actor, url.searchParams.get('spaceId') ?? ''));
            if (path === '/auth/directory') {
                const account = this.auth.store.db.query('SELECT id, name FROM users WHERE id=?').get(session.userId);
                return reply({
                    account,
                    organizations: this.auth.store.teams(actor),
                    spaces: this.auth.store.spaces(actor, true),
                });
            }
            if (path === '/auth/preferences')
                return reply(new BackendSettingsService(this.auth.store).get(actor, 'user'));
            if (path === '/auth/space-settings')
                return reply(
                    new BackendSettingsService(this.auth.store).resolved(actor, url.searchParams.get('spaceId') ?? '')
                );
            if (path === '/auth/policy')
                return reply(
                    new BackendSettingsService(this.auth.store).get(actor, 'team', url.searchParams.get('teamId') ?? '')
                );
            if (path === '/auth/invitations')
                return reply(invitations.list(actor, url.searchParams.get('teamId') ?? ''));
            if (path === '/auth/members') {
                const teamId = url.searchParams.get('teamId') ?? '';
                const memberships = this.auth.store.memberships(actor, teamId);
                return reply({ memberships, users: this.auth.store.users(actor, teamId) });
            }
            if (path === '/auth/session') {
                const csrf = randomBytes(32).toString('base64url');
                this.auth.store.db.run('UPDATE browser_sessions SET csrf=? WHERE id=?', [digest(csrf), session.id]);
                return reply({
                    backendId: this.auth.store.backendId,
                    userId: session.userId,
                    csrf,
                    expiresAt: session.expiresAt,
                });
            }
            // `current` marks the session this request came with, so the page can name it; no other detail is kept.
            if (path === '/auth/sessions')
                return reply(
                    (this.auth.sessions(session.userId) as { id: string; expiresAt: number }[]).map(row => ({
                        ...row,
                        current: row.id === session.id,
                    }))
                );
            if (path === '/auth/credentials') return reply(this.auth.credentials(session.userId));
        } else {
            if (digest(request.headers.get('x-clowdy-csrf') ?? '') !== session.csrf)
                throw new BackendError('forbidden');
            if (path === '/auth/ai-members') {
                if (Object.keys(body).some(key => !['spaceId', 'profile'].includes(key)))
                    throw new BackendError('invalid');
                return reply(new BackendTasks(this.auth.store).saveAiMember(actor, string('spaceId'), body.profile));
            }
            if (path === '/auth/spaces') {
                if (Object.keys(body).some(key => !['teamId', 'name'].includes(key))) throw new BackendError('invalid');
                return reply(this.auth.store.createSpace(actor, string('teamId'), string('name')));
            }
            if (path === '/auth/spaces/update') {
                const { teamId, spaceId, ...changes } = body;
                return reply(this.auth.store.updateSpace(actor, string('teamId'), string('spaceId'), changes));
            }
            if (path === '/auth/preferences' || path === '/auth/space-settings') {
                const isSpace = path === '/auth/space-settings';
                if (
                    Object.keys(body).some(
                        key => !['values', 'revision', ...(isSpace ? ['spaceId'] : [])].includes(key)
                    )
                )
                    throw new BackendError('invalid');
                return reply(
                    new BackendSettingsService(this.auth.store).put(
                        actor,
                        isSpace ? 'space' : 'user',
                        isSpace ? string('spaceId') : undefined,
                        { values: body.values, revision: body.revision }
                    )
                );
            }
            if (path === '/auth/policy') {
                if (Object.keys(body).some(key => !['teamId', 'values', 'revision'].includes(key)))
                    throw new BackendError('invalid');
                return reply(
                    new BackendSettingsService(this.auth.store).put(actor, 'team', string('teamId'), {
                        values: body.values,
                        revision: body.revision,
                    })
                );
            }
            if (path === '/auth/invitations/accept') return reply(invitations.accept(session.userId, string('token')));
            if (path === '/auth/invitations')
                return reply(
                    invitations.issue(actor, body as unknown as import('@clowdy/protocol').BackendInvitationInput)
                );
            if (path === '/auth/invitations/revoke') {
                invitations.revoke(actor, string('teamId'), string('id'));
                return reply({ ok: true });
            }
            if (path === '/auth/members') {
                this.auth.store.setMembership(
                    actor,
                    string('teamId'),
                    string('userId'),
                    body.membership as Parameters<typeof this.auth.store.setMembership>[3]
                );
                return reply({ ok: true });
            }
            if (path === '/auth/logout') {
                this.auth.revoke(session.userId, session.id);
                setCookie('', 0);
            } else if (path === '/auth/revoke') this.auth.revoke(session.userId, string('id'));
            else if (path === '/auth/revoke-all') {
                this.auth.revokeAll(session.userId);
                setCookie('', 0);
            } else if (path === '/auth/credential-revoke') this.auth.revokeCredential(session.userId, string('id'));
            else if (path === '/auth/desktop/authorize')
                this.auth.authorize(session.userId, string('id'), string('state'), body.consent === true, body.code);
            else throw new BackendError('not_found');
            return reply({ ok: true });
        }
        throw new BackendError('not_found');
    }
    private sessionOf(cookies: string[], proof: string, origin: string) {
        for (const cookie of cookies)
            try {
                return this.auth.session(cookie, proof, origin);
            } catch {
                // Try the next candidate.
            }
        throw new BackendError('unauthorized');
    }
}
