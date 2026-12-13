import { randomBytes } from 'node:crypto';

import { BackendAuth } from './auth';
import { BackendInvitations } from './invitations';
import { explicitLocale, headerLocale } from './locale';
import { BackendProfiles } from './profiles';
import { BackendPublicAccounts } from './publicAccounts';
import { backendAuthMode } from './publicAuthConfig';
import { BackendSettingsService } from './settings';
import { SOCIAL_FLOW_LIFETIME_MS } from './social';
import { BackendError, digest } from './store';
import { BackendTasks } from './tasks';

import type { BackendSocialAuth } from './social';

export const AUTH_RATE_WINDOW_MS = 60_000;
export const AUTH_RATE_PEER_LIMIT = 300;
export const AUTH_RATE_ACCOUNT_LIMIT = 60;
export const AUTH_RATE_MAX_BUCKETS = 10_000;

/** Public routes whose one-time link is their credential; rate limited per link like setup and invitation links. */
const TOKEN_ROUTES = new Set([
    '/auth/register/inspect',
    '/auth/register/complete',
    '/auth/reset',
    '/auth/email/confirm',
]);
const SOCIAL_CALLBACK = /^\/auth\/social\/(google|github)\/callback$/;

/** The values of the cookies named `name`, at most four: a sibling on the same host can toss more of the same name. */
function cookiesNamed(request: Request, name: string): string[] {
    return (request.headers.get('cookie') ?? '')
        .split(';')
        .map(s => s.trim())
        .filter(s => s.startsWith(`${name}=`))
        .slice(0, 4)
        .map(s => s.slice(name.length + 1));
}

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
        readonly limiter = new BackendAuthRateLimiter(),
        /** Public registration, email recovery and own Organizations; all off unless the backend is configured for them. */
        readonly accounts = new BackendPublicAccounts(auth, { registration: false }),
        /** Google and GitHub sign-in; off without configured providers. */
        readonly social?: BackendSocialAuth
    ) {}
    async respond(request: Request, trustedProxy = false): Promise<Response> {
        const url = new URL(request.url);
        if (
            backendAuthMode(this.accounts.config) === 'token' &&
            !(request.method === 'GET' && url.pathname === '/auth/capabilities')
        )
            throw new BackendError('not_found');
        const native = /^\/auth\/desktop\/(start|poll|cancel)$/.test(url.pathname);
        if (request.headers.get('host') !== url.host) throw new BackendError('forbidden');
        const forwardedProto = trustedProxy
            ? request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase()
            : undefined;
        const protocol = forwardedProto === 'https' ? 'https:' : url.protocol;
        const origin = `${protocol}//${url.host}`;
        const name = `clowdy_${digest(this.auth.store.backendId + origin).slice(0, 24)}`;
        // Ties a provider round trip to the browser that started it. `Lax`, as the provider sends the browser back with a
        // cross-site navigation; only the `/auth/social/` routes receive it.
        // Over https it is a `__Host-` cookie, which a sibling host cannot set or replace (cookie tossing would otherwise
        // plant an attacker's round trip in this browser); plain http exists only on loopback in development.
        const secure = protocol === 'https:';
        const binderName = `${secure ? '__Host-' : ''}clowdy_social_${digest(this.auth.store.backendId + origin).slice(0, 24)}`;
        const binderCookie = (value: string, age: number) =>
            `${binderName}=${value}; Path=${secure ? '/' : '/auth/social/'}; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? '; Secure' : ''}`;
        // The provider's redirect: a cross-site top-level navigation without an Origin, so it skips the browser checks
        // below. Its `state` and the binder cookie are its credentials; it answers only with a redirect to the page.
        const callback = SOCIAL_CALLBACK.exec(url.pathname);
        if (callback) {
            if (request.method !== 'GET' || !this.social) throw new BackendError('not_found');
            const binders = cookiesNamed(request, binderName);
            const location = await this.social.callback(
                origin,
                callback[1]!,
                url.searchParams,
                binders.length === 1 ? binders[0] : undefined
            );
            return new Response(null, {
                status: 303,
                headers: {
                    location,
                    'cache-control': 'no-store',
                    'referrer-policy': 'no-referrer',
                    'x-content-type-options': 'nosniff',
                },
            });
        }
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
        // A sibling can toss a second cookie of the same name: try each, the proof decides.
        const cookies = cookiesNamed(request, name);
        const proof = request.headers.get('x-clowdy-proof') ?? '';
        const headers = new Headers({
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
        });
        const setCookie = (value: string, age: number) =>
            headers.append(
                'set-cookie',
                `${name}=${value}; Path=/auth/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`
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
                    if (bytes > (['/auth/ai-members', '/auth/profile'].includes(url.pathname) ? 100_000 : 4096)) {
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
        /** Public routes take exactly their fields. */
        const only = (...keys: string[]) => {
            if (Object.keys(body).some(key => !keys.includes(key))) throw new BackendError('invalid');
        };
        const string = (key: string) => {
            const value = body[key];
            if (typeof value !== 'string' || value.length > 1024) throw new BackendError('invalid');
            return value;
        };
        const path = url.pathname;
        const messageLocale = (userId?: string) =>
            explicitLocale(body.locale) ??
            headerLocale(request.headers.get('accept-language')) ??
            (userId ? this.auth.store.preferredLocale(userId) : undefined);
        if (request.method === 'POST') {
            // Hash identifiers so rate-limit memory retains neither login names nor one-time secrets.
            const identifier =
                path === '/auth/login'
                    ? body.login
                    : path.startsWith('/auth/desktop/')
                      ? body.id
                      : path === '/auth/setup' || path.startsWith('/auth/invitations/') || TOKEN_ROUTES.has(path)
                        ? body.token
                        : path === '/auth/social/exchange'
                          ? body.code
                          : path === '/auth/register' || path === '/auth/register/start' || path === '/auth/recover'
                            ? body.email
                            : undefined;
            if (typeof identifier === 'string')
                this.limiter.consume(`account:${digest(identifier.trim().toLowerCase())}`, AUTH_RATE_ACCOUNT_LIMIT);
        }
        const invitations = new BackendInvitations(this.auth.store);
        if (request.method === 'POST') {
            if (path === '/auth/desktop/start') return reply(this.auth.start(string('state')));
            if (path === '/auth/desktop/poll' || path === '/auth/desktop/cancel')
                return reply(
                    this.auth.poll(
                        string('id'),
                        string('pollSecret'),
                        string('state'),
                        path.endsWith('/cancel'),
                        path.endsWith('/poll') ? body.grant : undefined
                    )
                );
            if (path === '/auth/invitations/inspect') return reply(invitations.inspect(string('token')));
            if (path === '/auth/invitations/register')
                return reply(
                    await invitations.register(string('token'), string('name'), string('login'), string('password'))
                );
            const signupName = `${secure ? '__Host-' : ''}clowdy_signup_${digest(this.auth.store.backendId + origin).slice(0, 24)}`;
            const signupCookie = (value: string, age: number) =>
                `${signupName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${secure ? '; Secure' : ''}`;
            if (path === '/auth/register/start') {
                only('email', 'name', 'password', 'locale');
                const started = await this.accounts.startSignup(
                    origin,
                    body.email,
                    body.name,
                    body.password,
                    messageLocale()
                );
                headers.append('set-cookie', signupCookie(started.binder, 900));
                return reply({ ok: true });
            }
            if (path === '/auth/register/verify' || path === '/auth/register/resend') {
                only('locale', ...(path.endsWith('/verify') ? ['code'] : []));
                const binders = cookiesNamed(request, signupName);
                if (binders.length !== 1) throw new BackendError('conflict');
                if (path.endsWith('/resend'))
                    return reply(this.accounts.resendSignup(origin, binders[0]!, messageLocale()));
                const session = this.accounts.verifySignup(origin, binders[0]!, body.code, explicitLocale(body.locale));
                setCookie(session.token, 604800);
                headers.append('set-cookie', signupCookie('', 0));
                return reply({
                    backendId: this.auth.store.backendId,
                    userId: session.userId,
                    csrf: session.csrf,
                    proof: session.proof,
                    expiresAt: session.expiresAt,
                });
            }
            if (path === '/auth/register') {
                only('email', 'locale');
                return reply(this.accounts.register(origin, body.email, messageLocale()));
            }
            if (path === '/auth/register/inspect') {
                only('token');
                return reply(this.accounts.inspectRegistration(origin, body.token));
            }
            if (path === '/auth/register/complete') {
                only('token', 'name', 'password', 'locale');
                return reply(
                    await this.accounts.completeRegistration(
                        origin,
                        body.token,
                        body.name,
                        body.password,
                        explicitLocale(body.locale)
                    )
                );
            }
            if (path === '/auth/recover') {
                only('email', 'locale');
                return reply(this.accounts.recover(origin, body.email, messageLocale()));
            }
            if (path === '/auth/reset') {
                only('token', 'password', 'locale');
                return reply(await this.accounts.reset(origin, body.token, body.password, explicitLocale(body.locale)));
            }
            if (path === '/auth/setup') {
                await this.auth.setup(string('token'), string('login'), string('password'));
                return reply({ ok: true });
            }
            if (path === '/auth/social/start') {
                only('provider', 'intent', 'desktop');
                if (!this.social) throw new BackendError('not_found');
                // Connecting a provider acts for the signed-in account, so it needs the session and its CSRF token.
                let session: { userId: string; sessionId: string } | undefined;
                if (body.intent === 'link') {
                    const current = this.sessionOf(cookies, proof, origin);
                    if (digest(request.headers.get('x-clowdy-csrf') ?? '') !== current.csrf)
                        throw new BackendError('forbidden');
                    this.limiter.consume(`user:${current.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
                    session = { userId: current.userId, sessionId: current.id };
                }
                const started = this.social.start(
                    origin,
                    { provider: body.provider, intent: body.intent, desktop: body.desktop },
                    session
                );
                headers.append('set-cookie', binderCookie(started.binder, SOCIAL_FLOW_LIFETIME_MS / 1000));
                return reply({ url: started.url });
            }
            if (path === '/auth/social/exchange') {
                only('code');
                if (!this.social) throw new BackendError('not_found');
                const binders = cookiesNamed(request, binderName);
                const session = this.social.exchange(origin, body.code, binders.length === 1 ? binders[0] : undefined);
                setCookie(session.token, 604800);
                headers.append('set-cookie', binderCookie('', 0));
                return reply({
                    backendId: this.auth.store.backendId,
                    userId: session.userId,
                    csrf: session.csrf,
                    proof: session.proof,
                    expiresAt: session.expiresAt,
                });
            }
            if (path === '/auth/login') {
                const locale = explicitLocale(body.locale);
                const session = await this.auth.login(string('login'), string('password'), origin);
                if (locale)
                    this.auth.store.db.run('UPDATE users SET preferred_locale=? WHERE id=?', [locale, session.userId]);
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
        if (request.method === 'GET' && path === '/auth/capabilities') return reply(this.accounts.capabilities(origin));
        const session = this.sessionOf(cookies, proof, origin);
        const actor = { kind: 'client' as const, backendId: this.auth.store.backendId, userId: session.userId };
        if (request.method === 'POST') this.limiter.consume(`user:${session.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
        if (request.method === 'GET') {
            if (path === '/auth/ai-members')
                return reply(new BackendTasks(this.auth.store).aiMembers(actor, url.searchParams.get('spaceId') ?? ''));
            if (path === '/auth/profile') return reply(new BackendProfiles(this.auth.store).get(session.userId));
            if (path === '/auth/directory') {
                const account = new BackendProfiles(this.auth.store).get(session.userId);
                const personalOrganizationId = this.accounts.personalOrganization(session.userId);
                const organizations = this.auth.store
                    .teams(actor)
                    .map(team => this.auth.store.browserOrganization(team));
                organizations.sort(
                    (a, b) => Number(b.id === personalOrganizationId) - Number(a.id === personalOrganizationId)
                );
                return reply({
                    account,
                    personalOrganizationId,
                    organizations,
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
                return reply({
                    memberships,
                    users: this.auth.store
                        .users(actor, teamId)
                        .map(user => ({ ...user, avatar: new BackendProfiles(this.auth.store).avatar(user.id) })),
                });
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
            if (path === '/auth/account') return reply(this.accounts.account(session.userId));
            if (path === '/auth/social/identities' && this.social) return reply(this.social.signIn(session.userId));
        } else {
            if (digest(request.headers.get('x-clowdy-csrf') ?? '') !== session.csrf)
                throw new BackendError('forbidden');
            if (path === '/auth/profile') {
                only('name', 'avatar', 'preferredLocale');
                return reply(new BackendProfiles(this.auth.store).update(session.userId, body));
            }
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
            if (path === '/auth/email') {
                only('email', 'password', 'locale');
                return reply(
                    await this.accounts.requestEmail(
                        origin,
                        session.userId,
                        body.email,
                        body.password,
                        messageLocale(session.userId)
                    )
                );
            }
            if (path === '/auth/email/confirm') {
                only('token', 'locale');
                return reply(
                    this.accounts.confirmEmail(origin, session.userId, body.token, messageLocale(session.userId))
                );
            }
            if (path === '/auth/social/unlink') {
                only('provider');
                if (!this.social) throw new BackendError('not_found');
                return reply(this.social.unlink(origin, session.userId, body.provider));
            }
            if (path === '/auth/organizations') {
                only('name');
                return reply(this.accounts.createOrganization(origin, session.userId, body.name));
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
            else if (path === '/auth/desktop/grant') {
                only('id', 'state');
                return reply(this.auth.grant(session.userId, string('id'), string('state')));
            } else throw new BackendError('not_found');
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
