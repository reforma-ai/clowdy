import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

import { hashPassword } from '../src/backend/auth';
import { readBackendPublicAuth } from '../src/backend/publicAuthConfig';
import { startBackend } from '../src/backend/server';
import { GITHUB_ENDPOINTS, GOOGLE_ENDPOINTS } from '../src/backend/socialProviders';
import { BackendStore } from '../src/backend/store';

import type { BackendAuthCapabilities } from '@clowdy/protocol';
import type { BackendMailMessage } from '../src/backend/mail';
import type { BackendPublicAuthConfig } from '../src/backend/publicAuthConfig';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
const temporary = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const fixtureDatabases = new WeakMap<BackendStore, Database>();
const raw = (store: BackendStore) => {
    let db = fixtureDatabases.get(store);
    if (!db) {
        db = new Database(join(store.directory, 'backend.sqlite'));
        fixtureDatabases.set(store, db);
        const opened = db;
        cleanup.push(() => opened.close());
    }
    return db;
};
const PASSWORD = 'a long synthetic password';
const GOOGLE = { clientId: 'google-test-client', clientSecret: 'google-test-secret' };
const GITHUB = { clientId: 'github-test-client', clientSecret: 'github-test-secret' };

interface GooglePerson {
    sub: string;
    email?: string;
    email_verified?: boolean | string;
    name?: string;
    /** Claims that replace what a correct token carries: a foreign audience, issuer or nonce, an old expiry. */
    override?: Record<string, unknown>;
}
interface GitHubPerson {
    id: number;
    login: string;
    name?: string | null;
    emails?: { email: string; primary: boolean; verified: boolean }[];
    scope?: string;
}

/**
 * Stands in for Google and GitHub at their fixed endpoints: it remembers each authorization it granted with the PKCE
 * challenge and nonce of the request, checks the verifier and client at the token step, and signs Google ID tokens with
 * a local key. Nothing leaves the process.
 */
async function fakeProviders() {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' };
    const grants = new Map<
        string,
        { provider: 'google' | 'github'; challenge: string; nonce: string | null; redirect: string; person: unknown }
    >();
    const tokens = new Map<string, GitHubPerson>();
    const requests: string[] = [];
    let counter = 0;
    const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
        const url = String(input);
        requests.push(url);
        if (url === GOOGLE_ENDPOINTS.jwks) return Response.json({ keys: [jwk] });
        const form = new URLSearchParams(typeof init?.body === 'string' ? init.body : '');
        const grant = grants.get(form.get('code') ?? '');
        const verifierMatches =
            !!grant &&
            createHash('sha256')
                .update(form.get('code_verifier') ?? '')
                .digest('base64url') === grant.challenge &&
            form.get('redirect_uri') === grant.redirect;
        if (url === GOOGLE_ENDPOINTS.token) {
            if (
                !verifierMatches ||
                grant!.provider !== 'google' ||
                form.get('client_id') !== GOOGLE.clientId ||
                form.get('client_secret') !== GOOGLE.clientSecret ||
                form.get('grant_type') !== 'authorization_code'
            )
                return Response.json({ error: 'invalid_grant' }, { status: 400 });
            grants.delete(form.get('code')!);
            const { sub, email, email_verified, name, override } = grant!.person as GooglePerson;
            const now = Math.floor(Date.now() / 1000);
            const claims = {
                iss: 'https://accounts.google.com',
                aud: GOOGLE.clientId,
                azp: GOOGLE.clientId,
                sub,
                nonce: grant!.nonce,
                iat: now,
                exp: now + 3600,
                ...(email && { email }),
                ...(email_verified !== undefined && { email_verified }),
                ...(name && { name }),
                ...override,
            };
            const idToken = await new SignJWT(claims)
                .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
                .sign(privateKey);
            return Response.json({ access_token: 'google-access', id_token: idToken, token_type: 'Bearer' });
        }
        if (url === GITHUB_ENDPOINTS.token) {
            if (
                !verifierMatches ||
                grant!.provider !== 'github' ||
                form.get('client_id') !== GITHUB.clientId ||
                form.get('client_secret') !== GITHUB.clientSecret
            )
                return Response.json({ error: 'bad_verification_code' });
            grants.delete(form.get('code')!);
            const person = grant!.person as GitHubPerson;
            const token = `gh-token-${++counter}`;
            tokens.set(token, person);
            return Response.json({ access_token: token, scope: person.scope ?? 'user:email', token_type: 'bearer' });
        }
        const person = tokens.get(new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? '');
        if (url === GITHUB_ENDPOINTS.user && person)
            return Response.json({ id: person.id, login: person.login, name: person.name ?? null });
        if (url === GITHUB_ENDPOINTS.emails && person) return Response.json(person.emails ?? []);
        return new Response('not found', { status: 404 });
    };
    /** The provider's side of the authorization request: the person signs in and the provider issues a code. */
    const grant = (authorization: URL, person: GooglePerson | GitHubPerson) => {
        const provider = authorization.origin === 'https://accounts.google.com' ? 'google' : 'github';
        expect(authorization.searchParams.get('code_challenge_method')).toBe('S256');
        const code = `code-${++counter}`;
        grants.set(code, {
            provider,
            challenge: authorization.searchParams.get('code_challenge')!,
            nonce: authorization.searchParams.get('nonce'),
            redirect: authorization.searchParams.get('redirect_uri')!,
            person,
        });
        return code;
    };
    return { fetch, grant, requests };
}

