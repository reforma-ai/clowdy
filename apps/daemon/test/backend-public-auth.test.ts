import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { BackendInvitations } from '../src/backend/invitations';
import { createBackendMailer } from '../src/backend/mail';
import { OWN_ORGANIZATION_LIMIT } from '../src/backend/publicAccounts';
import { readBackendPublicAuth } from '../src/backend/publicAuthConfig';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';

import type { BackendAuthCapabilities, BackendAuthMode } from '@clowdy/protocol';
import type { BackendMailMessage } from '../src/backend/mail';
import type { BackendPublicAuthConfig } from '../src/backend/publicAuthConfig';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const db of rawDatabases.values()) db.close();
    rawDatabases.clear();
    for (const close of cleanup.splice(0).reverse()) await close();
});
const temporary = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
};
const PASSWORD = 'a long synthetic password';

/**
 * Every public-account mail keeps its plain text and carries the HTML letter: each link and code of the text appears in
 * the HTML, escaped, beside the inline icon, and the HTML loads nothing from another server.
 */
function expectLetter(message: BackendMailMessage) {
    const html = message.html ?? '';
    expect(html).toStartWith('<!DOCTYPE html>');
    expect(html).toContain('src="cid:logo@clowdy"');
    for (const url of message.text.match(/https?:\/\/\S+/g) ?? [])
        expect(html).toContain(`href="${url.replace(/[.,]$/, '').replaceAll('&', '&amp;')}"`);
    const code = /code is (\d{6})/.exec(message.text)?.[1];
    if (code) expect(html).toContain(`>${code}</p>`);
    expect(html).not.toMatch(/src="https?:|<link |@import|url\(/);
    expect(html.toLowerCase()).not.toContain('reforma');
}
/** A backend with web pages whose public origin is its own loopback address, and a mailer that keeps what it was given. */
async function backend(options: { registration?: boolean; mail?: boolean; mode?: BackendAuthMode } = {}) {
    const store = await BackendStore.openSqlite(temporary('backend-public-'));
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const mail: BackendMailMessage[] = [];
    // A failure inside the mailer would only be logged by the backend, so the letters are checked after the test.
    cleanup.push(() => {
        for (const message of mail) expectLetter(message);
    });
    const config: BackendPublicAuthConfig = { registration: options.registration ?? true, mode: options.mode };
    const server = startBackend(store, {
        web: { respond: () => undefined },
        publicAuth: {
            config,
            ...(options.mail !== false && { mailer: { send: async message => void mail.push(message) } }),
        },
    });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    config.publicOrigin = origin;
    const jar: { cookie?: string; proof?: string; csrf?: string } = {};
    const call = async (path: string, body?: unknown, at = origin) => {
        const response = await fetch(at + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                origin: at,
                ...(body !== undefined && { 'content-type': 'application/json' }),
                ...(jar.cookie && { cookie: jar.cookie }),
                ...(jar.proof && { 'x-clowdy-proof': jar.proof }),
                ...(jar.csrf && { 'x-clowdy-csrf': jar.csrf }),
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
        return { status: response.status, body: (await response.json()) as Record<string, unknown>, response };
    };
    const signIn = async (login: string, password = PASSWORD) => {
        jar.cookie = jar.proof = jar.csrf = undefined;
        const result = await call('/auth/login', { login, password });
        if (result.status === 200) {
            jar.cookie = result.response.headers.get('set-cookie')!.split(';')[0];
            jar.proof = result.body.proof as string;
            jar.csrf = result.body.csrf as string;
        }
        return result;
    };
    return { store, local, auth, mail, config, origin, server, call, signIn, jar, port: server.port };
}
/** Waits for queued mail: delivery runs after the answer by design. */
const flush = () => new Promise(resolve => setTimeout(resolve, 20));
const tokenIn = (message: BackendMailMessage | undefined, purpose: string) =>
    new RegExp(`#${purpose}=([A-Za-z0-9_-]+)`).exec(message?.text ?? '')?.[1];

// Break: turn a flow on without explicit configuration or accept partial settings.
test('configuration fails closed on incomplete settings', async () => {
    const smtp = {
        CLOWDY_BACKEND_PUBLIC_URL: 'https://clowdy.example.com',
        CLOWDY_BACKEND_MAIL: 'smtp',
        CLOWDY_BACKEND_MAIL_FROM: 'Clowdy <no-reply@clowdy.example.com>',
        CLOWDY_BACKEND_SMTP_HOST: 'smtp.example.com',
    };
    const read = (env: Record<string, string>, web = true) => readBackendPublicAuth(env, { web });
    expect(read({})).toEqual({ mode: 'closed', registration: false });
    expect(read({ ...smtp, CLOWDY_BACKEND_PUBLIC_SIGNUP: '1' })).toEqual({
        publicOrigin: 'https://clowdy.example.com',
        mode: 'public',
        registration: true,
        mail: {
            from: 'Clowdy <no-reply@clowdy.example.com>',
            development: false,
            transport: { kind: 'smtp', host: 'smtp.example.com', port: 587, tls: 'starttls' },
        },
    });
    await expect(
        (async () =>
            read({ CLOWDY_BACKEND_PUBLIC_SIGNUP: '1', CLOWDY_BACKEND_PUBLIC_URL: smtp.CLOWDY_BACKEND_PUBLIC_URL }))()
    ).rejects.toThrow(/needs CLOWDY_BACKEND_MAIL/);
    await expect((async () => read({ ...smtp, CLOWDY_BACKEND_PUBLIC_SIGNUP: '1' }, false))()).rejects.toThrow(
        /web pages/
    );
    await expect((async () => read({ ...smtp, CLOWDY_BACKEND_PUBLIC_SIGNUP: 'yes' }))()).rejects.toThrow(
        /must be 1 or 0/
    );
    await expect((async () => read({ ...smtp, CLOWDY_BACKEND_PUBLIC_URL: '' }))()).rejects.toThrow(
        /needs CLOWDY_BACKEND_PUBLIC_URL/
    );
    for (const url of [
        'http://clowdy.example.com',
        'https://clowdy.example.com/app',
        'https://clowdy.example.com/?a=1',
        'https://user@clowdy.example.com',
        'http://127.0.0.1:8080',
    ])
        await expect((async () => read({ ...smtp, CLOWDY_BACKEND_PUBLIC_URL: url }))()).rejects.toThrow(/PUBLIC_URL/);
    await expect((async () => read({ ...smtp, CLOWDY_BACKEND_SMTP_TLS: 'none' }))()).rejects.toThrow(/development/);
    await expect(
        (async () => read({ ...smtp, CLOWDY_BACKEND_MAIL: 'file', CLOWDY_BACKEND_MAIL_DIR: '/tmp/mail' }))()
    ).rejects.toThrow(/development only/);
    await expect((async () => read({ ...smtp, CLOWDY_BACKEND_MAIL_FROM: 'a@b.c\r\nBcc: x@y.z' }))()).rejects.toThrow(
        /MAIL_FROM/
    );
    await expect((async () => read({ ...smtp, CLOWDY_BACKEND_SMTP_USER: 'clowdy' }))()).rejects.toThrow(/go together/);
    const secret = join(temporary('backend-public-secret-'), 'password');
    writeFileSync(secret, 'synthetic-smtp-password\n');
    expect(
        read({ ...smtp, CLOWDY_BACKEND_SMTP_USER: 'clowdy', CLOWDY_BACKEND_SMTP_PASSWORD_FILE: secret }).mail?.transport
    ).toMatchObject({ auth: { user: 'clowdy', password: 'synthetic-smtp-password' } });
    // Development mode is explicit, and only it allows plain loopback links, an unencrypted capture or the file mailer.
    expect(
        read({
            CLOWDY_BACKEND_PUBLIC_URL: 'http://127.0.0.1:8080',
            CLOWDY_BACKEND_MAIL: 'file',
            CLOWDY_BACKEND_MAIL_DEVELOPMENT: '1',
            CLOWDY_BACKEND_MAIL_FROM: 'dev@clowdy.localtest.me',
            CLOWDY_BACKEND_MAIL_DIR: '/tmp/clowdy-mail',
        })
    ).toMatchObject({ publicOrigin: 'http://127.0.0.1:8080', mail: { development: true } });
});

test('the development file mailer writes private messages', async () => {
    const directory = join(temporary('backend-public-mail-'), 'out');
    const mailer = createBackendMailer({
        from: 'dev@clowdy.localtest.me',
        development: true,
        transport: { kind: 'file', directory },
    });
    await mailer.send({ to: 'ada@example.com', subject: 'Hello', text: 'Body' });
    const [name] = readdirSync(directory);
    expect(JSON.parse(readFileSync(join(directory, name!), 'utf8'))).toEqual({
        from: 'dev@clowdy.localtest.me',
        to: 'ada@example.com',
        subject: 'Hello',
        text: 'Body',
    });
});

// Break: offer email flows without configuration or at another origin than the configured one.
test('capabilities and routes are off by default and away from the public origin', async () => {
    const off = await backend({ registration: false, mail: false });
    const capabilities = (await off.call('/auth/capabilities')).body as unknown as BackendAuthCapabilities;
    expect(capabilities).toMatchObject({
        registration: false,
        passwordRecovery: false,
        emailVerification: false,
        organizationCreation: false,
        providers: [],
    });
    expect((await off.call('/auth/register', { email: 'ada@example.com' })).status).toBe(404);
    expect((await off.call('/auth/recover', { email: 'ada@example.com' })).status).toBe(404);

    const plain = startBackend(off.store, { web: { respond: () => undefined } });
    cleanup.push(() => plain.stop(true));
    const at = `http://127.0.0.1:${plain.port}`;
    const none = await off.call('/auth/capabilities', undefined, at);
    expect(none.body).toMatchObject({ publicOrigin: null, registration: false, passwordRecovery: false });

    const on = await backend();
    expect((await on.call('/auth/capabilities')).body).toMatchObject({
        publicOrigin: on.origin,
        registration: true,
        passwordRecovery: true,
        emailVerification: true,
        organizationCreation: true,
    });
    // The same listener under another allowed name is not the canonical origin.
    const other = `http://localhost:${on.port}`;
    expect((await on.call('/auth/capabilities', undefined, other)).body).toMatchObject({
        registration: false,
        passwordRecovery: false,
    });
    expect((await on.call('/auth/register', { email: 'ada@example.com' }, other)).status).toBe(404);
    // Cross-origin requests stay refused before any route.
    const foreign = await fetch(`${on.origin}/auth/register`, {
        method: 'POST',
        headers: { origin: 'https://evil.invalid', 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'ada@example.com' }),
    });
    expect(foreign.status).toBe(403);
    expect(on.mail).toEqual([]);
});

// Break: create the account before the mailbox confirms it, let a registration choose the password for someone else's
// address, reveal whether an address has an account, or grant the new account any existing Organization.
test('a verified registration signs in by email and creates only its own Organization', async () => {
    const { call, signIn, mail, store, local, origin } = await backend();
    expect((await call('/auth/register', { email: ' Ada@Example.com ' })).body).toEqual({ ok: true });
    await flush();
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to).toBe('ada@example.com');
    expect(mail[0]!.text).toContain(`${origin}/signup#register=`);
    const token = tokenIn(mail[0], 'register')!;
    expect(
        rawDb(store)
            .query(`SELECT count(*) AS n FROM users WHERE id NOT IN (SELECT "userId" FROM organization_service_users)`)
            .get()
    ).toEqual({ n: 1 });
    expect((await signIn('ada@example.com')).status).toBe(401);

    expect((await call('/auth/register/inspect', { token })).body).toMatchObject({ email: 'ada@example.com' });
    expect((await call('/auth/register/complete', { token, name: 'Ada', password: 'short' })).status).toBe(400);
    expect((await call('/auth/register/complete', { token, name: 'Ada', password: PASSWORD, extra: 1 })).status).toBe(
        400
    );
    const completed = await call('/auth/register/complete', { token, name: 'Ada', password: PASSWORD });
    expect(completed.status).toBe(200);
    const userId = completed.body.userId as string;
    expect((await call('/auth/register/complete', { token, name: 'Ada', password: PASSWORD })).status).toBe(409);
    expect((await call('/auth/register/inspect', { token })).status).toBe(409);

    // The address already has an account: the answer is the same and the mailbox gets a notice without a link.
    expect((await call('/auth/register', { email: 'ada@example.com' })).body).toEqual({ ok: true });
    await flush();
    expect(mail).toHaveLength(2);
    expect(mail[1]!.subject).toBe('Your Clowdy account');
    expect(tokenIn(mail[1], 'register')).toBeUndefined();

    expect((await signIn('ADA@example.com')).status).toBe(200);
    expect((await call('/auth/account')).body).toEqual({
        id: userId,
        name: 'Ada',
        login: 'ada@example.com',
        email: 'ada@example.com',
    });
    const directory = (await call('/auth/directory')).body;
    const personal = directory.personalOrganizationId as string;
    expect(personal).toMatch(/^[0-9a-f-]{36}$/);
    expect((directory.organizations as { shortId: string }[])[0]!.shortId).toMatch(/^[a-z0-9]{6}$/);
    expect(directory).toMatchObject({
        account: { email: 'ada@example.com' },
        organizations: [{ id: personal, name: 'Personal' }],
        spaces: [],
    });
    expect(await store.db.read(tx => store.access.membership(tx, personal, userId))).toMatchObject({ role: 'admin' });
    expect((await call('/auth/directory')).body).toEqual(directory);
    // No unrelated membership comes from registering: the bootstrap Organization stays out of reach.
    expect(await store.db.read(tx => store.access.membership(tx, local.team.id, userId))).toBeNull();
    expect((await call('/auth/members?teamId=' + local.team.id)).status).toBe(403);

    const created = await call('/auth/organizations', { name: 'Ada Labs' });
    expect(created.body.shortId).toMatch(/^[a-z0-9]{6}$/);
    expect(created.status).toBe(200);
    const teamId = created.body.id as string;
    expect(await store.db.read(tx => store.access.membership(tx, teamId, userId))).toMatchObject({
        role: 'admin',
        spaceAccess: 'all',
    });
    expect((await call('/auth/directory')).body).toMatchObject({
        organizations: [
            { id: personal, name: 'Personal' },
            { id: teamId, name: 'Ada Labs' },
        ],
    });
    expect((await call('/auth/spaces', { teamId, name: 'Web' })).status).toBe(200);
    expect((await call('/auth/spaces', { teamId: local.team.id, name: 'Intrusion' })).status).toBe(403);
    expect(
        rawDb(store)
            .query("SELECT actor FROM audit_events WHERE action='organization.created' AND teamId=?")
            .get(teamId)
    ).toEqual({ actor: JSON.stringify({ kind: 'user', userId }) });
});

