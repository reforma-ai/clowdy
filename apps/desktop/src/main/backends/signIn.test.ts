import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { BackendPool } from './client';
import { BackendSecrets } from './secrets';
import { BackendService } from './service';
import { consentUrl, DesktopSignIn } from './signIn';
import { ConnectionStore } from './store';

import type { SecureStorage } from '../remote/directSecrets';
import type { DaemonCall } from './localBackend';

const ISSUED = `issued_${'abcdefghij'.repeat(4)}`;
const ISSUED_AGAIN = `again_${'abcdefghij'.repeat(4)}`;
const CODE = 'ABCD-2345';
const ID = '00000000-0000-4000-8000-000000000001';
const POLL_SECRET = `poll_${'0123456789'.repeat(4)}`;

/** The system keychain; `locked` makes it refuse, as a locked keychain does. */
const keychain = { locked: false };
const storage: SecureStorage = {
    isAsyncEncryptionAvailable: async () => !keychain.locked,
    encryptStringAsync: async value => Buffer.from([...value].reverse().join('')),
    decryptStringAsync: async value => ({ result: [...value.toString()].reverse().join('') }),
};

type PollAnswer = { status: number; body: unknown } | ((state: string) => { status: number; body: unknown });

interface SeenRequest {
    url: string;
    headers: IncomingMessage['headers'];
    body: Record<string, unknown>;
}

/** A synthetic backend with the native `/auth/desktop/*` routes of `auth-contract.md` and a client identity for the issued credential. */
interface AuthFake {
    url: string;
    seen: SeenRequest[];
    /** The backend id `start` answers with. */
    startBackendId: string;
    /** Answers to the next polls, in order; once empty, polls stay pending. */
    polls: PollAnswer[];
    /** When set, the next poll waits for it before answering. */
    hold?: Promise<void>;
    /** Resolves when a poll arrives. */
    pollArrived: () => Promise<void>;
    /** Leaves `verificationCode` out of `start`, as a backend from before the code does. */
    noCode?: boolean;
    /** Client credentials the backend accepts; issued ones are added by `complete`. */
    valid: Set<string>;
    /** Credentials that revoked themselves, in order. */
    revoked: string[];
    /** Overrides the answer of `/v1/session/revoke`. */
    revokeAnswer?: { status: number; body: unknown };
    stop(): Promise<void>;
}

const complete =
    (overrides: Record<string, unknown> = {}, token = ISSUED) =>
    (state: string) => {
        fake.valid.add(token);

        return {
            status: 200,
            body: {
                status: 'complete',
                backendId: 'remote-backend',
                state,
                credential: { token, principal: { backendId: 'remote-backend', kind: 'client', userId: 'u1' } },
                expiresAt: Date.now() + 90 * 86_400_000,
                ...overrides,
            },
        };
    };