/** A backend whose public origin is its own loopback address, with both providers configured and optional mail. */
async function backend(
    options: { registration?: boolean; providers?: ('google' | 'github')[]; mail?: BackendMailMessage[] } = {}
) {
    const store = await BackendStore.openSqlite(temporary('backend-social-'));
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const providers = await fakeProviders();
    const social: BackendPublicAuthConfig['social'] = {};
    for (const id of options.providers ?? ['google', 'github']) social[id] = id === 'google' ? GOOGLE : GITHUB;
    const config: BackendPublicAuthConfig = { registration: options.registration ?? true, social };
    const server = startBackend(store, {
        web: { respond: () => undefined },
        publicAuth: {
            config,
            social: { fetch: providers.fetch },
            ...(options.mail && { mailer: { send: async message => void options.mail!.push(message) } }),
        },
    });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    config.publicOrigin = origin;

    /** One browser: its session cookie, proof and CSRF token, and the social binder cookie. */
    const browser = () => {
        const jar: { session?: string; binder?: string; proof?: string; csrf?: string } = {};
        const cookie = () => [jar.session, jar.binder].filter(Boolean).join('; ');
        const call = async (path: string, body?: unknown, at = origin) => {
            const response = await fetch(at + path, {
                method: body === undefined ? 'GET' : 'POST',
                headers: {
                    origin: at,
                    ...(body !== undefined && { 'content-type': 'application/json' }),
                    ...(cookie() && { cookie: cookie() }),
                    ...(jar.proof && { 'x-clowdy-proof': jar.proof }),
                    ...(jar.csrf && { 'x-clowdy-csrf': jar.csrf }),
                },
                ...(body !== undefined && { body: JSON.stringify(body) }),
            });
            for (const set of response.headers.getSetCookie()) {
                const pair = set.split(';')[0]!;
                const expired = /Max-Age=0/.test(set);
                if (pair.startsWith('clowdy_social_')) jar.binder = expired ? undefined : pair;
                else if (pair.startsWith('clowdy_')) jar.session = expired ? undefined : pair;
            }
            return { status: response.status, body: (await response.json()) as Record<string, unknown>, response };
        };
        const keep = (body: Record<string, unknown>) => {
            jar.proof = body.proof as string;
            jar.csrf = body.csrf as string;
        };
        const signIn = async (login: string, password = PASSWORD) => {
            const result = await call('/auth/login', { login, password });
            if (result.status === 200) keep(result.body);
            return result;
        };
        /** The provider sends this browser back to the callback, as a cross-site top-level navigation. */
        const callback = async (provider: string, query: Record<string, string>) => {
            const response = await fetch(
                `${origin}/auth/social/${provider}/callback?${new URLSearchParams(query).toString()}`,
                {
                    redirect: 'manual',
                    headers: { 'sec-fetch-site': 'cross-site', ...(jar.binder && { cookie: jar.binder }) },
                }
            );
            expect(response.status).toBe(303);
            expect(response.headers.get('cache-control')).toBe('no-store');
            expect(response.headers.get('referrer-policy')).toBe('no-referrer');
            expect(response.headers.get('set-cookie')).toBeNull();
            return new URL(response.headers.get('location')!);
        };
        /** Starts a round trip, lets the person sign in at the provider, and follows the callback. */
        const roundTrip = async (
            provider: 'google' | 'github',
            intent: string,
            person: GooglePerson | GitHubPerson,
            extra: Record<string, unknown> = {}
        ) => {
            const started = await call('/auth/social/start', { provider, intent, ...extra });
            expect(started.status).toBe(200);
            const authorization = new URL(started.body.url as string);
            const state = authorization.searchParams.get('state')!;
            const code = providers.grant(authorization, person);
            const page = await callback(provider, { code, state });
            return { page, state, code, authorization, fragment: new URLSearchParams(page.hash.slice(1)) };
        };
        const exchange = async (code: string) => {
            const result = await call('/auth/social/exchange', { code });
            if (result.status === 200) keep(result.body);
            return result;
        };
        return { jar, call, signIn, callback, roundTrip, exchange };
    };
    /** An existing password account with a verified address, as an emailed registration leaves it. */
    const passwordAccount = async (name: string, email: string) => {
        const userId = crypto.randomUUID();
        raw(store).run('INSERT INTO users (id,name) VALUES (?,?)', [userId, name]);
        raw(store).run('INSERT INTO account_passwords VALUES (?,?,?)', [userId, email, await hashPassword(PASSWORD)]);
        raw(store).run('INSERT INTO account_emails VALUES (?,?,?)', [userId, email, Date.now()]);
        return userId;
    };
    return { store, local, config, origin, port: server.port, browser, passwordAccount, providers };
}
const identities = (store: BackendStore) =>
    raw(store).query('SELECT provider,subject,userId FROM account_identities ORDER BY provider').all();

