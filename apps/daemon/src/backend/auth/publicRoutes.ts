import { type BackendAuth, verifySessionCsrf } from '../auth';
import { BackendError } from '../errors';
import { AUTH_RATE_ACCOUNT_LIMIT, type BackendAuthRateLimiter } from '../http/rateLimit';
import { type JsonObject, parseJson } from '../http/validation';
import { explicitLocale, type MailLocale } from '../locale';
import { SIGNUP_CODE_LIFETIME_MS } from '../publicAccounts/signup';
import { SOCIAL_FLOW_LIFETIME_MS } from '../social';
import {
    authSetupSchema,
    type buildAuthCookieNames,
    cookiesNamed,
    desktopCancelSchema,
    desktopPollSchema,
    desktopStartSchema,
    emailLocaleSchema,
    invitationRegisterSchema,
    loginSchema,
    registerCompleteSchema,
    registerResendSchema,
    registerStartSchema,
    registerVerifySchema,
    resetPasswordSchema,
    socialExchangeSchema,
    socialStartSchema,
    tokenOnlySchema,
} from './schemas';

import type { BackendTransaction } from '../database';
import type { BackendInvitations } from '../invitations';
import type { BackendPublicAccounts } from '../publicAccounts';
import type { BackendSocialAuth } from '../social';

export interface PublicAuthRouteContext {
    auth: BackendAuth;
    limiter: BackendAuthRateLimiter;
    accounts: BackendPublicAccounts;
    social?: BackendSocialAuth;
    invitations: BackendInvitations;
    request: Request;
    path: string;
    origin: string;
    clientIp?: string;
    body: JsonObject;
    headers: Headers;
    cookieNames: ReturnType<typeof buildAuthCookieNames>;
    setSessionCookie: (value: string, age: number) => void;
    reply: (payload: unknown) => Response;
    write: <T>(work: (tx: BackendTransaction) => Promise<T>) => Promise<T>;
    read: <T>(work: (tx: BackendTransaction) => Promise<T>) => Promise<T>;
    messageLocale: (userId?: string) => Promise<MailLocale | undefined>;
    loadSession: () => Promise<{ id: string; userId: string; csrf: string; expiresAt: number }>;
    markAuthenticated: () => void;
}