// Break: let the newest registration overwrite an earlier one, or keep links alive after one completes.
test('each registration link sets its own password and the first completion ends the others', async () => {
    const { call, mail, store } = await backend();
    await call('/auth/register', { email: 'bob@example.com' });
    await flush();
    rawDb(store).run("UPDATE email_links SET createdAt=createdAt-120000 WHERE email='bob@example.com'");
    await call('/auth/register', { email: 'bob@example.com' });
    await flush();
    const [first, second] = [tokenIn(mail[0], 'register')!, tokenIn(mail[1], 'register')!];
    expect(first).not.toBe(second);
    expect((await call('/auth/register/complete', { token: first, name: 'Bob', password: PASSWORD })).status).toBe(200);
    expect(
        (await call('/auth/register/complete', { token: second, name: 'Mallory', password: 'another long password' }))
            .status
    ).toBe(409);
});

// Break: flood one mailbox, or answer differently once the limit is reached.
test('mail to one address is spaced and capped while the answer stays the same', async () => {
    const { call, mail, store } = await backend();
    for (let i = 0; i < 3; i++)
        expect((await call('/auth/register', { email: 'eve@example.com' })).body).toEqual({ ok: true });
    await flush();
    expect(mail).toHaveLength(1);
    for (let i = 0; i < 8; i++) {
        rawDb(store).run("UPDATE email_links SET createdAt=createdAt-120000 WHERE email='eve@example.com'");
        expect((await call('/auth/register', { email: 'eve@example.com' })).body).toEqual({ ok: true });
    }
    await flush();
    expect(mail).toHaveLength(5);
    expect((await call('/auth/register', { email: 'not an address' })).status).toBe(400);
});