// Break: turn a provider on from half a configuration, read a secret from the environment, or require mail for
// social-only signup.
test('provider configuration fails closed and social-only signup needs no mail', () => {
    const dir = temporary('backend-social-config-');
    const secretFile = join(dir, 'google-secret');
    writeFileSync(secretFile, 'synthetic-google-secret\n');
    const emptyFile = join(dir, 'empty');
    writeFileSync(emptyFile, '\n');
    const base = { CLOWDY_BACKEND_PUBLIC_URL: 'https://clowdy.example.com' };
    const google = { CLOWDY_BACKEND_GOOGLE_CLIENT_ID: 'id.apps', CLOWDY_BACKEND_GOOGLE_CLIENT_SECRET_FILE: secretFile };
    const read = (env: Record<string, string>, web = true) => readBackendPublicAuth(env, { web });
    expect(read({ ...base, ...google, CLOWDY_BACKEND_PUBLIC_SIGNUP: '1' })).toEqual({
        publicOrigin: 'https://clowdy.example.com',
        mode: 'public',
        registration: true,
        social: { google: { clientId: 'id.apps', clientSecret: 'synthetic-google-secret' } },
    });
    expect(read({ ...base, ...google })).toMatchObject({ registration: false, social: { google: {} } });
    expect(() => read({ ...base, CLOWDY_BACKEND_GOOGLE_CLIENT_ID: 'id.apps' })).toThrow(/go together/);
    expect(() => read({ ...base, CLOWDY_BACKEND_GITHUB_CLIENT_SECRET_FILE: secretFile })).toThrow(/go together/);
    expect(() => read({ ...base, ...google, CLOWDY_BACKEND_GOOGLE_CLIENT_SECRET: 'inline' })).toThrow(/SECRET_FILE/);
    expect(() => read({ ...base, ...google, CLOWDY_BACKEND_GOOGLE_CLIENT_SECRET_FILE: emptyFile })).toThrow(/empty/);
    expect(() => read({ ...base, ...google, CLOWDY_BACKEND_GOOGLE_CLIENT_ID: 'has space' })).toThrow(/not valid/);
    expect(() => read(google)).toThrow(/needs CLOWDY_BACKEND_PUBLIC_URL/);
    expect(() => read({ ...base, ...google }, false)).toThrow(/web pages/);
    expect(() => read({ ...base, CLOWDY_BACKEND_PUBLIC_SIGNUP: '1' })).toThrow(/MAIL or a social sign-in provider/);
});