async function authBackend(): Promise<AuthFake> {
    const fake = {
        seen: [],
        polls: [],
        startBackendId: 'remote-backend',
        valid: new Set<string>(),
        revoked: [],
    } as unknown as AuthFake & { server: Server };
    let arrived: (() => void) | undefined;

    fake.pollArrived = () => new Promise(resolve => (arrived = resolve));
    fake.server = createServer(async (request, response) => {
        let text = '';

        for await (const chunk of request) text += chunk;

        const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};

        fake.seen.push({ url: request.url ?? '', headers: request.headers, body });

        const send = (status: number, value: unknown) => {
            response.writeHead(status, { 'content-type': 'application/json' });
            response.end(JSON.stringify(value));
        };

        if (request.url === '/auth/desktop/start') {
            return send(200, {
                id: ID,
                pollSecret: POLL_SECRET,
                state: body.state,
                backendId: fake.startBackendId,
                ...(!fake.noCode && { verificationCode: CODE }),
                expiresAt: Date.now() + 300_000,
            });
        }

        if (request.url === '/auth/desktop/poll') {
            arrived?.();

            if (fake.hold) await fake.hold;

            const next = fake.polls.shift() ?? { status: 200, body: { status: 'pending' } };

            const answer = typeof next === 'function' ? next(body.state as string) : next;

            return send(answer.status, answer.body);
        }

        if (request.url === '/auth/desktop/cancel') return send(200, { status: 'cancelled' });

        const bearer = request.headers.authorization?.replace(/^Bearer /, '');

        if (request.url === '/v1/session/revoke' && request.method === 'POST') {
            if (fake.revokeAnswer) return send(fake.revokeAnswer.status, fake.revokeAnswer.body);

            if (!bearer || !fake.valid.delete(bearer)) return send(401, { error: 'unauthorized' });

            fake.revoked.push(bearer);

            return send(200, { ok: true });
        }

        if (bearer && fake.valid.has(bearer)) {
            if (request.url === '/v1/identity') {
                return send(200, {
                    backendId: 'remote-backend',
                    protocol: 1,
                    principal: { backendId: 'remote-backend', kind: 'client', userId: 'u1' },
                });
            }

            if (request.url === '/v1/users') return send(200, [{ id: 'u1', name: 'Alice' }]);
        }

        send(401, { error: 'unauthorized' });
    });
    await new Promise<void>(resolve => fake.server.listen(0, '127.0.0.1', resolve));
    fake.url = `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`;
    fake.stop = () => new Promise(resolve => fake.server.close(() => resolve()));

    return fake;
}

let dir: string;
let fake: AuthFake;

beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'clowdy-backend-sign-in-'));
    fake = await authBackend();
});
afterEach(async () => {
    await fake.stop();
    await rm(dir, { recursive: true, force: true });
});

const shortWait = (_ms: number, signal: AbortSignal) =>
    new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 5);

        signal.addEventListener('abort', () => {
            clearTimeout(timer);
            resolve();
        });
    });

async function service(options: { localBackendId?: string; cloudUrl?: string; previousCloudUrl?: string } = {}) {
    const store = new ConnectionStore(dir);
    const secrets = new BackendSecrets(path.join(dir, 'secrets'), storage);
    const opened: string[] = [];
    const daemonCalls: string[] = [];
    const daemon: DaemonCall = async (method, urlPath) => {
        daemonCalls.push(`${method} ${urlPath}`);

        return { status: 200, body: { memberships: [], links: [] } };
    };

    await store.load();
    if (options.previousCloudUrl) {
        await store.save({
            id: 'cloud',
            name: 'Clowdy Cloud',
            url: options.previousCloudUrl,
            ca: null,
            backendId: 'remote-backend',
            userId: 'u1',
        });
        await secrets.save('cloud', ISSUED);
        fake.valid.add(ISSUED);
    }

    const instance = new BackendService({
        store,
        secrets,
        ...(options.cloudUrl && { cloud: { url: options.cloudUrl } }),
        daemon: async () => daemon,
        pool: new BackendPool(),
        startLocal: async () =>
            options.localBackendId
                ? {
                      kind: 'running',
                      launched: false,
                      endpoint: { backendId: options.localBackendId, port: 1, url: 'http://127.0.0.1:1', pid: 1 },
                      credentials: { token: `local_${'x'.repeat(30)}`, userId: 'u0', userName: 'Me' },
                  }
                : { kind: 'unavailable', detail: 'No local backend' },
        openBrowser: async url => void opened.push(url),
        wait: shortWait,
    });

    await instance.start();

    return { instance, store, opened, daemonCalls };
}

const desktopRoutes = () => fake.seen.filter(request => request.url.startsWith('/auth/desktop/'));