// Break: reset without the mailbox, keep old sessions or Desktop credentials, or reveal unknown addresses.
test('password recovery by email replaces the password and signs out everywhere', async () => {
    const { call, signIn, mail, store, auth } = await backend();
    await call('/auth/register', { email: 'cy@example.com' });
    await flush();
    const userId = (
        await call('/auth/register/complete', { token: tokenIn(mail[0], 'register'), name: 'Cy', password: PASSWORD })
    ).body.userId as string;
    expect((await signIn('cy@example.com')).status).toBe(200);
    const session = { ...(await call('/auth/session')).body };
    expect(session.userId).toBe(userId);
    const flow = await store.db.write(tx => auth.start(tx, 's'.repeat(43)));
    await store.db.write(tx => auth.authorize(tx, userId, flow.id, 's'.repeat(43), true, flow.verificationCode));
    const desktop = await store.db.write(tx => auth.poll(tx, flow.id, flow.pollSecret, 's'.repeat(43)));
    if (desktop.status !== 'complete') throw new Error('Expected a Desktop credential');

    expect((await call('/auth/recover', { email: 'nobody@example.com' })).body).toEqual({ ok: true });
    const beforeRecover = mail.length;
    expect((await call('/auth/recover', { email: 'cy@example.com' })).body).toEqual({ ok: true });
    await flush();
    expect(mail).toHaveLength(beforeRecover + 1);
    const resetMail = mail.at(-1)!;
    expect(resetMail.to).toBe('cy@example.com');
    const token = tokenIn(resetMail, 'reset')!;
    expect((await call('/auth/reset', { token, password: 'short' })).status).toBe(400);
    expect((await call('/auth/reset', { token, password: 'a brand new synthetic password' })).body).toEqual({
        ok: true,
    });
    expect((await call('/auth/reset', { token, password: 'a third synthetic password' })).status).toBe(409);
    expect((await call('/auth/session')).status).toBe(401);
    await expect(
        (async () => await store.db.write(tx => store.authenticate(tx, desktop.credential.token)))()
    ).rejects.toThrow();
    expect((await signIn('cy@example.com')).status).toBe(401);
    expect((await signIn('cy@example.com', 'a brand new synthetic password')).status).toBe(200);
    await flush();

    // A disabled account gets no recovery mail.
    const beforeDisabled = mail.length;
    await store.db.write(tx => store.setUserDisabled(tx, { kind: 'admin', backendId: store.backendId }, userId, true));
    rawDb(store).run('DELETE FROM email_links');
    await call('/auth/recover', { email: 'cy@example.com' });
    await flush();
    expect(mail).toHaveLength(beforeDisabled);
});

// Break: let a session holder guess the account password through the email change.
test('the password check of an email change is limited per account', async () => {
    const { call, signIn, mail, store, local, auth } = await backend();
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        PASSWORD
    );
    expect((await signIn('alice')).status).toBe(200);
    const change = async (password: string) =>
        (await call('/auth/email', { email: 'alice@example.com', password })).status;
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push(await change('not the password at all'));
    expect(statuses).toEqual([...Array(8).fill(403), 429, 429]);
    expect(await change(PASSWORD)).toBe(429);
    await flush();
    expect(mail).toHaveLength(0);
});

