import { Database } from 'bun:sqlite';
import { afterEach, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol } from '@clowdy/protocol';

import { BackendAuth } from '../src/backend/auth';
import { BackendClientTrust } from '../src/backend/clientTrust';
import { digest } from '../src/backend/crypto';
import { BackendMachines } from '../src/backend/machines';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { loadBackendWeb } from '../src/backend/web';
import { WorkerStore } from '../src/backend/worker/store';
import { startHarness, waitFor } from './helpers';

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
    const session = (await response.json()) as { csrf: string; proof: string; apiToken: string };
    expect(response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(response.headers.get('set-cookie')).not.toContain(session.apiToken);
    // A cookie alone, as leaked to or tossed by another service on the same host, authenticates nothing.
    expect((await fetch(origin + '/auth/session', { headers: { origin, cookie } })).status).toBe(401);
    const tossed = `${cookie.split('=')[0]}=tossed; ${cookie}`;
    const headers = { origin, cookie: tossed, 'x-clowdy-proof': session.proof };
    expect((await fetch(origin + '/auth/session', { headers })).status).toBe(200);
    expect((await post('/auth/logout', {}, { cookie, 'x-clowdy-proof': session.proof })).status).toBe(403);
    // Cookies alone never authenticate /v1/* even from the same origin, and foreign Origins remain forbidden.
    expect(
        (await fetch(origin + '/v1/identity', { headers: { origin, cookie, 'x-clowdy-backend-protocol': '1' } })).status
    ).toBe(401);
    expect(
        (
            await fetch(origin + '/v1/identity', {
                headers: {
                    origin: 'http://evil.invalid',
                    authorization: `Bearer ${session.apiToken}`,
                    'x-clowdy-backend-protocol': '1',
                },
            })
        ).status
    ).toBe(403);
    expect(
        (
            await fetch(origin + '/v1/identity', {
                headers: {
                    origin,
                    authorization: `Bearer ${session.apiToken}`,
                    'x-clowdy-backend-protocol': '1',
                },
            })
        ).status
    ).toBe(200);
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
    const server = startBackend(store, { trustProxy: true, web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    // Several addresses share the work here, so the limits of the account and of the server answer, not the one of an address.
    const post = (path: string, body: unknown, headers: Record<string, string>) =>
        fetch(origin + path, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
        });
    const statuses: number[] = [];
    for (const login of ['alice', 'nobody-here'])
        for (let i = 0; i < 10; i++)
            statuses.push(
                (
                    await post(
                        '/auth/login',
                        { login, password: 'an incorrect password' },
                        { origin, 'x-forwarded-for': `203.0.113.${i}` }
                    )
                ).status
            );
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
    for (let i = 0; i < 62; i++)
        starts.push(
            (await post('/auth/desktop/start', { state }, { ...native, 'x-forwarded-for': `203.0.113.${i % 10}` }))
                .status
        );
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
        const { proof, csrf } = (await login.json()) as { proof: string; csrf: string };
        return { origin, cookie, 'x-clowdy-proof': proof, 'x-clowdy-csrf': csrf };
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
    expect(Object.keys(seenByFirst[0]!).sort()).toEqual(['current', 'expiresAt', 'id', 'updatedAt', 'userAgent']);
    expect(
        (
            await fetch(`${origin}/auth/revoke-others`, {
                method: 'POST',
                headers: { ...first, 'x-clowdy-csrf': '', 'content-type': 'application/json' },
                body: '{}',
            })
        ).status
    ).toBe(403);
    expect(await list(first)).toHaveLength(2);
    expect(
        (
            await fetch(`${origin}/auth/revoke-others`, {
                method: 'POST',
                headers: { ...first, 'content-type': 'application/json' },
                body: '{}',
            })
        ).status
    ).toBe(200);
    expect(await list(first)).toEqual([
        expect.objectContaining({ current: true, id: seenByFirst.find(row => row.current)!.id }),
    ]);
    expect((await fetch(`${origin}/auth/sessions`, { headers: second })).status).toBe(401);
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

// Break: omit apiToken, leak bs: tokens in credentials(), revoke sibling tokens on GET /auth/session, or keep apiToken alive after revoke/expiry.
test('browser session apiToken authenticates /v1/*, stays hidden from credentials, caps per session, and ends on revoke or expiry', async () => {
    const { store, local, auth } = await fixture();
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );
    const desktopCred = await store.db.write(tx =>
        store.issue(tx, { backendId: store.backendId, kind: 'client', userId: local.user.id })
    );

    const signIn = async () => {
        const res = await fetch(`${origin}/auth/login`, {
            method: 'POST',
            headers: { origin, 'content-type': 'application/json' },
            body: JSON.stringify({ login: 'alice', password: 'a long synthetic password' }),
        });
        expect(res.status).toBe(200);
        const setCookie = res.headers.get('set-cookie')!;
        const body = (await res.json()) as { csrf: string; proof: string; apiToken: string; expiresAt: number };
        expect(body.apiToken).toBeTruthy();
        expect(setCookie).not.toContain(body.apiToken);
        return { cookie: setCookie.split(';')[0]!, ...body };
    };
    const identityStatus = (token: string) =>
        fetch(`${origin}/v1/identity`, {
            headers: {
                origin,
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
            },
        }).then(r => r.status);

    const first = await signIn();
    const second = await signIn();
    const firstHeaders = { origin, cookie: first.cookie, 'x-clowdy-proof': first.proof };

    // Both session apiTokens work on /v1/* and never show up in Desktop & CLI credentials.
    expect(await identityStatus(first.apiToken)).toBe(200);
    expect(await identityStatus(second.apiToken)).toBe(200);
    const listedCredentials = (await (await fetch(`${origin}/auth/credentials`, { headers: firstHeaders })).json()) as {
        id: string;
    }[];
    expect(listedCredentials).toHaveLength(1);
    expect(listedCredentials.some(row => row.id.startsWith('bs:'))).toBe(false);

    // Calling GET /auth/session across tabs within the same ms mints fresh apiTokens without evicting the newest, up to the cap of 10.
    const issuedTokens: string[] = [first.apiToken];
    const issuedCsrfs: string[] = [first.csrf];
    let latestCsrf = first.csrf;
    const fixedNow = Date.now();
    const sameMsClock = spyOn(Date, 'now').mockReturnValue(fixedNow);
    try {
        for (let i = 0; i < 10; i++) {
            const res = await fetch(`${origin}/auth/session`, { headers: firstHeaders });
            expect(res.status).toBe(200);
            const body = (await res.json()) as { csrf: string; apiToken: string };
            expect(body.apiToken).toBeTruthy();
            latestCsrf = body.csrf;
            issuedTokens.push(body.apiToken);
            issuedCsrfs.push(body.csrf);
        }
    } finally {
        sameMsClock.mockRestore();
    }
    // The 1st token was evicted by the 11th; the 2nd and 11th (newest 10) still authenticate.
    expect(await identityStatus(issuedTokens[0]!)).toBe(401);
    expect(await identityStatus(issuedTokens[1]!)).toBe(200);
    expect(await identityStatus(issuedTokens[10]!)).toBe(200);

    // Concurrent tabs keep their CSRF tokens up to the cap of 10, while the evicted 1st and forged tokens return 403.
    const checkCsrf = (token: string) =>
        fetch(`${origin}/auth/desktop/grant`, {
            method: 'POST',
            headers: { ...firstHeaders, 'x-clowdy-csrf': token, 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'missing', state: 'x'.repeat(43) }),
        }).then(r => r.status);
    expect(await checkCsrf(issuedCsrfs[0]!)).toBe(403);
    expect(await checkCsrf('wrong-csrf')).toBe(403);
    expect(await checkCsrf(issuedCsrfs[1]!)).toBe(409);
    expect(await checkCsrf(issuedCsrfs[10]!)).toBe(409);

    // GET /auth/session/token mints an API bearer without rotating or evicting existing CSRF tokens.
    const tokenRes = await fetch(`${origin}/auth/session/token`, { headers: firstHeaders });
    expect(tokenRes.status).toBe(200);
    const tokenBody = (await tokenRes.json()) as { apiToken: string; csrf?: string };
    expect(tokenBody.apiToken).toBeTruthy();
    expect(tokenBody.csrf).toBeUndefined();
    expect(await identityStatus(tokenBody.apiToken)).toBe(200);
    expect(await checkCsrf(issuedCsrfs[1]!)).toBe(409);
    expect(await checkCsrf(issuedCsrfs[10]!)).toBe(409);

    // Wildcard session ID passed to revoke does not touch other sessions' tokens.
    await store.db.write(tx => auth.revoke(tx, local.user.id, '%'));
    expect(await identityStatus(issuedTokens[10]!)).toBe(200);
    expect(await identityStatus(second.apiToken)).toBe(200);

    // Logging out the first session revokes all of its apiTokens immediately while leaving the second session and desktop credential intact.
    const logout = await fetch(`${origin}/auth/logout`, {
        method: 'POST',
        headers: { ...firstHeaders, 'x-clowdy-csrf': latestCsrf, 'content-type': 'application/json' },
        body: '{}',
    });
    expect(logout.status).toBe(200);
    expect(await identityStatus(issuedTokens[1]!)).toBe(401);
    expect(await identityStatus(issuedTokens[10]!)).toBe(401);
    expect(await identityStatus(second.apiToken)).toBe(200);
    expect(await identityStatus(desktopCred.token)).toBe(200);

    // Expiry stops the second session's apiToken immediately.
    const now = Date.now();
    const clock = spyOn(Date, 'now').mockReturnValue(now + 8 * 86400000);
    try {
        expect(await identityStatus(second.apiToken)).toBe(401);
    } finally {
        clock.mockRestore();
    }

    // revokeAll revokes every remaining browser session apiToken and client credential.
    const third = await signIn();
    expect(await identityStatus(third.apiToken)).toBe(200);
    await store.db.write(tx => auth.revokeAll(tx, local.user.id));
    expect(await identityStatus(third.apiToken)).toBe(401);
    expect(await identityStatus(desktopCred.token)).toBe(401);
});

