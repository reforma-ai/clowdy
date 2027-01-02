import { BackendAuth, verifySessionCsrf } from './auth';
import { handlePublicAuthPost } from './auth/publicRoutes';
import { authRateIdentifier, buildAuthCookieNames, cookiesNamed, SOCIAL_CALLBACK } from './auth/schemas';
import { handleSessionAuthGet, handleSessionAuthPost } from './auth/sessionRoutes';
import { digest } from './crypto';
import { BackendError } from './errors';
import { forwardedClientIp } from './http/guards';
import { AUTH_RATE_ACCOUNT_LIMIT, BackendAuthRateLimiter } from './http/rateLimit';
import { type JsonObject, MAX_AUTH_JSON_BODY, MAX_AUTH_LARGE_JSON_BODY, readJson } from './http/validation';
import { BackendInvitations } from './invitations';
import { explicitLocale, headerLocale } from './locale';
import { BackendPublicAccounts } from './publicAccounts';
import { backendAuthMode } from './publicAuthConfig';

import type { BackendTransaction } from './database';
import type { IntegrationSignIns } from './integrations/signIns';
import type { BackendSocialAuth } from './social';

/** Dedicated browser boundary; never forwards cookies or Origins into the native API. */
export class BackendAuthHttp {
    constructor(
        readonly auth: BackendAuth,
        readonly limiter = new BackendAuthRateLimiter(),
        /** Public registration, email recovery and own Organizations; all off unless the backend is configured for them. */
        readonly accounts = new BackendPublicAccounts(auth, { registration: false }),
        /** Google and GitHub sign-in; off without configured providers. */
        readonly social?: BackendSocialAuth,
        readonly afterMachineRevocation?: (machineIds: readonly string[]) => void | Promise<void>,
        /** The page that connects services by a sign-in there. */
        readonly signIns?: IntegrationSignIns
    ) {}