// Break: lose username sign-in, let an account claim another's address, or let an unverified account create Organizations.
test('a legacy username account keeps signing in and can add a verified address', async () => {
    const { call, signIn, mail, store, local, auth } = await backend();
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        PASSWORD
    );
    expect((await signIn('alice')).status).toBe(200);
    expect((await call('/auth/account')).body).toEqual({
        id: local.user.id,
        name: 'Local user',
        login: 'alice',
        email: null,
    });
    const refused = await call('/auth/organizations', { name: 'Side project' });
    expect(refused.status).toBe(403);
    expect(refused.body.message).toBe('Verify your email to create an organization');

    const wrong = await call('/auth/email', { email: 'alice@example.com', password: 'not the password at all' });
    expect(wrong.status).toBe(403);
    expect(wrong.body.message).toBe('The password is incorrect');
    expect((await call('/auth/email', { email: 'alice@example.com' })).status).toBe(400);
    expect((await call('/auth/email', { email: 'alice@example.com', password: PASSWORD })).body).toEqual({ ok: true });
    await flush();
    const token = tokenIn(mail[0], 'email')!;
    expect(mail[0]!.to).toBe('alice@example.com');
    expect((await call('/auth/email/confirm', { token })).body).toEqual({ ok: true });
    expect((await call('/auth/email/confirm', { token })).status).toBe(409);
    expect((await call('/auth/account')).body).toMatchObject({ login: 'alice', email: 'alice@example.com' });
    expect((await signIn('alice@example.com')).status).toBe(200);
    expect((await signIn('alice')).status).toBe(200);
    expect((await call('/auth/organizations', { name: 'Side project' })).status).toBe(200);

    // Another account cannot take that address: no mail and the same answer.
    const other = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Other'));
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, other.user.id)),
        'other',
        PASSWORD
    );
    expect((await signIn('other')).status).toBe(200);
    await flush();
    const beforeDeniedEmail = mail.length;
    expect((await call('/auth/email', { email: 'alice@example.com', password: PASSWORD })).body).toEqual({ ok: true });
    await flush();
    expect(mail).toHaveLength(beforeDeniedEmail);
    // Signing in requires a session for account and Organization routes.
    await signIn('nobody');
    expect((await call('/auth/organizations', { name: 'Anonymous' })).status).toBe(401);
    expect((await call('/auth/account')).status).toBe(401);
});

// Break: count Organizations joined by invitation against the own limit, or allow unlimited self-created ones.
test('own Organizations are limited and invitations still add existing Organizations', async () => {
    const { call, signIn, mail, store, local } = await backend();
    await call('/auth/register', { email: 'dee@example.com' });
    await flush();
    const userId = (
        await call('/auth/register/complete', { token: tokenIn(mail[0], 'register'), name: 'Dee', password: PASSWORD })
    ).body.userId as string;
    const invitation = await store.db.write(tx =>
        new BackendInvitations(store).issue(tx, local.admin.principal, {
            teamId: local.team.id,
            role: 'member',
            spaceAccess: 'all',
        })
    );
    await signIn('dee@example.com');
    expect((await call('/auth/invitations/accept', { token: invitation.token })).body).toEqual({ ok: true });
    expect((await store.db.read(tx => store.access.membership(tx, local.team.id, userId)))?.role).toBe('member');
    for (let i = 0; i < OWN_ORGANIZATION_LIMIT; i++)
        expect((await call('/auth/organizations', { name: `Org ${i}` })).status).toBe(200);
    const over = await call('/auth/organizations', { name: 'One more' });
    expect(over.status).toBe(409);
    expect((await call('/auth/organizations', { name: '' })).status).toBe(400);
});

// Break: let a borrowed session or someone else's click move an account to another mailbox, keep a pending change alive
// after a password reset, or leave a stale address login behind.
test('address changes need the account itself and end with a reset', async () => {
    const { call, signIn, mail } = await backend();
    const register = async (email: string, name: string) => {
        await call('/auth/register', { email });
        await flush();
        const token = tokenIn(mail.at(-1), 'register');
        return (await call('/auth/register/complete', { token, name, password: PASSWORD })).body.userId as string;
    };
    await register('owner@example.com', 'Owner');
    await register('mallory@example.com', 'Mallory');

    // A session holder who knows the password asks for a change; the owner resets the password first.
    await signIn('owner@example.com');
    await call('/auth/email', { email: 'thief@example.com', password: PASSWORD });
    await flush();
    const stolen = tokenIn(mail.at(-1), 'email')!;
    await call('/auth/recover', { email: 'owner@example.com' });
    await flush();
    await call('/auth/reset', { token: tokenIn(mail.at(-1), 'reset'), password: 'the owner new password' });
    expect((await signIn('owner@example.com', 'the owner new password')).status).toBe(200);
    expect((await call('/auth/email/confirm', { token: stolen })).status).toBe(409);

    // Mallory sends a change link to the owner's new address; the owner opening it while signed in attaches nothing.
    await signIn('mallory@example.com');
    await call('/auth/email', { email: 'owner2@example.com', password: PASSWORD });
    await flush();
    const lure = tokenIn(mail.at(-1), 'email')!;
    await signIn('owner@example.com', 'the owner new password');
    expect((await call('/auth/email/confirm', { token: lure })).status).toBe(409);

    // The owner's own change moves the email sign-in and tells the previous address.
    await call('/auth/email', { email: 'owner2@example.com', password: 'the owner new password' });
    await flush();
    const own = tokenIn(mail.at(-1), 'email')!;
    expect((await call('/auth/email/confirm', { token: own })).body).toEqual({ ok: true });
    await flush();
    expect(mail.at(-1)).toMatchObject({ to: 'owner@example.com', subject: 'Your Clowdy email was changed' });
    expect((await call('/auth/account')).body).toMatchObject({
        login: 'owner2@example.com',
        email: 'owner2@example.com',
    });
    expect((await signIn('owner@example.com', 'the owner new password')).status).toBe(401);
    expect((await signIn('owner2@example.com', 'the owner new password')).status).toBe(200);
    // The old address is free to register again.
    await call('/auth/register', { email: 'owner@example.com' });
    await flush();
    expect(tokenIn(mail.at(-1), 'register')).toBeDefined();
});

// Break: let requests that send nothing use up the backend's mail budget and lock everyone out.
test('requests that send no mail do not count against the backend', async () => {
    const { call } = await backend();
    for (let i = 0; i < 70; i++)
        expect((await call('/auth/recover', { email: `unknown${i}@example.com` })).status).toBe(200);
    expect((await call('/auth/register', { email: 'fresh@example.com' })).status).toBe(200);
});