// Break: accept Origin when web is absent, accept mismatched Origin or publicOrigin, or accept non-client credentials with Origin.
test('/v1/* enforces same-origin Origin when web or publicOrigin is active and rejects Origin otherwise', async () => {
    const { store, local } = await fixture();
    const worker = await store.db.write(tx =>
        store.issue(tx, { backendId: store.backendId, kind: 'worker', machineId: 'm1' })
    );

    // Without web or publicOrigin, even a same-origin Origin header is rejected with 403.
    const noWeb = startBackend(store);
    cleanup.push(() => noWeb.stop(true));
    const noWebOrigin = `http://127.0.0.1:${noWeb.port}`;
    expect(
        (
            await fetch(`${noWebOrigin}/v1/identity`, {
                headers: {
                    origin: noWebOrigin,
                    authorization: `Bearer ${local.client.token}`,
                    'x-clowdy-backend-protocol': '1',
                },
            })
        ).status
    ).toBe(403);
    // Native requests without Origin still succeed.
    expect(
        (
            await fetch(`${noWebOrigin}/v1/identity`, {
                headers: {
                    authorization: `Bearer ${local.client.token}`,
                    'x-clowdy-backend-protocol': '1',
                },
            })
        ).status
    ).toBe(200);

    // With web + trustProxy + publicOrigin, Origin must match both request origin (honoring x-forwarded-proto) and publicOrigin.
    const proxied = startBackend(store, {
        web: { respond: () => undefined },
        trustProxy: true,
        allowedHosts: ['clowdy.example'],
        publicAuth: { config: { registration: false, publicOrigin: 'https://clowdy.example' } },
    });
    cleanup.push(() => proxied.stop(true));
    const proxiedUrl = `http://127.0.0.1:${proxied.port}/v1/identity`;
    const callProxied = (headers: Record<string, string>) =>
        fetch(proxiedUrl, {
            headers: {
                authorization: `Bearer ${local.client.token}`,
                'x-clowdy-backend-protocol': '1',
                ...headers,
            },
        }).then(r => r.status);

    expect(
        await callProxied({
            host: 'clowdy.example',
            origin: 'https://clowdy.example',
            'x-forwarded-proto': 'https',
        })
    ).toBe(200);
    // Plain http Origin or mismatched Origin or missing forwarded https are rejected with 403.
    expect(await callProxied({ host: 'clowdy.example', origin: 'https://clowdy.example' })).toBe(403);
    expect(
        await callProxied({
            host: 'clowdy.example',
            origin: 'http://clowdy.example',
            'x-forwarded-proto': 'https',
        })
    ).toBe(403);
    expect(
        await callProxied({
            host: 'clowdy.example',
            origin: 'https://evil.example',
            'x-forwarded-proto': 'https',
        })
    ).toBe(403);
    // Admin and worker credentials are rejected when Origin is present.
    expect(
        await callProxied({
            host: 'clowdy.example',
            origin: 'https://clowdy.example',
            'x-forwarded-proto': 'https',
            authorization: `Bearer ${local.admin.token}`,
        })
    ).toBe(403);
    expect(
        await callProxied({
            host: 'clowdy.example',
            origin: 'https://clowdy.example',
            'x-forwarded-proto': 'https',
            authorization: `Bearer ${worker.token}`,
        })
    ).toBe(403);
});

