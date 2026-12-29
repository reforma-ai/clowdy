import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { digest } from './crypto';
import { databaseNumber } from './database';
import { BackendError } from './errors';
import { backendAuthMode, SOCIAL_PROVIDERS } from './publicAuthConfig';
import { socialProvider } from './socialProviders';

import type {
    BackendAccountSignIn,
    BackendSocialDesktopReturn,
    BackendSocialError,
    BackendSocialIntent,
    BackendSocialProviderId,
} from '@clowdy/protocol';
import type { BackendAuth } from './auth';
import type { BackendTransaction } from './database';
import type { BackendPublicAuthConfig } from './publicAuthConfig';
import type { SocialFetch, SocialProfile, SocialProvider } from './socialProviders';

const secret = () => randomBytes(32).toString('base64url');
/** A provider round trip may take this long: the account screen, a password, a second factor. */
export const SOCIAL_FLOW_LIFETIME_MS = 10 * 60_000;
/** The page exchanges the callback's one-time code at once. */
export const SOCIAL_HANDOFF_LIFETIME_MS = 60_000;
/** Round trips one peer may start a minute. */
export const SOCIAL_START_PEER_LIMIT = 30;
/** Round trips in flight across the backend; more are refused until some finish or expire. Starts are limited per peer too. */
const MAX_FLOWS = 10_000;
const INTENTS: readonly BackendSocialIntent[] = ['sign-in', 'register', 'link'];
/** A one-time value this backend made: base64url of 32 bytes (up to 128 characters accepted, like other links). */
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;
const DESKTOP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DESKTOP_STATE = /^[A-Za-z0-9_-]{32,128}$/;
const sameDigest = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

interface Flow {
    provider: BackendSocialProviderId;
    intent: BackendSocialIntent;
    binder: string;
    verifier: string;
    nonce: string | null;
    userId: string | null;
    sessionId: string | null;
    desktopId: string | null;
    desktopState: string | null;
    expiresAt: number;
}
type Outcome = { handoff: string } | { linked: true } | { error: BackendSocialError };
export interface BackendSocialOptions {
    /** Replaces the platform fetch for every provider request; tests answer for the provider endpoints with it. */
    fetch?: SocialFetch;
}

/**
 * Social sign-in with Google and GitHub. A round trip is bound three ways: the provider returns our `state` (stored as a
 * hash, used once), the PKCE verifier and Google's nonce tie the code and the ID token to it, and a cookie set when the
 * round trip starts ties it to the browser that started it. The callback never sets a session: it hands the page a
 * one-time code, which that same browser exchanges for a session, so a callback URL carried to another browser signs
 * nobody in. Accounts are never merged by email: an address that already has an account must connect the provider
 * from that account, signed in.
 */
export class BackendSocialAuth {
    private readonly providers = new Map<BackendSocialProviderId, SocialProvider>();
    private readonly handoffMeta = new Map<
        string,
        { provider: BackendSocialProviderId; created: boolean; expiresAt: number }
    >();
    constructor(
        readonly auth: BackendAuth,
        readonly config: BackendPublicAuthConfig,
        options: BackendSocialOptions = {}
    ) {
        for (const id of SOCIAL_PROVIDERS) {
            const client = config.social?.[id];
            if (client) this.providers.set(id, socialProvider(id, client, options.fetch));
        }
    }
    private get db() {
        return this.auth.store.db;
    }
    /** Providers offered at `origin`: only the configured public origin has any, as the callbacks are registered there. */
    enabled(origin: string): BackendSocialProviderId[] {
        if (
            backendAuthMode(this.config) === 'token' ||
            !this.config.publicOrigin ||
            origin !== this.config.publicOrigin
        )
            return [];
        return SOCIAL_PROVIDERS.filter(id => this.providers.has(id) && !!this.config.social?.[id]);
    }
    private provider(origin: string, id: unknown): SocialProvider {
        if (!this.enabled(origin).includes(id as BackendSocialProviderId)) throw new BackendError('not_found');
        return this.providers.get(id as BackendSocialProviderId)!;
    }
    private redirectUri(id: BackendSocialProviderId) {
        return `${this.config.publicOrigin}/auth/social/${id}/callback`;
    }
    private async purge(tx: BackendTransaction): Promise<void> {
        const now = Date.now();
        for (const [key, entry] of this.handoffMeta) {
            if (entry.expiresAt <= now) this.handoffMeta.delete(key);
        }
        await tx.execute(`DELETE FROM social_flows WHERE "expiresAt"<=$1`, [now]);
        await tx.execute(`DELETE FROM social_handoffs WHERE "expiresAt"<=$1`, [now]);
    }
    private actor(userId: string) {
        return { kind: 'client' as const, backendId: this.auth.store.backendId, userId };
    }

