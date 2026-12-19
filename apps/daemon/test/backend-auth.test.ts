import { Database } from 'bun:sqlite';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { BackendAuth } from '../src/backend/auth';
import { BackendStore, digest } from '../src/backend/store';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
    const dir = mkdtempSync(join(tmpdir(), 'backend-auth-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const store = await BackendStore.openSqlite(dir);
    const raw = new Database(join(dir, 'backend.sqlite'));
    cleanup.push(() => raw.close());
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    return { store, raw, local, auth: new BackendAuth(store) };
}
// Break: let setup links remain reusable or retain the old member credential.
test('token-only account setup consumes its link and revokes previous credentials', async () => {
    const { store, local, auth } = await fixture();
    const token = await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id));
    await auth.setup(token, 'alice', 'a long synthetic password');
    await expect(store.db.write(tx => store.authenticate(tx, local.client.token))).rejects.toThrow();
    await expect(auth.setup(token, 'alice', 'another synthetic password')).rejects.toThrow();
    const session = await auth.login('ALICE', 'a long synthetic password', 'http://localhost:1234');
    expect(
        (await store.db.write(tx => auth.session(tx, session.token, session.proof, 'http://localhost:1234'))).userId
    ).toBe(local.user.id);
    await expect(
        store.db.write(tx => auth.session(tx, session.token, session.proof, 'http://localhost:4321'))
    ).rejects.toThrow();
});

// Break: issue a credential before consent, or allow a completed/cancelled transaction again.
test('desktop authorization requires independent proof and consent and can only complete once', async () => {
    const { store, local, auth } = await fixture();
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const state = 'a'.repeat(43);
    const flow = await store.db.write(tx => auth.start(tx, state));
    expect(await store.db.write(tx => auth.poll(tx, flow.id, flow.pollSecret, state))).toEqual({ status: 'pending' });
    await expect(store.db.write(tx => auth.poll(tx, flow.id, 'incorrect', state))).rejects.toThrow();
    await expect(
        store.db.write(tx => auth.authorize(tx, local.user.id, flow.id, state, false, flow.verificationCode))
    ).rejects.toThrow();
    await store.db.write(tx => auth.authorize(tx, local.user.id, flow.id, state, true, flow.verificationCode));
    const result = await store.db.write(tx => auth.poll(tx, flow.id, flow.pollSecret, state));
    expect(result.status).toBe('complete');
    if (result.status !== 'complete') throw new Error('Expected completed authorization');
    expect((await store.db.write(tx => store.authenticate(tx, result.credential.token))).kind).toBe('client');
    await expect(store.db.write(tx => auth.poll(tx, flow.id, flow.pollSecret, state))).rejects.toThrow();
    const canceled = await store.db.write(tx => auth.start(tx, state));
    await store.db.write(tx => auth.poll(tx, canceled.id, canceled.pollSecret, state, true));
    expect(
        await store.db.write(tx =>
            auth.authorize(tx, local.user.id, canceled.id, state, true, canceled.verificationCode)
        )
    ).toBe(false);
    await store.db.write(tx => auth.revokeAll(tx, local.user.id));
    await expect(store.db.write(tx => store.authenticate(tx, result.credential.token))).rejects.toThrow();
});

// Break: recovery leaves existing browser sessions alive or disabled users can log in.
test('recovery revokes browser sessions and disabled accounts cannot sign in', async () => {
    const { store, local, auth } = await fixture();
    const origin = 'http://localhost:1234';
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const first = await auth.login('alice', 'a long synthetic password', origin);
    const second = await auth.login('alice', 'a long synthetic password', origin);
    await store.db.write(tx => auth.revoke(tx, local.user.id, first.id));
    await expect(store.db.write(tx => auth.session(tx, first.token, first.proof, origin))).rejects.toThrow();
    expect((await store.db.write(tx => auth.session(tx, second.token, second.proof, origin))).userId).toBe(
        local.user.id
    );
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a replacement password'
    );
    await expect(store.db.write(tx => auth.session(tx, second.token, second.proof, origin))).rejects.toThrow();
    const other = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Synthetic other'));
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, other.user.id)),
        'other',
        'a long synthetic password'
    );
    await store.db.write(tx => store.setUserDisabled(tx, local.admin.principal, other.user.id, true));
    await expect(auth.login('other', 'a long synthetic password', origin)).rejects.toThrow();
});