// Break: require Authorization/protocol header on browser WS upgrades, echo clowdy.token.* back, or allow mismatched Origin.
test('browser WebSocket upgrades on /v1/interactive and tunneled daemon interactive use Sec-WebSocket-Protocol token and echo only the app subprotocol', async () => {
    const { store, local, auth } = await fixture();
    const server = startBackend(store, { web: { respond: () => undefined } });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const wsOrigin = origin.replace(/^http/, 'ws');

    // Enroll a live local daemon as a machine so the tunneled interactive WebSocket runs end-to-end.
    const h = await startHarness();
    cleanup.push(() => h.stop());
    const machines = new BackendMachines(store);
    const pairing = await store.db.write(tx => machines.createPairing(tx, local.client.principal));
    const paired = await h.fetch('/v1/backend-worker/pair', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: origin, code: pairing.code, name: 'Browser Target' }),
    });
    expect(paired.status).toBe(200);
    const { machine } = (await paired.json()) as { machine: { id: string } };

    // Set up password login and mint a browser session apiToken.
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
    const { proof, csrf, apiToken } = (await login.json()) as { proof: string; csrf: string; apiToken: string };

    const workerStore = new WorkerStore(h.config.dataDir);
    const enrolledWorker = workerStore.membership(store.backendId)!;
    workerStore.close();
    const trust = new BackendClientTrust(store);
    await store.db.write(async tx => {
        await machines.update(tx, local.client.principal, machine.id, { controllerRequired: true }, true);
        const credential = await tx.one<{ id: string }>('SELECT id FROM credential_lifecycle WHERE hash=$1', [
            digest(apiToken),
        ]);
        const pending = await trust.request(tx, local.user.id, credential!.id, { name: 'Browser client' });
        const issued = await trust.physicalCode(tx, enrolledWorker.token, pending.id);
        expect(await trust.confirm(tx, local.user.id, credential!.id, pending.id, issued.code)).toBe(true);
    });

    // Wait for the workspace tunnel to be ready using the browser apiToken.
    let tunnelReady = false;
    for (let i = 0; i < 150; i++) {
        const health = await fetch(`${origin}/v1/machines/${machine.id}/daemon/v1/health`, {
            headers: {
                origin,
                authorization: `Bearer ${apiToken}`,
                'x-clowdy-backend-protocol': '1',
            },
        });
        if (health.ok) {
            tunnelReady = true;
            break;
        }
        await Bun.sleep(20);
    }
    expect(tunnelReady).toBe(true);

    const openBrowserSocket = async (path: string) => {
        const frames: Record<string, unknown>[] = [];
        const socket = new WebSocket(`${wsOrigin}${path}`, {
            protocols: [INTERACTIVE_SUBPROTOCOL, terminalTokenProtocol(apiToken)],
            headers: { origin },
        } as never);
        cleanup.push(() => socket.close());
        let failure = '';
        socket.onmessage = event => {
            if (typeof event.data === 'string') frames.push(JSON.parse(event.data));
        };
        socket.onclose = event => {
            failure = `closed:${event.code}:${event.reason}`;
        };
        socket.onerror = () => {
            failure = 'error';
        };
        await waitFor(() => socket.readyState === WebSocket.OPEN || failure !== '', `open ${path}`);
        if (socket.readyState !== WebSocket.OPEN) throw new Error(`Socket failed (${path}): ${failure}`);
        await waitFor(() => frames.some(frame => frame.type === 'ready'), `ready ${path}`);
        // Only the non-token app subprotocol is echoed back, never clowdy.token.*.
        expect(socket.protocol).toBe(INTERACTIVE_SUBPROTOCOL);
        return { socket, frames };
    };

    // 1. Direct backend /v1/interactive?protocol=1
    const backendWs = await openBrowserSocket('/v1/interactive?protocol=1');
    const backendReqId = crypto.randomUUID();
    backendWs.socket.send(
        JSON.stringify({
            v: 1,
            type: 'request',
            id: backendReqId,
            lane: 'interactive',
            method: 'GET',
            path: '/v1/identity',
        })
    );
    await waitFor(
        () => backendWs.frames.some(frame => frame.id === backendReqId && frame.type === 'response'),
        'backend interactive identity'
    );
    const identityFrame = backendWs.frames.find(frame => frame.id === backendReqId && frame.type === 'response') as {
        status: number;
        body: { principal: { userId: string } };
    };
    expect(identityFrame.status).toBe(200);
    expect(identityFrame.body.principal.userId).toBe(local.user.id);

    // 2. Tunneled daemon /v1/machines/:id/daemon/v1/interactive?protocol=2 (matches InteractiveSocket)
    const daemonWs = await openBrowserSocket(`/v1/machines/${machine.id}/daemon/v1/interactive?protocol=2`);
    const daemonReqId = crypto.randomUUID();
    daemonWs.socket.send(
        JSON.stringify({
            v: 1,
            type: 'request',
            id: daemonReqId,
            lane: 'interactive',
            method: 'GET',
            path: '/v1/health',
        })
    );
    await waitFor(
        () => daemonWs.frames.some(frame => frame.id === daemonReqId && frame.type === 'response'),
        'daemon interactive health'
    );
    const healthFrame = daemonWs.frames.find(frame => frame.id === daemonReqId && frame.type === 'response') as {
        status: number;
    };
    expect(healthFrame.status).toBe(200);

    // Mismatched Origin and wrong protocol version are refused before upgrade.
    const badOrigin = await fetch(`${origin}/v1/interactive?protocol=1`, {
        headers: {
            origin: 'http://evil.invalid',
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-protocol': `${INTERACTIVE_SUBPROTOCOL}, ${terminalTokenProtocol(apiToken)}`,
        },
    });
    expect(badOrigin.status).toBe(403);
    const badProtocol = await fetch(`${origin}/v1/interactive?protocol=99`, {
        headers: {
            origin,
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-protocol': `${INTERACTIVE_SUBPROTOCOL}, ${terminalTokenProtocol(apiToken)}`,
        },
    });
    expect(badProtocol.status).toBe(426);
    const badTunnelProtocol = await fetch(`${origin}/v1/machines/${machine.id}/daemon/v1/interactive?protocol=99`, {
        headers: {
            origin,
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-protocol': `${INTERACTIVE_SUBPROTOCOL}, ${terminalTokenProtocol(apiToken)}`,
        },
    });
    expect(badTunnelProtocol.status).toBe(426);
    const wrongSubprotocol = await fetch(`${origin}/v1/interactive`, {
        headers: {
            origin,
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-protocol': `clowdy.terminal.v1, ${terminalTokenProtocol(apiToken)}`,
        },
    });
    expect(wrongSubprotocol.status).toBe(426);
    const nonWsUpgrade = await fetch(`${origin}/v1/identity`, {
        headers: {
            origin,
            upgrade: 'websocket',
            connection: 'Upgrade',
            'sec-websocket-protocol': `${INTERACTIVE_SUBPROTOCOL}, ${terminalTokenProtocol(apiToken)}`,
        },
    });
    expect(nonWsUpgrade.status).toBe(426);

    // Revoking the session closes/denies subsequent interactive traffic immediately.
    expect(
        (
            await fetch(`${origin}/auth/logout`, {
                method: 'POST',
                headers: {
                    origin,
                    cookie,
                    'x-clowdy-proof': proof,
                    'x-clowdy-csrf': csrf,
                    'content-type': 'application/json',
                },
                body: '{}',
            })
        ).status
    ).toBe(200);
    const afterLogoutId = crypto.randomUUID();
    backendWs.socket.send(
        JSON.stringify({
            v: 1,
            type: 'request',
            id: afterLogoutId,
            lane: 'interactive',
            method: 'GET',
            path: '/v1/identity',
        })
    );
    await waitFor(() => backendWs.socket.readyState !== WebSocket.OPEN, 'backend interactive closed after logout');
});