// Break: offer providers away from the public origin, list unconfigured ones, or keep Organizations closed to
// social-only signup.
test('capabilities list configured providers only at the public origin', async () => {
    const { browser, origin, port } = await backend({ providers: ['github'] });
    const page = browser();
    expect((await page.call('/auth/capabilities')).body as unknown as BackendAuthCapabilities).toMatchObject({
        publicOrigin: origin,
        registration: false,
        passwordRecovery: false,
        organizationCreation: true,
        providers: ['github'],
        socialRegistration: true,
    });
    const other = `http://localhost:${port}`;
    expect((await page.call('/auth/capabilities', undefined, other)).body).toMatchObject({
        providers: [],
        socialRegistration: false,
        organizationCreation: false,
    });
    expect((await page.call('/auth/social/start', { provider: 'github', intent: 'sign-in' }, other)).status).toBe(404);
    expect((await page.call('/auth/social/start', { provider: 'google', intent: 'sign-in' })).status).toBe(404);
    expect((await page.call('/auth/social/start', { provider: 'github', intent: 'other' })).status).toBe(400);
    expect((await page.call('/auth/social/start', { provider: 'github', intent: 'sign-in', x: 1 })).status).toBe(400);
    const closed = await backend({ registration: false });
    const visitor = closed.browser();
    expect((await visitor.call('/auth/capabilities')).body).toMatchObject({
        providers: ['google', 'github'],
        socialRegistration: false,
        organizationCreation: false,
    });
    expect((await visitor.call('/auth/social/start', { provider: 'google', intent: 'register' })).status).toBe(404);
    // Cross-origin starts stay refused before any route.
    const foreign = await fetch(`${origin}/auth/social/start`, {
        method: 'POST',
        headers: { origin: 'https://evil.invalid', 'content-type': 'application/json' },
        body: JSON.stringify({ provider: 'github', intent: 'sign-in' }),
    });
    expect(foreign.status).toBe(403);
});

// Break: create an account from an unverified address, sign in by email match, set a session on the callback, or let a
// handoff code work twice or in another browser.
test('Google registers a verified account, signs it in again and creates only its own Organization', async () => {
    const { browser, store, local, origin, providers } = await backend();
    const page = browser();
    const ada = { sub: 'google-sub-ada', email: 'Ada@Example.com', email_verified: true, name: 'Ada Lovelace' };
    const first = await page.roundTrip('google', 'register', ada);
    expect(first.authorization.searchParams.get('scope')).toBe('openid email profile');
    expect(first.authorization.searchParams.get('redirect_uri')).toBe(`${origin}/auth/social/google/callback`);
    expect(first.authorization.searchParams.get('nonce')).toBeTruthy();
    expect(first.page.origin + first.page.pathname).toBe(`${origin}/login`);
    const code = first.fragment.get('social')!;
    expect(code).toBeTruthy();
    // The callback URL replayed: the state is spent.
    const replay = await page.callback('google', { code: first.code, state: first.state });
    expect(new URLSearchParams(replay.hash.slice(1)).get('social-error')).toBe('expired');

    // Another browser holding the handoff code gets nothing, and does not spend it for the right one.
    expect((await browser().exchange(code)).status).toBe(409);
    expect((await page.exchange(code)).status).toBe(200);
    expect((await page.exchange(code)).status).toBe(409);
    const again = await page.roundTrip('google', 'sign-in', { ...ada, email: 'changed@example.com' });
    const exchanged = await page.exchange(again.fragment.get('social')!);
    expect(exchanged.status).toBe(200);
    expect(exchanged.body).toMatchObject({ backendId: store.backendId, csrf: expect.any(String) });
    expect(page.jar.binder).toBeUndefined();
    expect((await page.exchange(again.fragment.get('social')!)).status).toBe(409);

    const account = (await page.call('/auth/account')).body;
    // A provider email change is not synced into the verified address.
    expect(account).toMatchObject({ name: 'Ada Lovelace', login: null, email: 'ada@example.com' });
    expect((await page.call('/auth/social/identities')).body).toEqual({
        password: false,
        identities: [
            {
                provider: 'google',
                email: 'changed@example.com',
                linkedAt: expect.any(Number),
                lastUsedAt: expect.any(Number),
            },
        ],
    });
    const directory = (await page.call('/auth/directory')).body;
    expect(directory).toMatchObject({
        personalOrganizationId: expect.any(String),
        account: { email: 'ada@example.com' },
        organizations: [{ id: directory.personalOrganizationId, name: 'Personal' }],
        spaces: [],
    });
    expect((await page.call('/auth/directory')).body).toEqual(directory);
    expect(await store.db.read(tx => store.access.membership(tx, local.team.id, account.id as string))).toBeNull();
    const created = await page.call('/auth/organizations', { name: 'Ada Labs' });
    expect(created.status).toBe(200);
    expect(
        await store.db.read(tx => store.access.membership(tx, created.body.id as string, account.id as string))
    ).toMatchObject({ role: 'admin' });
    // Registering again with the same provider account only signs in.
    const twice = await page.roundTrip('google', 'register', ada);
    expect(twice.fragment.get('social')).toBeTruthy();
    expect(raw(store).query('SELECT count(*) AS n FROM account_identities').get()).toEqual({ n: 1 });
    // Only the fixed provider endpoints were called.
    expect(new Set(providers.requests)).toEqual(new Set([GOOGLE_ENDPOINTS.token, GOOGLE_ENDPOINTS.jwks]));
});