/** Handles unauthenticated `POST /auth/*` routes; returns `null` when the path requires an authenticated session. */
export async function handlePublicAuthPost(ctx: PublicAuthRouteContext): Promise<Response | null> {
    const {
        auth,
        limiter,
        accounts,
        social,
        invitations,
        request,
        path,
        origin,
        clientIp,
        body,
        headers,
        cookieNames,
        setSessionCookie,
        reply,
        write,
        read,
        messageLocale,
    } = ctx;

    if (path === '/auth/desktop/start') {
        const { state, ...device } = parseJson(body, desktopStartSchema);
        return reply(await write(async tx => auth.start(tx, state, device)));
    }
    if (path === '/auth/desktop/poll' || path === '/auth/desktop/cancel') {
        const isCancel = path.endsWith('/cancel');
        const parsed = isCancel ? parseJson(body, desktopCancelSchema) : parseJson(body, desktopPollSchema);
        const grant = !isCancel && 'grant' in parsed ? parsed.grant : undefined;
        const result = await write(async tx => {
            const polled = await auth.poll(tx, parsed.id, parsed.pollSecret, parsed.state, isCancel, grant);
            if (polled.status === 'complete' && polled.credential.principal.kind === 'client') {
                const identity = await auth.clientIdentity(
                    tx,
                    polled.credential.principal.userId,
                    polled.credential.token
                );
                await auth.recordSessionActivity(tx, identity.id, request.headers.get('user-agent'));
            }
            return polled;
        });
        if (result.status === 'complete' && result.credential.principal.kind === 'client') {
            const userId = result.credential.principal.userId;
            await accounts.notifyLogin(
                origin,
                userId,
                { method: 'desktop', userAgent: request.headers.get('user-agent'), ip: clientIp },
                await messageLocale(userId)
            );
        }
        return reply(result);
    }
    if (path === '/auth/invitations/inspect') {
        const { token } = parseJson(body, tokenOnlySchema);
        return reply(await write(async tx => invitations.inspect(tx, token)));
    }
    if (path === '/auth/invitations/register') {
        const { token, name, login, password } = parseJson(body, invitationRegisterSchema);
        return reply(await invitations.register(token, name, login, password));
    }
    if (path === '/auth/register/start') {
        if (!accounts.capabilities(origin).registration && !body.invitationToken) throw new BackendError('not_found');
        const parsed = parseJson(body, registerStartSchema);
        const started = await accounts.startSignup(
            origin,
            parsed.email,
            parsed.name,
            parsed.password,
            await messageLocale(),
            parsed.invitationToken
        );
        headers.append('set-cookie', cookieNames.signupCookie(started.binder, SIGNUP_CODE_LIFETIME_MS / 1000));
        return reply({ ok: true });
    }
    if (path === '/auth/register/verify' || path === '/auth/register/resend') {
        if (!accounts.capabilities(origin).registration && !body.invitationToken) throw new BackendError('not_found');
        const isVerify = path.endsWith('/verify');
        const parsed = isVerify ? parseJson(body, registerVerifySchema) : parseJson(body, registerResendSchema);
        const binders = cookiesNamed(request, cookieNames.signupName);
        if (binders.length !== 1) throw new BackendError('conflict');
        if (!isVerify)
            return reply(
                await accounts.resendSignup(origin, binders[0]!, await messageLocale(), parsed.invitationToken)
            );
        const session = await accounts.verifySignup(
            origin,
            binders[0]!,
            (parsed as { code: string }).code,
            explicitLocale(parsed.locale),
            parsed.invitationToken
        );
        setSessionCookie(session.token, 604800);
        headers.append('set-cookie', cookieNames.signupCookie('', 0));
        return reply({
            backendId: auth.store.backendId,
            userId: session.userId,
            csrf: session.csrf,
            proof: session.proof,
            expiresAt: session.expiresAt,
            apiToken: session.apiToken,
        });
    }
    if (path === '/auth/register') {
        if (!accounts.capabilities(origin).registration) throw new BackendError('not_found');
        const { email } = parseJson(body, emailLocaleSchema);
        return reply(await accounts.register(origin, email, await messageLocale()));
    }
    if (path === '/auth/register/inspect') {
        if (!accounts.capabilities(origin).registration) throw new BackendError('not_found');
        const { token } = parseJson(body, tokenOnlySchema);
        return reply(await read(async tx => accounts.inspectRegistration(tx, origin, token)));
    }
    if (path === '/auth/register/complete') {
        if (!accounts.capabilities(origin).registration) throw new BackendError('not_found');
        const parsed = parseJson(body, registerCompleteSchema);
        return reply(
            await accounts.completeRegistration(
                origin,
                parsed.token,
                parsed.name,
                parsed.password,
                explicitLocale(parsed.locale)
            )
        );
    }
    if (path === '/auth/recover') {
        if (!accounts.capabilities(origin).passwordRecovery) throw new BackendError('not_found');
        const { email } = parseJson(body, emailLocaleSchema);
        return reply(await accounts.recover(origin, email, await messageLocale()));
    }
    if (path === '/auth/reset') {
        if (!accounts.capabilities(origin).passwordRecovery) throw new BackendError('not_found');
        const parsed = parseJson(body, resetPasswordSchema);
        return reply(await accounts.reset(origin, parsed.token, parsed.password, explicitLocale(parsed.locale)));
    }
    if (path === '/auth/setup') {
        const { token, login, password } = parseJson(body, authSetupSchema);
        await auth.setup(token, login, password);
        return reply({ ok: true });
    }
    if (path === '/auth/social/start') {
        if (!social) throw new BackendError('not_found');
        const parsed = parseJson(body, socialStartSchema);
        // Connecting a provider acts for the signed-in account, so it needs the session and its CSRF token.
        let session: { userId: string; sessionId: string } | undefined;
        if (parsed.intent === 'link') {
            const current = await ctx.loadSession();
            ctx.markAuthenticated();
            if (!verifySessionCsrf(request.headers.get('x-clowdy-csrf') ?? '', current.csrf))
                throw new BackendError('forbidden');
            limiter.consume(`user:${current.userId}`, AUTH_RATE_ACCOUNT_LIMIT);
            session = { userId: current.userId, sessionId: current.id };
        }
        const started = await write(async tx =>
            social.start(
                tx,
                origin,
                { provider: parsed.provider, intent: parsed.intent, desktop: parsed.desktop },
                session
            )
        );
        headers.append('set-cookie', cookieNames.binderCookie(started.binder, SOCIAL_FLOW_LIFETIME_MS / 1000));
        return reply({ url: started.url });
    }
    if (path === '/auth/social/exchange') {
        if (!social) throw new BackendError('not_found');
        const { code } = parseJson(body, socialExchangeSchema);
        const binders = cookiesNamed(request, cookieNames.binderName);
        const session = await social.exchange(origin, code, binders.length === 1 ? binders[0] : undefined);
        const userAgent = request.headers.get('user-agent');
        await write(tx => auth.recordSessionActivity(tx, session.id, userAgent));
        if (!session.created && session.provider) {
            await accounts.notifyLogin(
                origin,
                session.userId,
                { method: session.provider, userAgent, ip: clientIp },
                await messageLocale(session.userId)
            );
        }
        setSessionCookie(session.token, 604800);
        headers.append('set-cookie', cookieNames.binderCookie('', 0));
        return reply({
            backendId: auth.store.backendId,
            userId: session.userId,
            csrf: session.csrf,
            proof: session.proof,
            expiresAt: session.expiresAt,
            apiToken: session.apiToken,
        });
    }
    if (path === '/auth/login') {
        const parsed = parseJson(body, loginSchema);
        const locale = explicitLocale(parsed.locale);
        const session = await auth.login(parsed.login, parsed.password, origin);
        const userAgent = request.headers.get('user-agent');
        await write(async tx => {
            if (locale) await tx.execute('UPDATE users SET preferred_locale=$1 WHERE id=$2', [locale, session.userId]);
            await auth.recordSessionActivity(tx, session.id, userAgent);
        });
        await accounts.notifyLogin(
            origin,
            session.userId,
            { method: 'password', userAgent, ip: clientIp },
            await messageLocale(session.userId)
        );
        setSessionCookie(session.token, 604800);
        return reply({
            backendId: auth.store.backendId,
            userId: session.userId,
            csrf: session.csrf,
            proof: session.proof,
            expiresAt: session.expiresAt,
            apiToken: session.apiToken,
        });
    }
    return null;
}