test('explicit modes default closed, preserve legacy signup and refuse conflicts', async () => {
    const read = (env: Record<string, string>) => readBackendPublicAuth(env, { web: true });
    expect(read({}).mode).toBe('closed');
    expect(read({ CLOWDY_BACKEND_AUTH_MODE: 'token' })).toEqual({ mode: 'token', registration: false });
    expect(read({ CLOWDY_BACKEND_AUTH_MODE: 'closed', CLOWDY_BACKEND_PUBLIC_SIGNUP: '0' }).mode).toBe('closed');
    for (const mode of ['token', 'closed'])
        await expect(
            (async () => read({ CLOWDY_BACKEND_AUTH_MODE: mode, CLOWDY_BACKEND_PUBLIC_SIGNUP: '1' }))()
        ).rejects.toThrow('conflicts');
    await expect(
        (async () => read({ CLOWDY_BACKEND_AUTH_MODE: 'public', CLOWDY_BACKEND_PUBLIC_SIGNUP: '0' }))()
    ).rejects.toThrow('conflicts');
    await expect((async () => read({ CLOWDY_BACKEND_AUTH_MODE: 'other' }))()).rejects.toThrow('must be');
});

test('token mode offers only capabilities and preserves native bearer APIs and pairing', async () => {
    const b = await backend({ mode: 'token' });
    expect((await b.call('/auth/capabilities')).body).toMatchObject({
        mode: 'token',
        registration: false,
        passwordRecovery: false,
        emailVerification: false,
        organizationCreation: false,
        providers: [],
        socialRegistration: false,
    });
    for (const path of [
        'login',
        'setup',
        'session',
        'invitations/inspect',
        'register',
        'recover',
        'social/start',
        'social/google/callback',
        'desktop/start',
        'organizations',
    ])
        expect((await b.call(`/auth/${path}`, {})).status).toBe(404);
    const native = (path: string, token?: string, body?: unknown) =>
        fetch(b.origin + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                'x-clowdy-backend-protocol': '1',
                ...(token && { authorization: `Bearer ${token}` }),
                ...(body !== undefined && { 'content-type': 'application/json' }),
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    expect((await native('/v1/teams')).status).toBe(401);
    expect((await native('/v1/teams', b.local.admin.token)).status).toBe(200);
    expect((await native('/v1/pair', undefined, {})).status).toBe(400);
    expect((await native('/v1/teams', b.local.client.token)).status).toBe(200);
    const pairing = await native('/v1/pairings', b.local.client.token, {});
    expect(pairing.status).toBe(200);
    const { code } = await pairing.json();
    const paired = await native('/v1/pair', undefined, {
        code,
        machineKey: 'synthetic-mode-worker',
        name: 'Mode worker',
        platform: 'linux',
        arch: 'arm64',
    });
    expect(paired.status).toBe(200);
    const { credential } = await paired.json();
    expect((await native('/v1/teams', credential.token)).status).toBe(403);
    expect(b.mail).toHaveLength(0);
});

test('signup verifies a browser-bound code before creating an account and session', async () => {
    const b = await backend();
    const started = await b.call('/auth/register/start', {
        email: 'code@example.test',
        name: 'Person',
        password: 'T3st!x',
    });
    expect(started.status).toBe(200);
    b.jar.cookie = started.response.headers.get('set-cookie')!.split(';')[0];
    await flush();
    expect((await b.signIn('code@example.test', 'T3st!x')).status).toBe(401);
    b.jar.cookie = started.response.headers.get('set-cookie')!.split(';')[0];
    const code = /code is (\d{6})/.exec(b.mail[0]!.text)![1];
    expect((await b.call('/auth/register/resend', {})).status).toBe(429);
    const verified = await b.call('/auth/register/verify', { code });
    expect(verified.status).toBe(200);
    b.jar.cookie = verified.response.headers
        .getSetCookie()
        .find(value => !value.includes('signup'))!
        .split(';')[0];
    b.jar.proof = verified.body.proof as string;
    expect((await b.call('/auth/session')).status).toBe(200);
    expect(rawDb(b.store).query('SELECT count(*) AS n FROM personal_organizations').get()).toEqual({ n: 1 });
    expect((await b.call('/auth/register/verify', { code })).status).toBe(409);
    expect((await b.signIn('code@example.test', 'T3st!x')).status).toBe(200);
});

test('pending signup ends after five incorrect codes', async () => {
    const b = await backend();
    const started = await b.call('/auth/register/start', {
        email: 'attempts@example.test',
        name: 'Person',
        password: PASSWORD,
    });
    b.jar.cookie = started.response.headers.get('set-cookie')!.split(';')[0];
    await flush();
    await b.call('/auth/register/verify', { code: '' });
    await b.call('/auth/register/verify', { code: '' });
    await b.call('/auth/register/verify', { code: '' });
    await b.call('/auth/register/verify', { code: '' });
    await b.call('/auth/register/verify', { code: '' });
    const code = /code is (\d{6})/.exec(b.mail[0]!.text)![1];
    expect((await b.call('/auth/register/verify', { code })).status).toBe(409);
    expect((await b.signIn('attempts@example.test')).status).toBe(401);
});

test('signup code needs its initiating browser and expires without reserving the account', async () => {
    const b = await backend();
    const started = await b.call('/auth/register/start', {
        email: 'expiry@example.test',
        name: 'Person',
        password: PASSWORD,
    });
    const cookie = started.response.headers.get('set-cookie')!;
    expect(cookie).toContain('Max-Age=86400');
    expect(rawDb(b.store).query('SELECT expiresAt - sentAt AS lifetime FROM pending_signups').get()).toEqual({
        lifetime: 86_400_000,
    });
    await flush();
    expect(b.mail[0]!.text).toContain('24 hours');
    expect(b.mail[0]!.html).toContain('24 hours');
    const code = /code is (\d{6})/.exec(b.mail[0]!.text)![1];
    expect((await b.call('/auth/register/verify', { code })).status).toBe(409);
    b.jar.cookie = cookie.split(';')[0];
    rawDb(b.store).run('UPDATE pending_signups SET expiresAt=0');
    expect((await b.call('/auth/register/verify', { code })).status).toBe(409);
    expect((await b.signIn('expiry@example.test')).status).toBe(401);
});

// Break: send a resent code without its letter, or a letter whose code differs from the plain text.
test('a resent signup code carries the same letter as the first', async () => {
    const b = await backend();
    const started = await b.call('/auth/register/start', {
        email: 'resend@example.test',
        name: 'P',
        password: PASSWORD,
    });
    b.jar.cookie = started.response.headers.get('set-cookie')!.split(';')[0];
    await flush();
    rawDb(b.store).run('UPDATE pending_signups SET sentAt=0');
    rawDb(b.store).run('UPDATE email_links SET createdAt=0');
    expect((await b.call('/auth/register/resend', {})).status).toBe(200);
    await flush();
    expect(b.mail).toHaveLength(2);
    const [first, second] = b.mail.map(message => /code is (\d{6})/.exec(message.text)![1]);
    expect(b.mail[1]!.html).toContain(`>${second}</p>`);
    expect(b.mail[1]!.html).not.toContain(`>${first}</p>`);
    expect(b.mail[1]!.html).toContain('Enter this new verification code');
});

test('existing verified users get isolated Personal organizations and revoked membership stays revoked', async () => {
    const b = await backend();
    const first = await b.store.db.write(tx => b.store.createUser(tx, b.local.admin.principal, 'First'));
    const second = await b.store.db.write(tx => b.store.createUser(tx, b.local.admin.principal, 'Second'));
    await b.auth.setup(
        await b.store.db.write(tx => b.auth.setupLink(tx, b.local.admin.principal, first.user.id)),
        'first',
        PASSWORD
    );
    await b.auth.setup(
        await b.store.db.write(tx => b.auth.setupLink(tx, b.local.admin.principal, second.user.id)),
        'second',
        PASSWORD
    );
    rawDb(b.store).run('INSERT INTO account_emails VALUES (?,?,?)', [first.user.id, 'first@example.test', Date.now()]);
    rawDb(b.store).run('INSERT INTO account_emails VALUES (?,?,?)', [
        second.user.id,
        'second@example.test',
        Date.now(),
    ]);
    await b.store.db.write(tx =>
        b.store.setMembership(tx, b.local.admin.principal, b.local.team.id, first.user.id, { role: 'member' })
    );
    await b.signIn('first');
    const directory = (await b.call('/auth/directory')).body;
    const personal = directory.personalOrganizationId as string;
    expect(personal).toMatch(/^[0-9a-f-]{36}$/);
    const routes = (directory.organizations as { shortId: string }[]).map(organization => organization.shortId);
    expect(routes).toEqual([expect.stringMatching(/^[a-z0-9]{6}$/), expect.stringMatching(/^[a-z0-9]{6}$/)]);
    expect(new Set(routes).size).toBe(2);
    expect(directory).toMatchObject({
        account: { email: 'first@example.test' },
        organizations: [
            { id: personal, name: 'Personal', personal: true, role: 'admin' },
            { ...b.local.team, role: 'member' },
        ],
    });
    expect((await b.call('/auth/directory')).body).toEqual(directory);
    await b.signIn('second');
    const other = (await b.call('/auth/directory')).body;
    expect(other.personalOrganizationId).not.toBe(personal);
    expect(other.organizations).toEqual([
        {
            id: other.personalOrganizationId,
            name: 'Personal',
            personal: true,
            role: 'admin',
            shortId: expect.stringMatching(/^[a-z0-9]{6}$/),
        },
    ]);
    rawDb(b.store).run('DELETE FROM memberships WHERE teamId=? AND userId=?', [personal, first.user.id]);
    await b.signIn('first');
    expect((await b.call('/auth/directory')).body).toMatchObject({
        personalOrganizationId: personal,
        organizations: [{ ...b.local.team, role: 'member' }],
    });
});

test('closed directory does not provision verified accounts', async () => {
    const b = await backend({ mode: 'closed' });
    const user = await b.store.db.write(tx => b.store.createUser(tx, b.local.admin.principal, 'Managed'));
    await b.auth.setup(
        await b.store.db.write(tx => b.auth.setupLink(tx, b.local.admin.principal, user.user.id)),
        'managed',
        PASSWORD
    );
    rawDb(b.store).run('INSERT INTO account_emails VALUES (?,?,?)', [user.user.id, 'managed@example.test', Date.now()]);
    await b.signIn('managed');
    const directory = (await b.call('/auth/directory')).body;
    expect(directory).toMatchObject({ organizations: [], spaces: [] });
    expect(directory.personalOrganizationId).toBeUndefined();
});

test('unverified public accounts receive no Personal organization', async () => {
    const b = await backend();
    const user = await b.store.db.write(tx => b.store.createUser(tx, b.local.admin.principal, 'Unverified'));
    await b.auth.setup(
        await b.store.db.write(tx => b.auth.setupLink(tx, b.local.admin.principal, user.user.id)),
        'unverified',
        PASSWORD
    );
    await b.signIn('unverified');
    const directory = (await b.call('/auth/directory')).body;
    expect(directory).toMatchObject({ account: { email: null }, organizations: [], spaces: [] });
    expect(directory.personalOrganizationId).toBeUndefined();
});

test('token mode refuses browser directory and never provisions verified accounts', async () => {
    const b = await backend({ mode: 'token' });
    rawDb(b.store).run('INSERT INTO account_emails VALUES (?,?,?)', [
        b.local.user.id,
        'token@example.test',
        Date.now(),
    ]);
    expect((await b.call('/auth/directory')).status).toBe(404);
    expect(rawDb(b.store).query('SELECT count(*) AS n FROM personal_organizations').get()).toEqual({ n: 0 });
});

test('Personal provisioning failure rolls back verified code signup and allows retry', async () => {
    const b = await backend();
    const started = await b.call('/auth/register/start', {
        email: 'atomic@example.test',
        name: 'Atomic',
        password: PASSWORD,
    });
    b.jar.cookie = started.response.headers.get('set-cookie')!.split(';')[0];
    await flush();
    const code = /code is (\d{6})/.exec(b.mail[0]!.text)![1];
    rawDb(b.store).exec(
        "CREATE TRIGGER reject_personal BEFORE INSERT ON personal_organizations BEGIN SELECT RAISE(ABORT, 'injected failure'); END"
    );
    expect((await b.call('/auth/register/verify', { code })).status).toBe(500);
    expect(
        rawDb(b.store).query("SELECT count(*) AS n FROM account_emails WHERE email='atomic@example.test'").get()
    ).toEqual({ n: 0 });
    expect(rawDb(b.store).query('SELECT count(*) AS n FROM personal_organizations').get()).toEqual({ n: 0 });
    rawDb(b.store).exec('DROP TRIGGER reject_personal');
    expect((await b.call('/auth/register/verify', { code })).status).toBe(200);
    expect(rawDb(b.store).query('SELECT count(*) AS n FROM personal_organizations').get()).toEqual({ n: 1 });
});

test('trusted proxy mode honors X-Forwarded-Proto and isolates admin and peer rate limits', async () => {
    const store = await BackendStore.openSqlite(temporary('backend-proxy-'));
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const user = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Proxied'));
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, user.user.id)),
        'proxied',
        PASSWORD
    );

    await expect(
        (async () => startBackend(store, { hostname: '0.0.0.0', tls: { cert: 'a', key: 'b' }, trustProxy: true }))()
    ).rejects.toThrow(/loopback/);

    const directServer = startBackend(store, {
        allowedHosts: ['clowdy.example.test'],
        web: { respond: () => undefined },
        publicAuth: { config: { mode: 'closed', registration: false, publicOrigin: 'https://clowdy.example.test' } },
    });
    cleanup.push(() => directServer.stop(true));
    const ignored = await fetch(`http://127.0.0.1:${directServer.port}/auth/login`, {
        method: 'POST',
        headers: {
            host: 'clowdy.example.test',
            origin: 'https://clowdy.example.test',
            'x-forwarded-proto': 'https',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ login: 'proxied', password: PASSWORD }),
    });
    expect(ignored.status).toBe(403);

    const server = startBackend(store, {
        allowedHosts: ['clowdy.example.test'],
        trustProxy: true,
        web: { respond: () => undefined },
        publicAuth: {
            config: {
                mode: 'public',
                registration: true,
                publicOrigin: 'https://clowdy.example.test',
                social: { github: { clientId: 'gh-client', clientSecret: 'gh-secret' } },
            },
        },
    });
    cleanup.push(() => server.stop(true));

    const login = await fetch(`http://127.0.0.1:${server.port}/auth/login`, {
        method: 'POST',
        headers: {
            host: 'clowdy.example.test',
            origin: 'https://clowdy.example.test',
            'x-forwarded-proto': 'https',
            'x-forwarded-for': '203.0.113.10',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ login: 'proxied', password: PASSWORD }),
    });
    expect(login.status).toBe(200);
    expect(login.headers.get('set-cookie')).toContain('; Secure');

    const adminDirect = await fetch(`http://127.0.0.1:${server.port}/v1/users`, {
        headers: {
            authorization: `Bearer ${local.admin.token}`,
            'x-clowdy-backend-protocol': '1',
        },
    });
    expect(adminDirect.status).toBe(200);

    const adminProxied = await fetch(`http://127.0.0.1:${server.port}/v1/users`, {
        headers: {
            host: 'clowdy.example.test',
            authorization: `Bearer ${local.admin.token}`,
            'x-clowdy-backend-protocol': '1',
            'x-forwarded-for': '203.0.113.10',
            'x-forwarded-proto': 'https',
        },
    });
    expect(adminProxied.status).toBe(401);

    for (let i = 0; i < 30; i++) {
        const res = await fetch(`http://127.0.0.1:${server.port}/auth/social/start`, {
            method: 'POST',
            headers: {
                host: 'clowdy.example.test',
                origin: 'https://clowdy.example.test',
                'x-forwarded-proto': 'https',
                'x-forwarded-for': `198.51.100.${i}, 198.51.100.200`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({ provider: 'github', intent: 'sign-in' }),
        });
        expect(res.status).toBe(200);
    }
    const limited = await fetch(`http://127.0.0.1:${server.port}/auth/social/start`, {
        method: 'POST',
        headers: {
            host: 'clowdy.example.test',
            origin: 'https://clowdy.example.test',
            'x-forwarded-proto': 'https',
            'x-forwarded-for': '198.51.100.99, 198.51.100.200',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ provider: 'github', intent: 'sign-in' }),
    });
    expect(limited.status).toBe(429);

    const otherClient = await fetch(`http://127.0.0.1:${server.port}/auth/social/start`, {
        method: 'POST',
        headers: {
            host: 'clowdy.example.test',
            origin: 'https://clowdy.example.test',
            'x-forwarded-proto': 'https',
            'x-forwarded-for': '198.51.100.201',
            'content-type': 'application/json',
        },
        body: JSON.stringify({ provider: 'github', intent: 'sign-in' }),
    });
    expect(otherClient.status).toBe(200);
});