// Break: keep 16MB/200-file limits, shadow /auth/* or /v1/* or missing extensions, or omit required CSP directives.
test('loadBackendWeb supports bundles over 16MB/200 files, serves SPA fallback safely, and sets updated CSP', async () => {
    const { store } = await fixture();
    const webDir = mkdtempSync(join(tmpdir(), 'clowdy-web-large-'));
    cleanup.push(() => rmSync(webDir, { recursive: true, force: true }));
    mkdirSync(join(webDir, 'assets'));
    const indexHtml = '<!doctype html><html><body><div id="root"></div></body></html>';
    writeFileSync(join(webDir, 'index.html'), indexHtml);
    // Exceed both old limits: >200 files and >16 MiB total size.
    for (let i = 0; i < 205; i++) writeFileSync(join(webDir, `assets/chunk-${i}.js`), `export const n=${i};`);
    writeFileSync(join(webDir, 'assets/large-bundle.js'), Buffer.alloc(17 * 1024 * 1024, 0x20));

    const web = loadBackendWeb(webDir);
    expect(web).toBeDefined();
    const server = startBackend(store, { web });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;

    // SPA routes return index.html with the updated CSP.
    for (const path of [
        '/',
        '/spaces/spc_1/chats/cht_1',
        '/machines',
        '/settings/account',
        '/o/c343d5/spaces/space_1',
        '/organizations',
        '/account',
    ]) {
        const res = await fetch(`${origin}${path}`);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe(indexHtml);
        const csp = res.headers.get('content-security-policy') ?? '';
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
        expect(csp).toContain("style-src 'self' 'unsafe-inline'");
        expect(csp).not.toContain("'sha256-");
        expect(csp).toContain("img-src 'self' data: blob: https://gravatar.com");
        expect(csp).toContain("connect-src 'self' blob: ws: wss:");
        expect(csp).toContain("frame-src 'self' blob:");
        expect(csp).toContain("worker-src 'self' blob:");
        expect(csp).toContain("media-src 'self' blob:");
        expect(csp).toContain("base-uri 'none'");
        expect(csp).toContain("form-action 'none'");
        expect(csp).toContain("frame-ancestors 'none'");
    }

    // Large asset and >200th chunk are served directly.
    const large = await fetch(`${origin}/assets/large-bundle.js`, { method: 'HEAD' });
    expect(large.status).toBe(200);
    expect(large.headers.get('content-length')).toBe(String(17 * 1024 * 1024));
    expect((await fetch(`${origin}/assets/chunk-204.js`)).status).toBe(200);

    // Reserved prefixes (/auth/*, /v1/*, /assets/*) and missing files with extensions are never shadowed.
    expect((await fetch(`${origin}/auth/capabilities`, { headers: { origin } })).status).toBe(200);
    expect((await fetch(`${origin}/auth/unknown`, { headers: { origin } })).status).toBe(401);
    expect((await fetch(`${origin}/v1/identity`)).status).toBe(426);
    expect((await fetch(`${origin}/v1/unknown`)).status).toBe(426);
    expect((await fetch(`${origin}/assets/missing.js`)).status).toBe(426);
    expect((await fetch(`${origin}/missing.js`)).status).toBe(426);
    expect((await fetch(`${origin}/missing.css`)).status).toBe(426);
    expect((await fetch(`${origin}/missing.png`)).status).toBe(426);
    expect((await fetch(`${origin}/.env`)).status).toBe(426);
});