// Break: let /auth accept foreign Origins, missing CSRF, or cookies from another port.
test('HTTP browser boundary isolates origin and cookies and enforces CSRF without widening native API', async () => {
    const { store, local, auth } = await fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
        fetch(origin + path, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
    expect(
        (
            await post(
                '/auth/login',
                { login: 'alice', password: 'a long synthetic password' },
                { origin: 'http://evil.invalid' }
            )
        ).status
    ).toBe(403);
    const response = await post('/auth/login', { login: 'alice', password: 'a long synthetic password' });
    expect(response.status).toBe(200);
    const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
    const session = (await response.json()) as { csrf: string; proof: string };
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    // A cookie alone, as leaked to or tossed by another service on the same host, authenticates nothing.
    expect((await fetch(origin + '/auth/session', { headers: { origin, cookie } })).status).toBe(401);
    const tossed = `${cookie.split('=')[0]}=tossed; ${cookie}`;
    const headers = { origin, cookie: tossed, 'x-clowdy-proof': session.proof };
    expect((await fetch(origin + '/auth/session', { headers })).status).toBe(200);
    expect((await post('/auth/logout', {}, { cookie, 'x-clowdy-proof': session.proof })).status).toBe(403);
    expect(
        (await fetch(origin + '/v1/identity', { headers: { origin, cookie, 'x-clowdy-backend-protocol': '1' } })).status
    ).toBe(403);
    const second = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => second.stop(true));
    expect(
        (
            await fetch(`http://127.0.0.1:${second.port}/auth/session`, {
                headers: {
                    origin: `http://127.0.0.1:${second.port}`,
                    cookie,
                    'x-clowdy-proof': session.proof,
                },
            })
        ).status
    ).toBe(401);
    const rotated = (await (await fetch(origin + '/auth/session', { headers })).json()) as { csrf: string };
    expect(
        (await post('/auth/logout', {}, { cookie, 'x-clowdy-proof': session.proof, 'x-clowdy-csrf': rotated.csrf }))
            .status
    ).toBe(200);
    expect((await fetch(origin + '/auth/session', { headers })).status).toBe(401);
});

// Break: ignore expiry or accept an individual credential after revocation.
test('expiry and individual credential revocation deny access independently', async () => {
    const { store, local, auth } = await fixture();
    const state = 'x'.repeat(43);
    const first = await store.db.write(tx => auth.start(tx, state));
    await store.db.write(tx => auth.authorize(tx, local.user.id, first.id, state, true, first.verificationCode));
    const completed = await store.db.write(tx => auth.poll(tx, first.id, first.pollSecret, state));
    if (completed.status !== 'complete') throw new Error('Expected complete');
    const credentials = (await store.db.write(tx => auth.credentials(tx, local.user.id))) as { id: string }[];
    for (const entry of credentials) await store.db.write(tx => auth.revokeCredential(tx, local.user.id, entry.id));
    await expect(store.db.write(tx => store.authenticate(tx, completed.credential.token))).rejects.toThrow();
    const second = await store.db.write(tx => auth.start(tx, state));
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const session = await auth.login('alice', 'a long synthetic password', 'http://localhost:1');
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now + 8 * 86400000);
    try {
        await expect(store.db.write(tx => auth.poll(tx, second.id, second.pollSecret, state))).rejects.toThrow();
        await expect(
            store.db.write(tx => auth.session(tx, session.token, session.proof, 'http://localhost:1'))
        ).rejects.toThrow();
    } finally {
        clock.mockRestore();
    }
});

// Break: remove the login reservation before asynchronous password verification.
test('login throttling persists across service instances and rejects oversized inputs', async () => {
    const { store, local, auth } = await fixture();
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    for (let i = 0; i < 8; i++)
        await expect(auth.login('alice', 'an incorrect password', 'http://localhost:1')).rejects.toThrow();
    await expect(
        new BackendAuth(store).login('alice', 'a long synthetic password', 'http://localhost:1')
    ).rejects.toThrow();
    await expect(auth.login('x'.repeat(1000), 'a long synthetic password', 'http://localhost:1')).rejects.toThrow();
    await expect(auth.login('alice', 'x'.repeat(1000), 'http://localhost:1')).rejects.toThrow();
});