test('verified signup saves locale and anonymous recovery cannot change the account preference', async () => {
    const b = await backend();
    const started = await b.call('/auth/register/start', {
        email: 'locale@example.test',
        name: 'Person',
        password: PASSWORD,
        locale: 'es',
    });
    expect(started.status).toBe(200);
    b.jar.cookie = started.response.headers.get('set-cookie')!.split(';')[0];
    await flush();
    expect(b.mail[0]!.subject).toContain('verificación');
    expect(b.mail[0]!.html).toContain('lang="es"');
    const code = />(\d{6})<\/p>/.exec(b.mail[0]!.html!)![1];
    const verified = await b.call('/auth/register/verify', { code });
    expect(verified.status).toBe(200);
    expect(
        rawDb(b.store)
            .query('SELECT preferred_locale FROM users WHERE id=?')
            .get(verified.body.userId as string)
    ).toEqual({ preferred_locale: 'es' });
    b.jar.cookie = undefined;
    expect((await b.call('/auth/recover', { email: 'locale@example.test', locale: 'ru' })).status).toBe(200);
    await flush();
    expect(b.mail.at(-1)!.html).toContain('lang="ru"');
    expect(
        rawDb(b.store)
            .query('SELECT preferred_locale FROM users WHERE id=?')
            .get(verified.body.userId as string)
    ).toEqual({ preferred_locale: 'es' });
});