// Distinct from account-wide reset: preserve the requesting browser and its renewed bearers.
test('sign out others preserves the current browser and ends other browser and desktop sessions atomically', async () => {
    const { store, local, auth } = await fixture();
    const origin = 'http://localhost:1234';
    const first = await store.db.write(tx => auth.openSession(tx, local.user.id, origin));
    const second = await store.db.write(tx => auth.openSession(tx, local.user.id, origin));
    const refreshed = await store.db.write(tx => auth.issueSessionToken(tx, local.user.id, first.id, first.expiresAt));
    const worker = await store.db.write(tx =>
        store.issue(tx, { backendId: store.backendId, kind: 'worker', machineId: 'worker' })
    );
    await store.db.write(async tx => {
        const current = await auth.clientIdentity(tx, local.user.id, refreshed);
        expect(current).toEqual({ id: first.id, kind: 'browser' });
        await auth.revokeOthers(tx, local.user.id, current);
    });
    expect(await store.db.write(tx => auth.sessions(tx, local.user.id, first.id))).toEqual([
        { id: first.id, expiresAt: first.expiresAt, current: true },
    ]);
    expect((await store.db.write(tx => store.authenticate(tx, refreshed))).kind).toBe('client');
    expect((await store.db.write(tx => store.authenticate(tx, first.apiToken))).kind).toBe('client');
    await expect(store.db.write(tx => store.authenticate(tx, second.apiToken))).rejects.toThrow();
    await expect(store.db.write(tx => store.authenticate(tx, local.client.token))).rejects.toThrow();
    expect((await store.db.write(tx => store.authenticate(tx, worker.token))).kind).toBe('worker');
});