    async respond(request: Request, trustedProxy = false, clientIp?: string): Promise<Response> {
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
        const secure = protocol === 'https:';
        const cookieNames = buildAuthCookieNames(this.auth.store.backendId, origin, secure);

        // The provider's redirect: a cross-site top-level navigation without an Origin, so it skips the browser checks
        // below. Its `state` and the binder cookie are its credentials; it answers only with a redirect to the page.
        const callback = SOCIAL_CALLBACK.exec(url.pathname);
        if (callback) {
            if (request.method !== 'GET' || !this.social) throw new BackendError('not_found');
            const binders = cookiesNamed(request, cookieNames.binderName);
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
        const cookies = cookiesNamed(request, cookieNames.sessionName);
        const proof = request.headers.get('x-clowdy-proof') ?? '';
        const headers = new Headers({
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
        });
        const setSessionCookie = (value: string, age: number) =>
            headers.append('set-cookie', cookieNames.sessionCookie(value, age));
        const reply = (payload: unknown) => Response.json(payload, { headers });

        let body: JsonObject = {};
        if (request.method === 'POST') {
            const limit = url.pathname === '/auth/profile' ? MAX_AUTH_LARGE_JSON_BODY : MAX_AUTH_JSON_BODY;
            body = await readJson(request, {
                limit,
                emptyAsObject: false,
                overflowCode: 'invalid',
                requireJsonContentType: true,
            });
        } else if (request.method !== 'GET') {
            throw new BackendError('not_found');
        }

        let authenticated = false;
        const validateSession = async (tx: BackendTransaction) => {
            for (const cookie of cookies) {
                try {
                    const current = await this.auth.session(tx, cookie, proof, origin);
                    if (
                        request.method === 'POST' &&
                        !verifySessionCsrf(request.headers.get('x-clowdy-csrf') ?? '', current.csrf)
                    )
                        throw new BackendError('forbidden');
                    return current;
                } catch (error) {
                    if (!(error instanceof BackendError) || error.code !== 'unauthorized') throw error;
                }
            }
            throw new BackendError('unauthorized');
        };
        const write = <T>(work: (tx: BackendTransaction) => Promise<T>) =>
            this.auth.store.db.write(async tx => {
                if (authenticated) await validateSession(tx);
                return work(tx);
            });
        // Session validation can expire a session, so authenticated reads also use a short write scope.
        const read = <T>(work: (tx: BackendTransaction) => Promise<T>) =>
            authenticated ? write(work) : this.auth.store.db.read(work);
        const path = url.pathname;
        const messageLocale = async (userId?: string) =>
            explicitLocale(body.locale) ??
            headerLocale(request.headers.get('accept-language')) ??
            (userId ? await read(tx => this.auth.store.preferredLocale(tx, userId)) : undefined);

        if (request.method === 'POST') {
            // Hash identifiers so rate-limit memory retains neither login names nor one-time secrets.
            const identifier = authRateIdentifier(path, body);
            if (identifier !== undefined)
                this.limiter.consume(`account:${digest(identifier.trim().toLowerCase())}`, AUTH_RATE_ACCOUNT_LIMIT);
        }

        const resolvedIp = clientIp ?? (trustedProxy ? forwardedClientIp(request) : undefined);
        const invitations = new BackendInvitations(this.auth.store);
        if (request.method === 'POST') {
            const publicResult = await handlePublicAuthPost({
                auth: this.auth,
                limiter: this.limiter,
                accounts: this.accounts,
                social: this.social,
                invitations,
                request,
                path,
                origin,
                clientIp: resolvedIp,
                body,
                headers,
                cookieNames,
                setSessionCookie,
                reply,
                write,
                read,
                messageLocale,
                loadSession: () => this.sessionOf(cookies, proof, origin),
                markAuthenticated: () => {
                    authenticated = true;
                },
            });
            if (publicResult) return publicResult;
        }
        if (request.method === 'GET' && path === '/auth/capabilities') return reply(this.accounts.capabilities(origin));

        const session = await this.sessionOf(cookies, proof, origin, request.headers.get('user-agent'));
        authenticated = true;
        const actor = { kind: 'client' as const, backendId: this.auth.store.backendId, userId: session.userId };
        const caller = { actor, sessionId: session.id, origin, write };
        if (request.method === 'GET' && path === '/auth/connect' && this.signIns)
            return reply(await this.signIns.describe(caller, url.searchParams));
        if (request.method === 'POST') {
            this.limiter.consume(`user:${session.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
            if (!verifySessionCsrf(request.headers.get('x-clowdy-csrf') ?? '', session.csrf))
                throw new BackendError('forbidden');
            if (path.startsWith('/auth/connect/') && this.signIns)
                return reply(await this.signIns.post(path, body, caller));
            return handleSessionAuthPost({
                auth: this.auth,
                afterMachineRevocation: this.afterMachineRevocation,
                accounts: this.accounts,
                social: this.social,
                invitations,
                url,
                path,
                origin,
                body,
                session,
                actor,
                setSessionCookie,
                reply,
                write,
                read,
                validateSession,
                messageLocale,
            });
        }
        return handleSessionAuthGet({
            auth: this.auth,
            accounts: this.accounts,
            social: this.social,
            invitations,
            url,
            path,
            origin,
            body,
            session,
            actor,
            setSessionCookie,
            reply,
            write,
            read,
            validateSession,
            messageLocale,
        });
    }

    private async sessionOf(cookies: string[], proof: string, origin: string, userAgent?: string | null) {
        for (const cookie of cookies) {
            try {
                const session = await this.auth.store.db.write(async tx => {
                    try {
                        const current = await this.auth.session(tx, cookie, proof, origin);
                        await this.auth.recordSessionActivity(tx, current.id, userAgent);
                        return current;
                    } catch (error) {
                        if (!(error instanceof BackendError) || error.code !== 'unauthorized') throw error;
                        return null;
                    }
                });
                if (session) return session;
            } catch (error) {
                if (!(error instanceof BackendError) || error.code !== 'unauthorized') throw error;
                // Try the next candidate.
            }
        }
        throw new BackendError('unauthorized');
    }
}