describe('browser sign-in', () => {
    test('opens only the transaction id and state, polls with the proof, and saves the credential in protected storage', async () => {
        const { instance, opened, store } = await service();

        fake.polls.push({ status: 200, body: { status: 'pending' } }, complete());

        const connection = await instance.signIn({ name: 'Team', url: fake.url });
        const [start] = desktopRoutes();
        const state = start!.body.state as string;

        expect(state).toMatch(/^[A-Za-z0-9_-]{32,128}$/);
        const openedUrl = new URL(opened[0]!);
        expect(`${openedUrl.origin}${openedUrl.pathname}`).toBe(`${fake.url}/`);
        expect(openedUrl.searchParams.get('desktop')).toBe(ID);
        expect(openedUrl.searchParams.get('state')).toBe(state);
        expect(Number(openedUrl.searchParams.get('port'))).toBeGreaterThanOrEqual(1024);
        expect(opened[0]).not.toContain(POLL_SECRET);

        // Native routes: no Origin, no bearer, the protocol header and a JSON body.
        for (const request of desktopRoutes()) {
            expect(request.headers.origin).toBeUndefined();
            expect(request.headers.authorization).toBeUndefined();
            expect(request.headers['x-clowdy-backend-protocol']).toBe('1');
            expect(request.headers['content-type']).toBe('application/json');
        }

        const polls = desktopRoutes().filter(request => request.url === '/auth/desktop/poll');

        expect(polls).toHaveLength(2);
        expect(polls[0]!.body).toEqual({ id: ID, pollSecret: POLL_SECRET, state });

        expect(connection).toMatchObject({
            kind: 'remote',
            name: 'Team',
            url: fake.url,
            backendId: 'remote-backend',
            user: { id: 'u1', name: 'Alice' },
            status: 'connected',
        });
        expect(JSON.stringify(connection)).not.toContain(ISSUED);
        expect(JSON.stringify(await instance.list())).not.toContain(ISSUED);

        const listed = await readFile(store.file, 'utf8');

        expect(listed).not.toContain(ISSUED);
        expect(listed).not.toContain(POLL_SECRET);

        const secret = await readFile(path.join(dir, 'secrets', `${connection.id}.secret`), 'utf8');

        expect(secret).not.toContain(ISSUED);
        expect([...secret].reverse().join('')).toBe(ISSUED);

        // The saved credential is the one main now sends.
        await expect(
            instance.request({ connectionId: connection.id, method: 'GET', path: '/v1/identity' })
        ).resolves.toMatchObject({ ok: true });
    });

    test.each([
        ['another backend', { backendId: 'other-backend' }],
        ['another state', { state: 'x'.repeat(43) }],
        [
            'a worker credential',
            {
                credential: {
                    token: ISSUED,
                    principal: { backendId: 'remote-backend', kind: 'worker', machineId: 'm1' },
                },
            },
        ],
        [
            'a credential of another backend',
            { credential: { token: ISSUED, principal: { backendId: 'other', kind: 'client', userId: 'u1' } } },
        ],
    ])('refuses a completion for %s and saves nothing', async (_name, overrides) => {
        const { instance, store } = await service();

        fake.polls.push(complete(overrides));

        await expect(instance.signIn({ name: 'Team', url: fake.url })).rejects.toThrow(
            'The backend answered with a credential for another sign-in'
        );
        expect(store.list()).toEqual([]);
        await expect(readdir(path.join(dir, 'secrets'))).rejects.toThrow();
        // The backend issued it, so it is revoked rather than left valid.
        expect(fake.revoked).toEqual([ISSUED]);
    });

    test('cancel while waiting drops the transaction with its proof and saves nothing', async () => {
        const { instance, store } = await service();
        const arrived = fake.pollArrived();
        const signIn = instance.signIn({ name: 'Team', url: fake.url });

        signIn.catch(() => undefined);
        await arrived;

        await expect(instance.cancelSignIn()).resolves.toBe(true);
        await expect(signIn).rejects.toThrow('The sign-in was cancelled');

        const cancel = desktopRoutes().find(request => request.url === '/auth/desktop/cancel');

        expect(cancel?.body).toMatchObject({ id: ID, pollSecret: POLL_SECRET });
        expect(store.list()).toEqual([]);
        await expect(instance.cancelSignIn()).resolves.toBe(false);
    });

    test('a completion already on its way wins over cancel: the credential is saved, not thrown away', async () => {
        const { instance, store } = await service();
        let release = () => undefined as void;

        fake.hold = new Promise(resolve => (release = resolve));
        fake.polls.push(complete());

        const arrived = fake.pollArrived();
        const signIn = instance.signIn({ name: 'Team', url: fake.url });

        await arrived;

        const cancelled = instance.cancelSignIn();

        release();

        await expect(cancelled).resolves.toBe(false);
        await expect(signIn).resolves.toMatchObject({ status: 'connected' });
        expect(store.list()).toHaveLength(1);
        expect(desktopRoutes().some(request => request.url === '/auth/desktop/cancel')).toBe(false);
    });

    test('a refused or expired transaction ends the sign-in', async () => {
        const { instance, store } = await service();

        fake.polls.push({ status: 401, body: { error: 'unauthorized' } });

        await expect(instance.signIn({ name: 'Team', url: fake.url })).rejects.toThrow('expired or was refused');
        expect(store.list()).toEqual([]);
    });

    test("refuses this computer's own backend before opening the browser", async () => {
        const { instance, opened } = await service({ localBackendId: 'remote-backend' });

        await expect(instance.signIn({ name: 'Team', url: fake.url })).rejects.toThrow("this computer's own backend");
        expect(opened).toEqual([]);
        expect(desktopRoutes().map(request => request.url)).toEqual(['/auth/desktop/start', '/auth/desktop/cancel']);
    });

    test('refuses an address that is not an https or loopback origin, before any request', async () => {
        const { instance } = await service();

        await expect(instance.signIn({ name: 'Team', url: 'http://backend.example' })).rejects.toThrow('https');
        await expect(instance.signIn({ name: 'Team', url: `${fake.url}/path` })).rejects.toThrow('only the address');
        expect(fake.seen).toEqual([]);
    });

    test('sign out revokes the credential on the backend, then forgets it; sign in again restores the connection', async () => {
        const { instance, store, daemonCalls } = await service();

        fake.polls.push(complete());

        const connection = await instance.signIn({ name: 'Team', url: fake.url });
        const signedOut = await instance.signOut(connection.id);

        expect(fake.revoked).toEqual([ISSUED]);
        expect(fake.seen.find(request => request.url === '/v1/session/revoke')?.headers.origin).toBeUndefined();
        expect(signedOut).toMatchObject({ id: connection.id, status: 'signedOut' });
        expect(store.list()).toHaveLength(1);
        await expect(readdir(path.join(dir, 'secrets'))).resolves.toEqual([]);
        await expect(
            instance.request({ connectionId: connection.id, method: 'GET', path: '/v1/identity' })
        ).resolves.toMatchObject({ ok: false, status: 401 });
        // This computer's machine enrollment is the daemon's: sign out does not ask it to leave.
        expect(daemonCalls).toEqual([]);

        fake.polls.push(complete({}, ISSUED_AGAIN));

        await expect(instance.signIn({ connectionId: connection.id })).resolves.toMatchObject({
            id: connection.id,
            status: 'connected',
        });
        expect(store.list()).toHaveLength(1);
    });

    test.each([
        ['offline', undefined],
        ['a server error', { status: 503, body: { error: 'unavailable' } }],
        ['a refusal other than 401', { status: 403, body: { error: 'forbidden' } }],
    ])(
        'sign out keeps the credential when the backend answers with %s, so it can be tried again',
        async (_name, answer) => {
            const { instance } = await service();

            fake.polls.push(complete());

            const connection = await instance.signIn({ name: 'Team', url: fake.url });

            if (answer) fake.revokeAnswer = answer;
            else await fake.stop();

            await expect(instance.signOut(connection.id)).rejects.toThrow("Couldn't sign out on the backend");
            await expect(readdir(path.join(dir, 'secrets'))).resolves.toEqual([`${connection.id}.secret`]);
            expect((await instance.list()).find(c => c.id === connection.id)?.status).not.toBe('signedOut');

            if (!answer) fake = await authBackend();
        }
    );

    test('a backend that no longer knows the credential (401) counts as revoked', async () => {
        const { instance } = await service();

        fake.polls.push(complete());

        const connection = await instance.signIn({ name: 'Team', url: fake.url });

        fake.valid.delete(ISSUED);

        await expect(instance.signOut(connection.id)).resolves.toMatchObject({ status: 'signedOut' });
        await expect(readdir(path.join(dir, 'secrets'))).resolves.toEqual([]);
    });

    test('a credential that cannot be unlocked is forgotten without being sent', async () => {
        const { instance } = await service();

        fake.polls.push(complete());

        const connection = await instance.signIn({ name: 'Team', url: fake.url });
        // A fresh service reads the file again, and the keychain now refuses it.
        keychain.locked = true;

        try {
            const again = await service();

            await expect(again.instance.signOut(connection.id)).resolves.toMatchObject({ status: 'signedOut' });
        } finally {
            keychain.locked = false;
        }

        expect(fake.revoked).toEqual([]);
        await expect(readdir(path.join(dir, 'secrets'))).resolves.toEqual([]);
    });

    test('signing in again saves the new credential, then revokes the one it replaced', async () => {
        const { instance } = await service();

        fake.polls.push(complete());

        const connection = await instance.signIn({ name: 'Team', url: fake.url });

        fake.polls.push(complete({}, ISSUED_AGAIN));

        await instance.signIn({ connectionId: connection.id });

        expect(fake.revoked).toEqual([ISSUED]);
        expect([...fake.valid]).toEqual([ISSUED_AGAIN]);
        await expect(
            instance.request({ connectionId: connection.id, method: 'GET', path: '/v1/identity' })
        ).resolves.toMatchObject({ ok: true });
    });

    test('a new sign-in as a member already listed replaces and revokes that connection credential', async () => {
        const { instance, store } = await service();

        fake.polls.push(complete());

        const first = await instance.signIn({ name: 'Team', url: fake.url });

        fake.polls.push(complete({}, ISSUED_AGAIN));

        await expect(instance.signIn({ name: 'Team again', url: fake.url })).resolves.toMatchObject({ id: first.id });
        expect(store.list()).toHaveLength(1);
        expect(fake.revoked).toEqual([ISSUED]);
    });

    test('signs in to the new Cloud address when the same account was saved at the previous address', async () => {
        const { instance, store } = await service({
            cloudUrl: fake.url,
            previousCloudUrl: 'http://127.0.0.1:1',
        });
        fake.polls.push(complete({}, ISSUED_AGAIN));

        await expect(instance.signIn({ connectionId: 'cloud' })).resolves.toMatchObject({
            id: 'cloud',
            status: 'connected',
            url: fake.url,
        });
        expect(store.get('cloud')?.url).toBe(fake.url);
        await expect(
            instance.request({ connectionId: 'cloud', method: 'GET', path: '/v1/identity' })
        ).resolves.toMatchObject({ ok: true });
        expect(fake.seen.at(-1)?.headers.authorization).toBe(`Bearer ${ISSUED_AGAIN}`);
        expect(fake.seen.some(request => request.headers.authorization === `Bearer ${ISSUED}`)).toBe(false);
    });

    test('restores access after verifying a Cloud account marked as rejected', async () => {
        const { instance, store } = await service({ cloudUrl: fake.url, previousCloudUrl: fake.url });
        await store.save({ ...store.get('cloud')!, identityRejected: true });
        fake.polls.push(complete({}, ISSUED_AGAIN));

        await instance.signIn({ connectionId: 'cloud' });

        await expect(
            instance.request({ connectionId: 'cloud', method: 'GET', path: '/v1/identity' })
        ).resolves.toMatchObject({ ok: true });
    });

    test('a locked keychain keeps the old credential, revokes the new one, and lets the sign-in be tried again', async () => {
        const { instance } = await service();

        fake.polls.push(complete());

        const connection = await instance.signIn({ name: 'Team', url: fake.url });

        fake.polls.push(complete({}, ISSUED_AGAIN));
        keychain.locked = true;

        try {
            await expect(instance.signIn({ connectionId: connection.id })).rejects.toThrow(
                'Secure storage is unavailable'
            );
        } finally {
            keychain.locked = false;
        }

        expect(fake.revoked).toEqual([ISSUED_AGAIN]);
        await expect(
            instance.request({ connectionId: connection.id, method: 'GET', path: '/v1/identity' })
        ).resolves.toMatchObject({ ok: true });
        expect(fake.seen.at(-1)?.headers.authorization).toBe(`Bearer ${ISSUED}`);
    });

    test('shows only the verification code while it waits, and clears it when the sign-in ends', async () => {
        const { instance, opened: pages } = await service();
        const seen: unknown[] = [];

        instance.onSignInChange(pending => seen.push(pending));
        fake.polls.push({ status: 200, body: { status: 'pending' } }, complete());

        const arrived = fake.pollArrived();
        const signIn = instance.signIn({ name: 'Team', url: fake.url });

        await arrived;

        await expect(instance.pendingSignIn()).resolves.toEqual({
            connectionId: null,
            url: fake.url,
            verificationCode: CODE,
            loopback: true,
            expiresAt: expect.any(Number),
        });

        await signIn;

        expect(seen).toEqual([expect.objectContaining({ verificationCode: CODE }), null]);
        expect(JSON.stringify(seen)).not.toContain(POLL_SECRET);
        expect(JSON.stringify(seen)).not.toContain(desktopRoutes()[0]!.body.state as string);
        expect(pages.join(' ')).not.toContain(CODE);
        await expect(instance.pendingSignIn()).resolves.toBeNull();
    });

    test('a backend whose start gives no verification code is refused before the browser opens', async () => {
        const { instance, opened: pages } = await service();

        fake.noCode = true;

        await expect(instance.signIn({ name: 'Team', url: fake.url })).rejects.toThrow('Update this backend');
        expect(pages).toEqual([]);
        expect(desktopRoutes().map(request => request.url)).toEqual(['/auth/desktop/start', '/auth/desktop/cancel']);
    });

    test('signing in again refuses an address that now answers as another backend, before the browser opens', async () => {
        const { instance, opened } = await service();

        fake.polls.push(complete());

        const connection = await instance.signIn({ name: 'Team', url: fake.url });

        fake.startBackendId = 'other-backend';
        opened.length = 0;

        await expect(instance.signIn({ connectionId: connection.id })).rejects.toThrow('another backend');
        expect(opened).toEqual([]);
        expect(desktopRoutes().at(-1)?.url).toBe('/auth/desktop/cancel');
    });

    test('the local connection has no sign-in or sign-out', async () => {
        const { instance } = await service();

        await expect(instance.signIn({ connectionId: 'local' })).rejects.toThrow('needs no sign-in');
        await expect(instance.signOut('local')).rejects.toThrow('needs no sign-in');
    });

    test('a backend without the browser routes says so', async () => {
        const { instance } = await service();
        const plain = createServer((_request, response) => {
            response.writeHead(404, { 'content-type': 'application/json' });
            response.end('{"error":"not_found"}');
        });

        await new Promise<void>(resolve => plain.listen(0, '127.0.0.1', resolve));

        try {
            const url = `http://127.0.0.1:${(plain.address() as { port: number }).port}`;

            await expect(instance.signIn({ name: 'Team', url })).rejects.toThrow('does not offer browser sign-in');
        } finally {
            await new Promise(resolve => plain.close(resolve));
        }
    });
    test('completes immediately via loopback callback with grant and rejects mismatched state', async () => {
        let openedUrl = '';
        const pool = new BackendPool();

        fake.polls.push(complete());

        const flow = new DesktopSignIn({
            url: fake.url,
            ca: null,
            checkBackend: () => undefined,
            call: (target, request) => pool.call(target, request),
            finish: async signed => signed,
            open: async url => {
                openedUrl = url;
                const parsed = new URL(url);
                const port = parsed.searchParams.get('port');
                const state = parsed.searchParams.get('state');

                // Mismatched state is rejected with 400 and does not consume the sign-in.
                const bad = await fetch(`http://127.0.0.1:${port}/callback?state=wrong&grant=${'g'.repeat(24)}`);
                expect(bad.status).toBe(400);

                // Valid state + grant triggers immediate completion poll carrying the grant and redirects back to the web app.
                const good = await fetch(
                    `http://127.0.0.1:${port}/callback?state=${encodeURIComponent(state!)}&grant=${'g'.repeat(24)}`,
                    { redirect: 'manual' }
                );
                expect(good.status).toBe(302);
                expect(good.headers.get('location')).toBe(`${fake.url}/desktop-authorize?completed=1`);
            },
            wait: (_ms, signal) =>
                new Promise(resolve => {
                    const timer = setTimeout(resolve, 60_000);
                    signal.addEventListener('abort', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                }),
        });

        const signed = await flow.done;
        expect(signed.token).toBe(ISSUED);
        expect(new URL(openedUrl).searchParams.get('port')).toBeTruthy();
        const poll = desktopRoutes().find(request => request.url === '/auth/desktop/poll');
        expect(poll?.body).toMatchObject({ id: ID, pollSecret: POLL_SECRET, grant: 'g'.repeat(24) });
    });

    test.each(['expired request', 'locked keychain'])('redirects to the failure page for %s', async failure => {
        const pool = new BackendPool();
        const expired = failure === 'expired request';

        fake.polls.push(expired ? { status: 409, body: { error: 'expired' } } : complete());

        const flow = new DesktopSignIn({
            url: fake.url,
            ca: null,
            checkBackend: () => undefined,
            call: (target, request) => pool.call(target, request),
            finish: async () => {
                throw new Error('Secure storage is unavailable');
            },
            open: async url => {
                const parsed = new URL(url);
                const port = parsed.searchParams.get('port');
                const state = parsed.searchParams.get('state');

                const failed = await fetch(
                    `http://127.0.0.1:${port}/callback?state=${encodeURIComponent(state!)}&grant=${'g'.repeat(24)}`,
                    { redirect: 'manual' }
                );
                expect(failed.status).toBe(302);
                expect(failed.headers.get('location')).toBe(`${fake.url}/desktop-authorize?failed=1`);
            },
            wait: (_ms, signal) =>
                new Promise(resolve => {
                    const timer = setTimeout(resolve, 60_000);
                    signal.addEventListener('abort', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                }),
        });

        await expect(flow.done).rejects.toThrow(expired ? 'expired or was refused' : 'Secure storage is unavailable');
    });

    test('includes port in consentUrl only when supplied', () => {
        expect(consentUrl('https://backend.example:8443', 'id-1', 'state_1', 54321)).toBe(
            'https://backend.example:8443/?desktop=id-1&state=state_1&port=54321'
        );
    });
});

describe('consentUrl', () => {
    test('is the root of the exact origin with only desktop and state', () => {
        expect(consentUrl('https://backend.example:8443', 'id-1', 'state_1')).toBe(
            'https://backend.example:8443/?desktop=id-1&state=state_1'
        );
    });
});