const rawDatabases = new Map<BackendStore, Database>();
function rawDb(store: BackendStore): Database {
    let db = rawDatabases.get(store);
    if (!db) {
        db = new Database(join(store.directory, 'backend.sqlite'));
        db.exec('PRAGMA foreign_keys=ON');
        rawDatabases.set(store, db);
    }
    return db;
}

test('a mailed invitation on a closed backend requires the invited address and supports verified signup', async () => {
    const { local, auth, store, mail, call, signIn, jar } = await backend({ mode: 'closed' });
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'inviter',
        PASSWORD
    );
    await signIn('inviter');
    const issue = await call('/auth/invitations', {
        teamId: local.team.id,
        role: 'member',
        spaceAccess: 'all',
        email: 'Invitee@Example.com',
    });
    expect([issue.status, issue.body.delivery, mail.at(-1)?.to]).toEqual([200, 'sent', 'invitee@example.com']);
    const token = tokenIn(mail.at(-1), 'invite')!;
    expect(issue.body.token).toBe(token);
    expect((await call('/auth/invitations/inspect', { token })).body.inviteeEmail).toBe('invitee@example.com');
    expect((await call('/auth/invitations/accept', { token })).status).toBe(403);
    expect((await call('/auth/invitations/accept', { id: issue.body.id })).status).toBe(403);
    await call('/auth/logout', {});
    jar.cookie = jar.proof = jar.csrf = undefined;
    expect((await call('/auth/invitations/accept', { token })).status).toBe(401);
    expect(
        (await call('/auth/invitations/register', { token, name: 'Invitee', login: 'invitee', password: PASSWORD }))
            .status
    ).toBe(403);
    const signup = { email: 'invitee@example.com', name: 'Invitee', password: PASSWORD };
    expect((await call('/auth/register/start', signup)).status).toBe(404);
    expect(
        (await call('/auth/register/start', { ...signup, email: 'other@example.com', invitationToken: token })).status
    ).toBe(403);
    const started = await call('/auth/register/start', { ...signup, invitationToken: token });
    expect(started.status).toBe(200);
    await flush();
    const code = /code is (\d{6})/.exec(mail.at(-1)?.text ?? '')?.[1];
    expect([mail.at(-1)?.to, code]).toEqual(['invitee@example.com', expect.any(String)]);
    jar.cookie = started.response.headers.get('set-cookie')!.split(';')[0];
    expect((await call('/auth/register/verify', { code })).status).toBe(404);
    expect((await call('/auth/register/verify', { code: 'invalid', invitationToken: token })).status).toBe(409);
    const verified = await call('/auth/register/verify', { code, invitationToken: token });
    expect(verified.status).toBe(200);
    jar.cookie = jar.proof = jar.csrf = undefined;
    expect((await signIn('invitee@example.com')).status).toBe(200);
    expect((await call('/auth/invitations/accept', { token })).status).toBe(200);
    expect((await call('/auth/invitations/accept', { token })).status).toBe(409);
});