    /**
     * Starts a round trip and answers where to send the browser, with the binder for its cookie. `session` is the signed-in
     * session for `link`, checked by the caller with its CSRF token; the other intents ignore it.
     */
    async start(
        tx: BackendTransaction,
        origin: string,
        input: { provider: unknown; intent: unknown; desktop?: unknown },
        session?: { userId: string; sessionId: string }
    ): Promise<{ url: string; binder: string }> {
        const provider = this.provider(origin, input.provider);
        const intent = input.intent as BackendSocialIntent;
        if (!INTENTS.includes(intent)) throw new BackendError('invalid');
        if (intent === 'register' && backendAuthMode(this.config) !== 'public') throw new BackendError('not_found');
        if (intent === 'link' && !session) throw new BackendError('unauthorized');
        if (
            intent === 'link' &&
            (!(await this.auth.store.isActiveUser(tx, session!.userId)) ||
                !(await tx.one('SELECT 1 FROM browser_sessions WHERE id=$1 AND "userId"=$2 AND "expiresAt">$3', [
                    session!.sessionId,
                    session!.userId,
                    Date.now(),
                ])))
        )
            throw new BackendError('unauthorized');
        let desktop: BackendSocialDesktopReturn | undefined;
        if (input.desktop !== undefined) {
            const value = input.desktop as Partial<BackendSocialDesktopReturn> | null;
            if (
                intent === 'link' ||
                !value ||
                typeof value !== 'object' ||
                Object.keys(value).some(key => key !== 'id' && key !== 'state') ||
                typeof value.id !== 'string' ||
                typeof value.state !== 'string' ||
                !DESKTOP_ID.test(value.id) ||
                !DESKTOP_STATE.test(value.state)
            )
                throw new BackendError('invalid');
            desktop = { id: value.id, state: value.state };
        }
        const state = secret();
        const verifier = secret();
        const binder = secret();
        const nonce = provider.usesNonce ? secret() : null;
        const now = Date.now();
        await this.purge(tx);
        const count = (await tx.one(`SELECT count(*) AS n FROM social_flows`, [])) as { n: number };
        if (databaseNumber(count.n) >= MAX_FLOWS) throw new BackendError('rate_limited');
        await tx.execute(
            `INSERT INTO social_flows (hash,provider,intent,binder,verifier,nonce,"userId","sessionId","desktopId","desktopState","createdAt","expiresAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
            [
                digest(state),
                provider.id,
                intent,
                digest(binder),
                verifier,
                nonce,
                intent === 'link' ? session!.userId : null,
                intent === 'link' ? session!.sessionId : null,
                desktop?.id ?? null,
                desktop?.state ?? null,
                now,
                now + SOCIAL_FLOW_LIFETIME_MS,
            ]
        );
        const url = provider.authorizationUrl({
            state,
            challenge: createHash('sha256').update(verifier).digest('base64url'),
            nonce,
            redirectUri: this.redirectUri(provider.id),
        });
        return { url, binder };
    }

    /**
     * The provider sent the browser back. Answers the page address to redirect to: `#social=<code>` to exchange for a
     * session, `#social-linked=<provider>` after connecting, or `#social-error=<code>&provider=<provider>`. A Desktop
     * sign-in the round trip started from comes back as `?desktop=<id>&state=<state>`, so the page asks for its
     * consent and code as before.
     */
    async callback(origin: string, id: string, query: URLSearchParams, binder: string | undefined): Promise<string> {
        const provider = this.provider(origin, id);
        const state = query.get('state');
        let flow: Flow | null = null;
        if (state && TOKEN.test(state))
            flow = await this.db.write(async tx => {
                await this.purge(tx);
                // Used once, whatever happens next.
                return (await tx.one(`DELETE FROM social_flows WHERE hash=$1 AND provider=$2 RETURNING *`, [
                    digest(state),
                    provider.id,
                ])) as Flow | null;
            });
        const outcome = await this.finish(provider, flow, query, binder);
        const path =
            flow?.desktopId && flow.desktopState ? '/desktop-authorize' : flow?.intent === 'link' ? '/' : '/login';
        const page = new URL(path, this.config.publicOrigin);
        if (flow?.desktopId && flow.desktopState) {
            page.searchParams.set('desktop', flow.desktopId);
            page.searchParams.set('state', flow.desktopState);
        }
        page.hash =
            'handoff' in outcome
                ? new URLSearchParams({ social: outcome.handoff }).toString()
                : 'linked' in outcome
                  ? new URLSearchParams({ 'social-linked': provider.id }).toString()
                  : new URLSearchParams({ 'social-error': outcome.error, provider: provider.id }).toString();
        return page.toString();
    }
    private async finish(
        provider: SocialProvider,
        flow: Flow | null,
        query: URLSearchParams,
        binder: string | undefined
    ): Promise<Outcome> {
        if (!flow || flow.expiresAt <= Date.now()) return { error: 'expired' };
        // Another browser holding this callback URL (a forwarded link, a login-CSRF attempt) has no binder cookie.
        if (!binder || !sameDigest(digest(binder), flow.binder)) {
            await this.db.write(tx => this.denied(tx, provider.id, 'browser'));
            return { error: 'failed' };
        }
        if (query.has('error')) return { error: 'cancelled' };
        const code = query.get('code');
        if (!code || code.length > 2048) return { error: 'failed' };
        let profile: SocialProfile;
        try {
            profile = await provider.profile({
                code,
                verifier: flow.verifier,
                nonce: flow.nonce,
                redirectUri: this.redirectUri(provider.id),
            });
        } catch (error) {
            // The reason names the failed check, never a token, a code or the provider's answer.
            console.warn(
                'Social sign-in failed',
                provider.id,
                error instanceof Error ? `${error.name}: ${error.message}` : 'unknown'
            );
            await this.db.write(tx => this.denied(tx, provider.id, 'provider'));
            return { error: 'failed' };
        }
        const outcome = await this.db.write(tx => this.apply(tx, provider.id, flow, profile));
        if ('error' in outcome) await this.db.write(tx => this.denied(tx, provider.id, outcome.error));
        return outcome;
    }
    /** Refused provider sign-ins are audited like refused passwords, with the provider and the reason only. */
    private async denied(tx: BackendTransaction, provider: BackendSocialProviderId, reason: string): Promise<void> {
        await tx.execute(`INSERT INTO audit_events (at,actor,action,detail) VALUES ($1,$2,$3,$4)`, [
            Date.now(),
            JSON.stringify({ kind: 'system' }),
            'account.login-denied',
            JSON.stringify({ provider, reason }),
        ]);
    }
    /** The account rules, in one write transaction after the provider answered. */
    private async apply(
        tx: BackendTransaction,
        provider: BackendSocialProviderId,
        flow: Flow,
        profile: SocialProfile
    ): Promise<Outcome> {
        const now = Date.now();
        if (flow.expiresAt <= now) return { error: 'expired' };
        const identity = (await tx.one(`SELECT "userId" FROM account_identities WHERE provider=$1 AND subject=$2`, [
            provider,
            profile.subject,
        ])) as { userId: string } | null;
        const touch = async () =>
            await tx.execute(
                `UPDATE account_identities SET email=$1,"lastUsedAt"=$2 WHERE provider=$3 AND subject=$4`,
                [profile.email ?? null, now, provider, profile.subject]
            );
        if (flow.intent === 'link') {
            const userId = flow.userId!;
            const session = await tx.one(
                `SELECT 1 FROM browser_sessions WHERE id=$1 AND "userId"=$2 AND "expiresAt">$3`,
                [flow.sessionId, userId, now]
            );
            if (!session || !(await this.auth.store.isActiveUser(tx, userId))) return { error: 'session_ended' };
            if (identity) {
                if (identity.userId !== userId) return { error: 'identity_taken' };
                await touch();
                return { linked: true };
            }
            if (await tx.one(`SELECT 1 FROM account_identities WHERE provider=$1 AND "userId"=$2`, [provider, userId]))
                return { error: 'already_linked' };
            await tx.execute(`INSERT INTO account_identities VALUES ($1,$2,$3,$4,$5,$6)`, [
                provider,
                profile.subject,
                userId,
                profile.email ?? null,
                now,
                now,
            ]);
            await this.auth.store.audit(tx, this.actor(userId), 'account.identity-linked', null, userId, { provider });
            return { linked: true };
        }
        let userId: string;
        const created = !identity;
        if (identity) {
            if (!(await this.auth.store.isActiveUser(tx, identity.userId))) return { error: 'denied' };
            await touch();
            userId = identity.userId;
        } else {
            // Public servers auto-register on `sign-in` too, so "Continue with Google/GitHub" works for first-time users without a detour through `/signup`.
            if (backendAuthMode(this.config) !== 'public')
                return { error: flow.intent === 'register' ? 'registration_closed' : 'no_account' };
            const email = profile.email;
            if (!email) return { error: 'email_unverified' };
            // Never merged: an address with an account, verified or as its login, stays with that account.
            if (
                (await tx.one(`SELECT 1 FROM account_emails WHERE email=$1`, [email])) ||
                (await tx.one(`SELECT 1 FROM account_passwords WHERE login=$1`, [email]))
            )
                return { error: 'email_taken' };
            userId = crypto.randomUUID();
            await tx.execute(`INSERT INTO users (id,name) VALUES ($1,$2)`, [
                userId,
                profile.name ?? email.split('@')[0]!,
            ]);
            await tx.execute(`INSERT INTO account_emails VALUES ($1,$2,$3)`, [userId, email, now]);
            await tx.execute(`INSERT INTO account_identities VALUES ($1,$2,$3,$4,$5,$6)`, [
                provider,
                profile.subject,
                userId,
                email,
                now,
                now,
            ]);
            await this.auth.store.ensurePersonalOrganization(tx, userId);
            // Pending emailed registrations for the address end: it has an account now.
            await tx.execute(`DELETE FROM email_links WHERE email=$1 AND purpose='register'`, [email]);
            await this.auth.store.audit(tx, this.actor(userId), 'user.created', null, userId, { provider });
            await this.auth.store.audit(tx, this.actor(userId), 'account.email-verified', null, userId, { provider });
            await this.auth.store.audit(tx, this.actor(userId), 'account.identity-linked', null, userId, { provider });
        }
        const handoff = secret();
        const expiresAt = now + SOCIAL_HANDOFF_LIFETIME_MS;
        await tx.execute(`INSERT INTO social_handoffs VALUES ($1,$2,$3,$4)`, [
            digest(handoff),
            userId,
            flow.binder,
            expiresAt,
        ]);
        this.handoffMeta.set(digest(handoff), { provider, created, expiresAt });
        return { handoff };
    }

    /** The page exchanges the callback's code for a session, from the browser that started the round trip. */
    async exchange(origin: string, code: unknown, binder: string | undefined) {
        if (!this.enabled(origin).length) throw new BackendError('not_found');
        if (typeof code !== 'string' || !TOKEN.test(code)) throw new BackendError('invalid');
        const hash = digest(code);
        const meta = this.handoffMeta.get(hash);
        this.handoffMeta.delete(hash);
        return this.db.write(async tx => {
            await this.purge(tx);
            const row = (await tx.one(
                `DELETE FROM social_handoffs WHERE hash=$1 RETURNING "userId",binder,"expiresAt"`,
                [hash]
            )) as { userId: string; binder: string; expiresAt: number } | null;
            if (
                !row ||
                row.expiresAt <= Date.now() ||
                !binder ||
                !sameDigest(digest(binder), row.binder) ||
                !(await this.auth.store.isActiveUser(tx, row.userId))
            )
                throw new BackendError('conflict', 'This sign-in expired. Try again');
            const created =
                meta?.created ??
                !(await tx.one(`SELECT 1 FROM audit_events WHERE action='session.created' AND "userId"=$1 LIMIT 1`, [
                    row.userId,
                ]));
            const session = await this.auth.openSession(tx, row.userId, origin);
            let provider = meta?.provider;
            if (!provider) {
                const latest = (await tx.one(
                    `SELECT provider FROM account_identities WHERE "userId"=$1 ORDER BY COALESCE("lastUsedAt","linkedAt") DESC LIMIT 1`,
                    [row.userId]
                )) as { provider: BackendSocialProviderId } | null;
                provider = latest?.provider;
            }
            return { ...session, provider, created };
        });
    }

    async signIn(tx: BackendTransaction, userId: string): Promise<BackendAccountSignIn> {
        const password = !!(await tx.one(`SELECT 1 FROM account_passwords WHERE "userId"=$1`, [userId]));
        const identities = (await tx.all(
            `SELECT provider,email,"linkedAt","lastUsedAt" FROM account_identities WHERE "userId"=$1 ORDER BY "linkedAt"`,
            [userId]
        )) as BackendAccountSignIn['identities'];
        return {
            password,
            identities: identities.map(row => ({
                ...row,
                linkedAt: databaseNumber(row.linkedAt),
                lastUsedAt: row.lastUsedAt === null ? null : databaseNumber(row.lastUsedAt),
            })),
        };
    }
    /**
     * Disconnects a provider account, but never the last way in: a password or another provider account this backend
     * still offers must remain.
     */
    async unlink(tx: BackendTransaction, origin: string, userId: string, provider: unknown): Promise<{ ok: true }> {
        if (!SOCIAL_PROVIDERS.includes(provider as BackendSocialProviderId)) throw new BackendError('invalid');
        const enabled = this.enabled(origin);
        if (!(await this.auth.store.isActiveUser(tx, userId))) throw new BackendError('unauthorized');
        const others = (
            (await tx.all(`SELECT provider FROM account_identities WHERE "userId"=$1 AND provider<>$2`, [
                userId,
                provider as string,
            ])) as { provider: BackendSocialProviderId }[]
        ).filter(row => enabled.includes(row.provider));
        const password = await tx.one(`SELECT 1 FROM account_passwords WHERE "userId"=$1`, [userId]);
        if (
            !(await tx.one(`SELECT 1 FROM account_identities WHERE "userId"=$1 AND provider=$2`, [
                userId,
                provider as string,
            ]))
        )
            throw new BackendError('not_found');
        if (!password && !others.length)
            throw new BackendError('conflict', 'Keep another way to sign in before you disconnect this account');
        await tx.execute(`DELETE FROM account_identities WHERE "userId"=$1 AND provider=$2`, [
            userId,
            provider as string,
        ]);
        await this.auth.store.audit(tx, this.actor(userId), 'account.identity-unlinked', null, userId, {
            provider,
        });
        return { ok: true as const };
    }
}