// Break: let throttled attempts look like wrong passwords, or let desktop starts grow without a bound.
test('throttled logins and desktop starts return 429 without naming accounts and purge expired rows', async () => {
    const { store, raw, local, auth } = await fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const post = (path: string, body: unknown, headers: Record<string, string>) =>
        fetch(origin + path, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
    const statuses: number[] = [];
    for (const login of ['alice', 'nobody-here'])
        for (let i = 0; i < 10; i++)
            statuses.push((await post('/auth/login', { login, password: 'an incorrect password' }, { origin })).status);
    for (const offset of [0, 10]) {
        expect(statuses.slice(offset, offset + 8)).toEqual(Array(8).fill(401));
        expect(statuses.slice(offset + 8, offset + 10)).toEqual([429, 429]);
    }
    const body = await (await post('/auth/login', { login: 'alice', password: 'x'.repeat(12) }, { origin })).json();
    expect(body).toEqual({ error: 'rate_limited' });
    const native = { 'x-clowdy-backend-protocol': '1' };
    const state = 'b'.repeat(43);
    raw.run('DELETE FROM login_attempts');
    const starts: number[] = [];
    for (let i = 0; i < 62; i++) starts.push((await post('/auth/desktop/start', { state }, native)).status);
    expect(starts.filter(status => status === 200)).toHaveLength(60);
    expect(starts.slice(60)).toEqual([429, 429]);
    expect((raw.query('SELECT count(*) AS n FROM desktop_authorizations').get() as { n: number }).n).toBe(60);
    const clock = spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 86400000);
    try {
        await store.db.write(tx => auth.start(tx, state));
    } finally {
        clock.mockRestore();
    }
    expect((raw.query('SELECT count(*) AS n FROM desktop_authorizations').get() as { n: number }).n).toBe(1);
});

// Break: authorize without the code, keep the code in plain text, or let wrong codes go on without a bound.
test('desktop consent needs the verification code and drops the request after five wrong codes', async () => {
    const { store, raw, local, auth } = await fixture();
    const state = 'v'.repeat(43);
    const flow = await store.db.write(tx => auth.start(tx, state));
    expect(flow.verificationCode).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    const stored = raw.query('SELECT code FROM desktop_authorizations WHERE id=?').get(flow.id) as {
        code: string;
    };
    expect(stored.code).not.toContain(flow.verificationCode.replace('-', ''));
    const wrong = flow.verificationCode.startsWith('A') ? 'BBBB-BBBB' : 'AAAA-AAAA';
    for (const code of [undefined, '', wrong, 'x'.repeat(40)])
        expect(await store.db.write(tx => auth.authorize(tx, local.user.id, flow.id, state, true, code))).toBe(false);
    // Four wrong so far: the right one, typed loosely, still works.
    await store.db.write(tx =>
        auth.authorize(
            tx,
            local.user.id,
            flow.id,
            state,
            true,
            ` ${flow.verificationCode.toLowerCase().replace('-', ' ')} `
        )
    );
    expect((await store.db.write(tx => auth.poll(tx, flow.id, flow.pollSecret, state))).status).toBe('complete');

    const guessed = await store.db.write(tx => auth.start(tx, state));
    for (let i = 0; i < 5; i++)
        expect(await store.db.write(tx => auth.authorize(tx, local.user.id, guessed.id, state, true, wrong))).toBe(
            false
        );
    expect(
        await store.db.write(tx => auth.authorize(tx, local.user.id, guessed.id, state, true, guessed.verificationCode))
    ).toBe(false);
    await expect(store.db.write(tx => auth.poll(tx, guessed.id, guessed.pollSecret, state))).rejects.toThrow();
});