// Break: accept an ID token for another client, issuer or round trip, an expired one, or register without a verified
// email; or accept a callback in a browser that did not start it.
test('Google callbacks are verified before any account rule applies', async () => {
    const { browser, store, providers } = await backend();
    const page = browser();
    const person = { sub: 'google-sub-bob', email: 'bob@example.com', email_verified: true };
    const errorOf = async (intent: string, who: GooglePerson) =>
        (await page.roundTrip('google', intent, who)).fragment.get('social-error');
    expect(await errorOf('register', { ...person, override: { aud: 'someone-else' } })).toBe('failed');
    expect(await errorOf('register', { ...person, override: { iss: 'https://evil.invalid' } })).toBe('failed');
    expect(await errorOf('register', { ...person, override: { nonce: 'other-nonce' } })).toBe('failed');
    expect(await errorOf('register', { ...person, override: { azp: 'someone-else' } })).toBe('failed');
    const past = Math.floor(Date.now() / 1000) - 7200;
    expect(await errorOf('register', { ...person, override: { iat: past, exp: past + 60 } })).toBe('failed');
    expect(await errorOf('register', { ...person, email_verified: false })).toBe('email_unverified');
    expect(await errorOf('register', { ...person, email_verified: 'false' })).toBe('email_unverified');
    expect(await errorOf('sign-in', { ...person, email_verified: false })).toBe('email_unverified');
    expect(
        raw(store)
            .query(`SELECT count(*) AS n FROM users WHERE id NOT IN (SELECT "userId" FROM organization_service_users)`)
            .get()
    ).toEqual({
        n: 1,
    });

    // Closed servers do not auto-register on sign-in, while existing linked accounts can still sign in.
    const closed = await backend({ registration: false });
    expect((await closed.browser().roundTrip('google', 'sign-in', person)).fragment.get('social-error')).toBe(
        'no_account'
    );

    // The person declined at the provider.
    const started = await page.call('/auth/social/start', { provider: 'google', intent: 'register' });
    const state = new URL(started.body.url as string).searchParams.get('state')!;
    const declined = await page.callback('google', { error: 'access_denied', state });
    expect(Object.fromEntries(new URLSearchParams(declined.hash.slice(1)))).toEqual({
        'social-error': 'cancelled',
        provider: 'google',
    });
    // A forged or unknown state, and a callback that reaches a browser without the binder cookie (login CSRF).
    const unknown = await page.callback('google', { code: 'x', state: 'A'.repeat(43) });
    expect(new URLSearchParams(unknown.hash.slice(1)).get('social-error')).toBe('expired');
    const victim = browser();
    const attacker = await page.call('/auth/social/start', { provider: 'google', intent: 'register' });
    const authorization = new URL(attacker.body.url as string);
    const carried = await victim.callback('google', {
        code: providers.grant(authorization, person),
        state: authorization.searchParams.get('state')!,
    });
    expect(new URLSearchParams(carried.hash.slice(1)).get('social-error')).toBe('failed');
    expect(raw(store).query('SELECT count(*) AS n FROM account_identities').get()).toEqual({ n: 0 });
    expect(raw(store).query('SELECT count(*) AS n FROM social_handoffs').get()).toEqual({ n: 0 });
});