test('the native invitation route mails the same canonical link and preserves link-only issuance', async () => {
    const { local, origin, mail } = await backend({ mode: 'closed' });
    const issue = (email?: string) =>
        fetch(origin + '/v1/invitations', {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${local.client.token}`,
                'x-clowdy-backend-protocol': '1',
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({ teamId: local.team.id, role: 'member', spaceAccess: 'all', email }),
        });
    const mailed = await issue('recipient@example.com');
    const invitation = await mailed.json();
    const linkOnly = await issue();
    expect([mailed.status, invitation.delivery, mail.map(message => message.to), tokenIn(mail[0], 'invite')]).toEqual([
        200,
        'sent',
        ['recipient@example.com'],
        invitation.token,
    ]);
    expect(mail[0]!.html).toContain('>You’re invited</h1>');
    expect([linkOnly.status, (await linkOnly.json()).delivery]).toEqual([200, undefined]);
});

// Break: skip login notifications on password or Desktop sign-ins, notify on first-time signup, or fail username-only login.
test('new sign-ins via password and Desktop notify the verified email while initial signup and unverified accounts stay quiet', async () => {
    const store = await BackendStore.openSqlite(temporary('backend-login-mail-'));
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    const mail: BackendMailMessage[] = [];
    cleanup.push(() => {
        for (const message of mail) expectLetter(message);
    });
    const config: BackendPublicAuthConfig = { registration: true };
    const server = startBackend(store, {
        trustProxy: true,
        web: { respond: () => undefined },
        publicAuth: { config, mailer: { send: async message => void mail.push(message) } },
    });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    config.publicOrigin = origin;

    // 1. Initial verified signup opens a session without sending a new-login alert.
    const startRes = await fetch(`${origin}/auth/register/start`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'ada@example.com', name: 'Ada', password: PASSWORD }),
    });
    expect(startRes.status).toBe(200);
    await flush();
    expect(mail).toHaveLength(1);
    const signupCode = /code is (\d{6})/.exec(mail[0]!.text)![1];
    const signupCookie = startRes.headers.get('set-cookie')!.split(';')[0]!;
    const verifyRes = await fetch(`${origin}/auth/register/verify`, {
        method: 'POST',
        headers: { origin, cookie: signupCookie, 'content-type': 'application/json' },
        body: JSON.stringify({ code: signupCode, locale: 'ru' }),
    });
    expect(verifyRes.status).toBe(200);
    await flush();
    expect(mail).toHaveLength(1);

    // 2. Password login sends a localized login alert with method, browser/OS, forwarded IP, UTC time, and /account link.
    const loginRes = await fetch(`${origin}/auth/login`, {
        method: 'POST',
        headers: {
            origin,
            'content-type': 'application/json',
            'user-agent':
                'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
            'x-forwarded-for': '198.51.100.24',
        },
        body: JSON.stringify({ login: 'ada@example.com', password: PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    await flush();
    expect(mail).toHaveLength(2);
    const browserNotice = mail[1]!;
    expect(browserNotice.to).toBe('ada@example.com');
    expect(browserNotice.subject).toBe('Новый вход в ваш аккаунт Clowdy');
    expect(browserNotice.text).toContain('Пароль');
    expect(browserNotice.text).toContain('Chrome, macOS');
    expect(browserNotice.text).toContain('198.51.100.24');
    expect(browserNotice.text).toContain(`${origin}/account`);
    expect(browserNotice.html).toContain('lang="ru"');
    expect(browserNotice.html).toContain('Chrome, macOS');
    expect(browserNotice.html).toContain('198.51.100.24');
    expect(browserNotice.html).toContain(`href="${origin}/account"`);

    // 3. Completing a Desktop authorization sends a Clowdy Desktop alert with platform, IP, and /account link.
    const loginJson = (await loginRes.json()) as { csrf: string; proof: string };
    const sessionCookie = loginRes.headers.get('set-cookie')!.split(';')[0]!;
    const state = 'd'.repeat(43);
    const desktopStart = await fetch(`${origin}/auth/desktop/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': '1' },
        body: JSON.stringify({ state }),
    });
    const started = (await desktopStart.json()) as { id: string; pollSecret: string; verificationCode: string };
    const authRes = await fetch(`${origin}/auth/desktop/authorize`, {
        method: 'POST',
        headers: {
            origin,
            cookie: sessionCookie,
            'x-clowdy-proof': loginJson.proof,
            'x-clowdy-csrf': loginJson.csrf,
            'content-type': 'application/json',
        },
        body: JSON.stringify({ id: started.id, state, consent: true, code: started.verificationCode }),
    });
    expect(authRes.status).toBe(200);
    const pollRes = await fetch(`${origin}/auth/desktop/poll`, {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'x-clowdy-backend-protocol': '1',
            'user-agent': 'Clowdy/1.0 (Macintosh; Intel Mac OS X 10_15_7)',
            'x-forwarded-for': '203.0.113.9',
        },
        body: JSON.stringify({ id: started.id, pollSecret: started.pollSecret, state }),
    });
    expect((await pollRes.json()).status).toBe('complete');
    await flush();
    expect(mail).toHaveLength(3);
    const desktopNotice = mail[2]!;
    expect(desktopNotice.to).toBe('ada@example.com');
    expect(desktopNotice.text).toContain('Clowdy Desktop');
    expect(desktopNotice.text).toContain('macOS');
    expect(desktopNotice.text).toContain('203.0.113.9');
    expect(desktopNotice.html).toContain(`href="${origin}/account"`);

    // 4. An account without a verified email signs in without attempting mail delivery.
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'noemail',
        PASSWORD
    );
    const unverifiedRes = await fetch(`${origin}/auth/login`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'noemail', password: PASSWORD }),
    });
    expect(unverifiedRes.status).toBe(200);
    await flush();
    expect(mail).toHaveLength(3);
});