// Break: let a credential revoke another one, let admin or worker credentials use it, or accept a browser Origin.
test('a member credential revokes only itself; admin, worker and browser requests are refused', async () => {
    const { store, raw, local, auth } = await fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const call = (path: string, token: string, method = 'GET', headers: Record<string, string> = {}) =>
        fetch(origin + path, {
            method,
            headers: { authorization: `Bearer ${token}`, 'x-clowdy-backend-protocol': '1', ...headers },
        }).then(response => response.status);
    const revoke = (token: string, headers?: Record<string, string>) =>
        call('/v1/session/revoke', token, 'POST', headers);
    const other = await store.db.write(tx =>
        store.issue(tx, { backendId: store.backendId, kind: 'client', userId: local.user.id })
    );
    const worker = await store.db.write(tx =>
        store.issue(tx, { backendId: store.backendId, kind: 'worker', machineId: 'synthetic-machine' })
    );

    expect(await revoke(local.client.token, { origin })).toBe(403);
    expect(await revoke(local.admin.token)).toBe(403);
    expect(await revoke(worker.token)).toBe(403);
    expect(await call('/v1/identity', local.client.token)).toBe(200);

    expect(await revoke(local.client.token)).toBe(200);
    expect(await call('/v1/identity', local.client.token)).toBe(401);
    expect(await revoke(local.client.token)).toBe(401);
    expect(await call('/v1/identity', other.token)).toBe(200);
    expect(await call('/v1/identity', local.admin.token)).toBe(200);
    expect(await call('/v1/identity', worker.token)).toBe(200);
    expect(
        raw.query('SELECT count(*) AS n FROM credential_lifecycle WHERE hash=?').get(digest(local.client.token))
    ).toEqual({ n: 0 });
    expect(
        await fetch(origin + '/v1/session/revoke', {
            method: 'POST',
            headers: { 'x-clowdy-backend-protocol': '1' },
        }).then(r => r.status)
    ).toBe(401);
});

// Break: answer a refused consent with 401, which the page reads as a lost session.
test('a refused desktop consent answers 409 and the browser session stays valid', async () => {
    const { store, local, auth } = await fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const login = await fetch(`${origin}/auth/login`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'alice', password: 'a long synthetic password' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const { proof } = (await login.json()) as { csrf: string; proof: string };
    const headers = { origin, cookie, 'x-clowdy-proof': proof };
    let csrf = '';
    const authorize = (body: object) =>
        fetch(`${origin}/auth/desktop/authorize`, {
            method: 'POST',
            headers: { ...headers, 'x-clowdy-csrf': csrf, 'content-type': 'application/json' },
            body: JSON.stringify(body),
        }).then(response => response.status);
    csrf = ((await (await fetch(`${origin}/auth/session`, { headers })).json()) as { csrf: string }).csrf;
    const state = 's'.repeat(43);
    const live = await store.db.write(tx => auth.start(tx, state));
    const cancelled = await store.db.write(tx => auth.start(tx, state));
    await store.db.write(tx => auth.poll(tx, cancelled.id, cancelled.pollSecret, state, true));

    expect(
        await authorize({
            id: live.id,
            state,
            consent: true,
            code: 'AAAA-AAAA' === live.verificationCode ? 'BBBB-BBBB' : 'AAAA-AAAA',
        })
    ).toBe(409);
    expect(await authorize({ id: live.id, state, consent: false, code: live.verificationCode })).toBe(409);
    expect(await authorize({ id: cancelled.id, state, consent: true, code: cancelled.verificationCode })).toBe(409);
    expect(await authorize({ id: 'missing', state, consent: true, code: live.verificationCode })).toBe(409);
    // Still signed in: the session answers, and its fresh CSRF value authorizes with the right code.
    const session = await fetch(`${origin}/auth/session`, { headers });
    expect(session.status).toBe(200);
    csrf = ((await session.json()) as { csrf: string }).csrf;
    expect(await authorize({ id: live.id, state, consent: true, code: live.verificationCode })).toBe(200);
});

// Break: mark every session current, mark none, or leak a session secret into the list.
test('the session list marks only the session of the request as current', async () => {
    const { store, local, auth } = await fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const signIn = async () => {
        const login = await fetch(`${origin}/auth/login`, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ login: 'alice', password: 'a long synthetic password' }),
        });
        const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
        const { proof } = (await login.json()) as { proof: string };
        return { origin, cookie, 'x-clowdy-proof': proof };
    };
    const list = async (headers: Record<string, string>) =>
        (await (await fetch(`${origin}/auth/sessions`, { headers })).json()) as Record<string, unknown>[];
    const first = await signIn();
    const second = await signIn();
    const seenByFirst = await list(first);
    const seenBySecond = await list(second);

    expect(seenByFirst).toHaveLength(2);
    expect(seenByFirst.filter(row => row.current)).toHaveLength(1);
    expect(seenBySecond.filter(row => row.current)).toHaveLength(1);
    // Each browser sees its own session as current, and the two are different rows.
    expect(seenByFirst.find(row => row.current)!.id).not.toBe(seenBySecond.find(row => row.current)!.id);
    expect(Object.keys(seenByFirst[0]!).sort()).toEqual(['current', 'expiresAt', 'id']);
});