// Break: merge into an account that owns the address, link an identity to two accounts, or link without the session.
test('no account is merged by email; linking needs the signed-in account', async () => {
    const { browser, store, passwordAccount, providers } = await backend();
    const adaId = await passwordAccount('Ada', 'ada@example.com');
    const bobId = await passwordAccount('Bob', 'bob@example.com');
    const visitor = browser();
    const google = { sub: 'google-sub-ada', email: 'ada@example.com', email_verified: true };
    expect((await visitor.roundTrip('google', 'register', google)).fragment.get('social-error')).toBe('email_taken');
    expect((await visitor.roundTrip('google', 'sign-in', google)).fragment.get('social-error')).toBe('email_taken');
    expect(identities(store)).toEqual([]);

    // Linking needs a session and its CSRF token.
    expect((await visitor.call('/auth/social/start', { provider: 'google', intent: 'link' })).status).toBe(401);
    const ada = browser();
    expect((await ada.signIn('ada@example.com')).status).toBe(200);
    const csrf = ada.jar.csrf;
    ada.jar.csrf = undefined;
    expect((await ada.call('/auth/social/start', { provider: 'google', intent: 'link' })).status).toBe(403);
    ada.jar.csrf = csrf;
    const desktop = { id: crypto.randomUUID(), state: 'S'.repeat(43) };
    expect((await ada.call('/auth/social/start', { provider: 'google', intent: 'link', desktop })).status).toBe(400);
    const linked = await ada.roundTrip('google', 'link', google);
    expect(Object.fromEntries(linked.fragment)).toEqual({ 'social-linked': 'google' });
    expect(identities(store)).toEqual([{ provider: 'google', subject: 'google-sub-ada', userId: adaId }]);
    // Linking the same provider account again is fine; another Google account for Ada is refused.
    expect(Object.fromEntries((await ada.roundTrip('google', 'link', google)).fragment)).toEqual({
        'social-linked': 'google',
    });
    expect(
        (await ada.roundTrip('google', 'link', { ...google, sub: 'google-sub-other' })).fragment.get('social-error')
    ).toBe('already_linked');

    // Bob cannot take Ada's provider account.
    const bob = browser();
    await bob.signIn('bob@example.com');
    expect((await bob.roundTrip('google', 'link', google)).fragment.get('social-error')).toBe('identity_taken');
    // A link whose session ended meanwhile attaches nothing.
    const started = await bob.call('/auth/social/start', { provider: 'github', intent: 'link' });
    const authorization = new URL(started.body.url as string);
    const code = providers.grant(authorization, { id: 42, login: 'bob', emails: [] });
    expect((await bob.call('/auth/logout', {})).status).toBe(200);
    const ended = await bob.callback('github', { code, state: authorization.searchParams.get('state')! });
    expect(new URLSearchParams(ended.hash.slice(1)).get('social-error')).toBe('session_ended');
    expect(identities(store)).toEqual([{ provider: 'google', subject: 'google-sub-ada', userId: adaId }]);

    // Ada now signs in with Google, into her own account.
    const later = browser();
    const signedIn = await later.roundTrip('google', 'sign-in', google);
    expect((await later.exchange(signedIn.fragment.get('social')!)).body).toMatchObject({ userId: adaId });
    expect(bobId).not.toBe(adaId);
});