test('sign out others preserves the current desktop while ending browser sessions and sibling desktop credentials', async () => {
    const { store, local, auth } = await fixture();
    const browser = await store.db.write(tx => auth.openSession(tx, local.user.id, 'http://localhost:1234'));
    const sibling = await store.db.write(tx => store.issue(tx, local.client.principal));
    await store.db.write(async tx => {
        const current = await auth.clientIdentity(tx, local.user.id, local.client.token);
        expect(current.kind).toBe('desktop');
        await auth.revokeOthers(tx, local.user.id, current);
        expect(await auth.credentials(tx, local.user.id, current.id)).toEqual([
            { id: current.id, expiresAt: null, current: true },
        ]);
    });
    expect((await store.db.write(tx => store.authenticate(tx, local.client.token))).kind).toBe('client');
    await expect(store.db.write(tx => store.authenticate(tx, sibling.token))).rejects.toThrow();
    await expect(store.db.write(tx => store.authenticate(tx, browser.apiToken))).rejects.toThrow();
});

test('desktop session endpoints include browser sessions and scope individual and other-session revocation to the caller', async () => {
    const { store, local, auth } = await fixture();
    const server = startBackend(store);
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;
    const browser = await store.db.write(tx => auth.openSession(tx, local.user.id, origin));
    const foreign = await store.db.write(tx => store.createUser(tx, local.admin.principal, 'Other account'));
    const foreignBrowser = await store.db.write(tx => auth.openSession(tx, foreign.user.id, origin));
    const call = (path: string, body?: unknown, token = local.client.token) =>
        fetch(origin + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
                authorization: `Bearer ${token}`,
                'x-clowdy-backend-protocol': '1',
                'content-type': 'application/json',
            },
            ...(body !== undefined && { body: JSON.stringify(body) }),
        });
    expect(await (await call('/v1/sessions')).json()).toEqual([
        { id: browser.id, expiresAt: browser.expiresAt, current: false },
    ]);
    expect(await (await call('/v1/credentials')).json()).toEqual([expect.objectContaining({ current: true })]);
    expect((await call('/v1/sessions', undefined, local.admin.token)).status).toBe(403);
    expect((await call('/v1/sessions/revoke', { id: foreignBrowser.id })).status).toBe(200);
    expect((await store.db.write(tx => store.authenticate(tx, foreignBrowser.apiToken))).kind).toBe('client');
    expect((await call('/v1/sessions/revoke', { id: browser.id })).status).toBe(200);
    await expect(store.db.write(tx => store.authenticate(tx, browser.apiToken))).rejects.toThrow();
    const sibling = await store.db.write(tx => store.issue(tx, local.client.principal));
    expect((await call('/v1/sessions/revoke-others', {})).status).toBe(200);
    expect((await call('/v1/identity')).status).toBe(200);
    await expect(store.db.write(tx => store.authenticate(tx, sibling.token))).rejects.toThrow();
    expect((await store.db.write(tx => store.authenticate(tx, foreignBrowser.apiToken))).kind).toBe('client');
});