test('credential reset ends browser sessions and approved desktop authorizations', async () => {
    const { store, local, auth } = await fixture();
    const origin = 'http://localhost:1234';
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const session = await auth.login('alice', 'a long synthetic password', origin);
    const flow = await store.db.write(tx => auth.start(tx, 'r'.repeat(43)));
    await store.db.write(tx => auth.authorize(tx, local.user.id, flow.id, 'r'.repeat(43), true, flow.verificationCode));
    const old = await store.db.write(tx =>
        store.issue(tx, { backendId: store.backendId, kind: 'client', userId: local.user.id })
    );
    const reset = await store.db.write(tx => store.resetCredential(tx, local.admin.principal, local.user.id));
    await expect(store.db.write(tx => auth.session(tx, session.token, session.proof, origin))).rejects.toThrow();
    await expect(store.db.write(tx => auth.poll(tx, flow.id, flow.pollSecret, 'r'.repeat(43)))).rejects.toThrow();
    await expect(store.db.write(tx => store.authenticate(tx, old.token))).rejects.toThrow();
    expect((await store.db.write(tx => store.authenticate(tx, reset.credential.token))).kind).toBe('client');
    expect((await auth.login('alice', 'a long synthetic password', origin)).userId).toBe(local.user.id);
});

test('loopback desktop grant requires grant + pollSecret together and never completes without grant', async () => {
    const { store, local, auth } = await fixture();
    const { startBackend } = await import('../src/backend/server');
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const login = await fetch(`${origin}/auth/login`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'alice', password: 'a long synthetic password' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const { proof, csrf } = (await login.json()) as { proof: string; csrf: string };
    const headers = {
        origin,
        cookie,
        'x-clowdy-proof': proof,
        'x-clowdy-csrf': csrf,
        'content-type': 'application/json',
    };
    const state = 'g'.repeat(43);
    const flow = await store.db.write(tx => auth.start(tx, state));

    const granted = await fetch(`${origin}/auth/desktop/grant`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: flow.id, state }),
    });
    expect(granted.status).toBe(200);
    const { grant } = (await granted.json()) as { grant: string };
    expect(grant).toBeTruthy();

    // Polling without the grant stays pending: a phishing link never authorizes an attacker's poll.
    const withoutGrant = await fetch(`${origin}/auth/desktop/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': '1' },
        body: JSON.stringify({ id: flow.id, pollSecret: flow.pollSecret, state }),
    });
    expect(withoutGrant.status).toBe(200);
    expect(await withoutGrant.json()).toEqual({ status: 'pending' });

    // A wrong grant is refused with 409 without completing.
    const wrongGrant = await fetch(`${origin}/auth/desktop/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': '1' },
        body: JSON.stringify({ id: flow.id, pollSecret: flow.pollSecret, state, grant: 'wrong-grant' }),
    });
    expect(wrongGrant.status).toBe(409);

    // Completing with the matching grant + pollSecret issues the credential and deletes the row.
    const completed = await fetch(`${origin}/auth/desktop/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-clowdy-backend-protocol': '1' },
        body: JSON.stringify({ id: flow.id, pollSecret: flow.pollSecret, state, grant }),
    });
    expect(completed.status).toBe(200);
    const result = (await completed.json()) as { status: string; credential: { token: string } };
    expect(result.status).toBe('complete');
    expect(await store.db.write(tx => store.authenticate(tx, result.credential.token))).toMatchObject({
        kind: 'client',
        userId: local.user.id,
    });

    // Reusing the grant or requesting another grant for the completed flow is refused with 409.
    const again = await fetch(`${origin}/auth/desktop/grant`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: flow.id, state }),
    });
    expect(again.status).toBe(409);

    // /v1/identity returns the signed-in user's profile summary alongside the principal.
    const identity = await fetch(`${origin}/v1/identity`, {
        headers: { authorization: `Bearer ${result.credential.token}`, 'x-clowdy-backend-protocol': '1' },
    });
    expect(identity.status).toBe(200);
    expect(await identity.json()).toMatchObject({
        backendId: store.backendId,
        protocol: 1,
        principal: { backendId: store.backendId, kind: 'client', userId: local.user.id },
        user: { id: local.user.id, name: local.user.name, email: null, avatar: { kind: 'gaze' } },
    });
});