// Break: trust an unverified or secondary GitHub address, a narrowed scope, or the login instead of the numeric id.
test('GitHub registers from the primary verified email and signs in by numeric id', async () => {
    const { browser, store, origin } = await backend();
    const page = browser();
    const unverified = {
        id: 7,
        login: 'grace',
        emails: [
            { email: 'grace@example.com', primary: true, verified: false },
            { email: 'other@example.com', primary: false, verified: true },
        ],
    };
    expect((await page.roundTrip('github', 'register', unverified)).fragment.get('social-error')).toBe(
        'email_unverified'
    );
    const narrowed = { ...unverified, emails: [{ email: 'grace@example.com', primary: true, verified: true }] };
    expect((await page.roundTrip('github', 'register', { ...narrowed, scope: '' })).fragment.get('social-error')).toBe(
        'email_unverified'
    );
    const created = await page.roundTrip('github', 'register', { ...narrowed, name: 'Grace Hopper' });
    expect(created.authorization.searchParams.get('scope')).toBe('user:email');
    expect(created.authorization.searchParams.get('nonce')).toBeNull();
    const session = await page.exchange(created.fragment.get('social')!);
    expect(session.status).toBe(200);
    expect((await page.call('/auth/account')).body).toMatchObject({ name: 'Grace Hopper', email: 'grace@example.com' });
    // A renamed GitHub login is the same account; the id decides.
    const renamed = await browser().roundTrip('github', 'sign-in', { id: 7, login: 'grace-renamed', scope: '' });
    expect(renamed.fragment.get('social')).toBeTruthy();
    expect(identities(store)).toEqual([{ provider: 'github', subject: '7', userId: session.body.userId }]);
    // A Desktop sign-in via `sign-in` auto-registers when public social registration is open.
    const githubDesktop = await fetch(`${origin}/auth/desktop/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': '1' },
        body: JSON.stringify({ state: 'G'.repeat(43) }),
    }).then(response => response.json() as Promise<{ id: string }>);
    const githubPage = browser();
    const githubBack = await githubPage.roundTrip(
        'github',
        'sign-in',
        { id: 88, login: 'sam', name: 'Sam', emails: [{ email: 'sam@example.com', primary: true, verified: true }] },
        { desktop: { id: githubDesktop.id, state: 'G'.repeat(43) } }
    );
    expect(githubBack.page.searchParams.get('desktop')).toBe(githubDesktop.id);
    const githubSession = await githubPage.exchange(githubBack.fragment.get('social')!);
    expect(githubSession.status).toBe(200);
    expect((await githubPage.call('/auth/account')).body).toMatchObject({ name: 'Sam', email: 'sam@example.com' });

    // A GitHub token exchange the provider refuses ends as a failure.
    const refused = await page.call('/auth/social/start', { provider: 'github', intent: 'sign-in' });
    const state = new URL(refused.body.url as string).searchParams.get('state')!;
    const failed = await page.callback('github', { code: 'not-a-code', state });
    expect(new URLSearchParams(failed.hash.slice(1)).get('social-error')).toBe('failed');
});

// Break: approve a Desktop sign-in through the provider alone, lose the Desktop request on the way, or sign in a
// disabled account.
test('a Desktop sign-in comes back to its consent and disabled accounts stay out', async () => {
    const { browser, store, origin } = await backend();
    const desktop = await fetch(`${origin}/auth/desktop/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': '1' },
        body: JSON.stringify({ state: 'D'.repeat(43) }),
    }).then(response => response.json() as Promise<{ id: string; pollSecret: string; verificationCode: string }>);
    const page = browser();
    const person = { sub: 'google-sub-dan', email: 'dan@example.com', email_verified: true };
    const back = await page.roundTrip('google', 'register', person, {
        desktop: { id: desktop.id, state: 'D'.repeat(43) },
    });
    expect(back.page.searchParams.get('desktop')).toBe(desktop.id);
    expect(back.page.searchParams.get('state')).toBe('D'.repeat(43));
    const session = await page.exchange(back.fragment.get('social')!);
    expect(session.status).toBe(200);
    const poll = () =>
        fetch(`${origin}/auth/desktop/poll`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': '1' },
            body: JSON.stringify({ id: desktop.id, pollSecret: desktop.pollSecret, state: 'D'.repeat(43) }),
        }).then(response => response.json() as Promise<{ status: string }>);
    // Signing in with the provider approves nothing: the Desktop waits for the typed code and consent.
    expect((await poll()).status).toBe('pending');
    const approved = await page.call('/auth/desktop/authorize', {
        id: desktop.id,
        state: 'D'.repeat(43),
        consent: true,
        code: desktop.verificationCode,
    });
    expect(approved.status).toBe(200);
    expect((await poll()).status).toBe('complete');
    for (const bad of [{ id: 'nope', state: 'D'.repeat(43) }, { id: desktop.id, state: 'short' }, 'x'])
        expect(
            (await page.call('/auth/social/start', { provider: 'google', intent: 'sign-in', desktop: bad })).status
        ).toBe(400);

    raw(store).run('UPDATE users SET disabledAt=? WHERE id=?', [Date.now(), session.body.userId as string]);
    expect((await browser().roundTrip('google', 'sign-in', person)).fragment.get('social-error')).toBe('denied');
    // A handoff issued before the account was disabled no longer opens a session.
    raw(store).run('UPDATE users SET disabledAt=NULL WHERE id=?', [session.body.userId as string]);
    const fresh = browser();
    const pending = await fresh.roundTrip('google', 'sign-in', person);
    raw(store).run('UPDATE users SET disabledAt=? WHERE id=?', [Date.now(), session.body.userId as string]);
    expect((await fresh.exchange(pending.fragment.get('social')!)).status).toBe(409);
});

// Break: disconnect the last way into an account, or count a provider the backend no longer offers.
test('unlinking keeps at least one way to sign in', async () => {
    const { browser, store, config, passwordAccount } = await backend();
    const page = browser();
    const google = { sub: 'google-sub-eve', email: 'eve@example.com', email_verified: true };
    const registered = await page.roundTrip('google', 'register', google);
    await page.exchange(registered.fragment.get('social')!);
    expect((await page.call('/auth/social/unlink', { provider: 'google' })).status).toBe(409);
    expect((await page.call('/auth/social/unlink', { provider: 'github' })).status).toBe(404);
    expect((await page.call('/auth/social/unlink', { provider: 'apple' })).status).toBe(400);
    expect((await page.roundTrip('github', 'link', { id: 99, login: 'eve' })).fragment.get('social-linked')).toBe(
        'github'
    );
    // A provider this backend no longer offers is not a way in.
    const github = config.social!.github;
    delete config.social!.github;
    // The configuration is read when a request arrives, so the removed provider counts as gone at once.
    expect((await page.call('/auth/social/unlink', { provider: 'google' })).status).toBe(409);
    config.social!.github = github;
    expect((await page.call('/auth/social/unlink', { provider: 'google' })).status).toBe(200);
    expect((await page.call('/auth/social/identities')).body).toMatchObject({
        password: false,
        identities: [{ provider: 'github' }],
    });
    expect((await page.call('/auth/social/unlink', { provider: 'github' })).status).toBe(409);
    // A password account may disconnect its only provider account.
    const zoeId = await passwordAccount('Zoe', 'zoe@example.com');
    const zoe = browser();
    await zoe.signIn('zoe@example.com');
    await zoe.roundTrip('google', 'link', { sub: 'google-sub-zoe', email: 'zoe@example.com', email_verified: true });
    expect((await zoe.call('/auth/social/unlink', { provider: 'google' })).status).toBe(200);
    expect(raw(store).query('SELECT count(*) AS n FROM account_identities WHERE userId=?').get(zoeId)).toEqual({
        n: 0,
    });
    expect(
        raw(store).query("SELECT count(*) AS n FROM audit_events WHERE action='account.identity-unlinked'").get()
    ).toEqual({ n: 2 });
});

// Break: leave a sign-in handoff usable after signing out everywhere.
test('signing out everywhere ends pending handoffs', async () => {
    const { browser, passwordAccount } = await backend();
    await passwordAccount('Ann', 'ann@example.com');
    const page = browser();
    await page.signIn('ann@example.com');
    const google = { sub: 'google-sub-ann', email: 'ann@example.com', email_verified: true };
    await page.roundTrip('google', 'link', google);
    const other = browser();
    const pending = await other.roundTrip('google', 'sign-in', google);
    expect((await page.call('/auth/revoke-all', {})).status).toBe(200);
    expect((await other.exchange(pending.fragment.get('social')!)).status).toBe(409);
});

// Break: let an older round trip finish after a newer one replaced its binder, flood starts from one peer, or refuse a
// provider sign-in without an audit record.
test('a newer round trip replaces the older one, starts are limited per peer, refusals are audited', async () => {
    const { browser, store, providers } = await backend();
    const page = browser();
    const person = { sub: 'google-sub-kim', email: 'kim@example.com', email_verified: true };
    const older = await page.call('/auth/social/start', { provider: 'google', intent: 'register' });
    const olderUrl = new URL(older.body.url as string);
    await page.call('/auth/social/start', { provider: 'google', intent: 'register' });
    const stale = await page.callback('google', {
        code: providers.grant(olderUrl, person),
        state: olderUrl.searchParams.get('state')!,
    });
    expect(new URLSearchParams(stale.hash.slice(1)).get('social-error')).toBe('failed');
    expect(
        (await page.roundTrip('google', 'sign-in', { ...person, email_verified: false })).fragment.get('social-error')
    ).toBe('email_unverified');
    expect(
        raw(store)
            .query("SELECT detail FROM audit_events WHERE action='account.login-denied' ORDER BY seq")
            .all()
            .map(row => JSON.parse((row as { detail: string }).detail))
    ).toEqual([
        { provider: 'google', reason: 'browser' },
        { provider: 'google', reason: 'email_unverified' },
    ]);
    let status = 200;
    for (let i = 0; i < 40 && status === 200; i++)
        status = (await page.call('/auth/social/start', { provider: 'github', intent: 'sign-in' })).status;
    expect(status).toBe(429);
});

// Break: notify on first-time social auto-registration, or omit the alert on returning social sign-in.
test('returning social sign-ins send a new-login email while first-time auto-registration does not', async () => {
    const mail: BackendMailMessage[] = [];
    const { browser, origin } = await backend({ mail });
    const page = browser();
    const person = { sub: 'google-sub-alert', email: 'social-alert@example.com', email_verified: true, name: 'Ada' };

    const first = await page.roundTrip('google', 'sign-in', person);
    expect((await page.exchange(first.fragment.get('social')!)).status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(mail).toHaveLength(0);

    const second = await page.roundTrip('google', 'sign-in', person);
    expect((await page.exchange(second.fragment.get('social')!)).status).toBe(200);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toBe('social-alert@example.com');
    expect(mail[0]!.subject).toBe('New sign-in to your Clowdy account');
    expect(mail[0]!.text).toContain('Google');
    expect(mail[0]!.text).toContain(`${origin}/account`);
    expect(mail[0]!.html).toContain(`href="${origin}/account"`);
});
