import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { BackendAuth } from '../src/backend/auth';
import { MAIL_LOGO_CID } from '../src/backend/mailLetter';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { type RemotePrompt, setupRemoteAccess } from '../src/backend/worker/remoteSetup';
import { WorkerStore } from '../src/backend/worker/store';
import { interactiveClient } from './backend-interactive-helper';

import type { BackendMailer, BackendMailMessage } from '../src/backend/mail';

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function setupServerAndUser(mailer?: BackendMailer, publicOrigin?: string) {
    const backendDir = mkdtempSync(join(tmpdir(), 'clowdy-remote-backend-'));
    const workerDir = mkdtempSync(join(tmpdir(), 'clowdy-remote-worker-'));
    cleanup.push(
        () => rmSync(backendDir, { recursive: true, force: true }),
        () => rmSync(workerDir, { recursive: true, force: true })
    );

    const store = await BackendStore.openSqlite(backendDir);
    cleanup.push(() => store.close());
    const local = (await store.db.write(tx => store.bootstrap(tx)))!;
    const auth = new BackendAuth(store);
    await auth.setup(
        await store.db.write(tx => auth.setupLink(tx, local.admin.principal, local.user.id)),
        'alice',
        'a long synthetic password'
    );

    const server = startBackend(store, {
        web: { respond: () => undefined },
        ...(mailer && { publicAuth: { config: { registration: false, publicOrigin }, mailer } }),
    });
    cleanup.push(() => server.stop(true));
    const origin = `http://127.0.0.1:${server.port}`;

    const login = await fetch(`${origin}/auth/login`, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json' },
        body: JSON.stringify({ login: 'alice', password: 'a long synthetic password' }),
    });
    const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
    const { proof, csrf } = (await login.json()) as { csrf: string; proof: string };
    const browserHeaders = {
        origin,
        cookie,
        'x-clowdy-proof': proof,
        'x-clowdy-csrf': csrf,
        'content-type': 'application/json',
    };

    const workerStore = new WorkerStore(workerDir);
    cleanup.push(() => workerStore.close());

    return { store, local, origin, browserHeaders, workerStore };
}

test('headless enrollment enables remote access and confirms the first client from the Linux host', async () => {
    const { store, local, origin, browserHeaders, workerStore } = await setupServerAndUser();
    let seenPrompt: RemotePrompt | undefined;

    const approval = new Promise<void>(resolve => {
        setTimeout(async () => {
            if (!seenPrompt) return;
            const parsed = new URL(seenPrompt.consentUrl);
            expect(parsed.origin).toBe(origin);
            expect(parsed.searchParams.has('port')).toBe(false);
            const res = await fetch(`${origin}/auth/desktop/authorize`, {
                method: 'POST',
                headers: browserHeaders,
                body: JSON.stringify({
                    id: parsed.searchParams.get('desktop'),
                    state: parsed.searchParams.get('state'),
                    consent: true,
                    code: seenPrompt.verificationCode,
                }),
            });
            expect(res.status).toBe(200);
            resolve();
        }, 20);
    });

    const result = await setupRemoteAccess(workerStore, {
        url: origin,
        name: 'Build Linux Box',
        pollIntervalMs: 15,
        onPrompt: prompt => {
            seenPrompt = prompt;
        },
    });
    await approval;

    expect(result.backendId).toBe(store.backendId);
    expect(result.machine.name).toBe('Build Linux Box');
    expect(result.code).toBeUndefined();

    const membership = workerStore.membership(store.backendId);
    expect(membership?.machineId).toBe(result.machine.id);
    expect(membership?.url).toBe(origin);

    // No orphaned client credential from the temporary CLI sign-in remains active (browser session tokens use `bs:`).
    const remainingCreds = await store.db.read(tx =>
        tx.one<{ n: bigint }>("SELECT count(*) AS n FROM credential_lifecycle WHERE id NOT LIKE 'bs:%'")
    );
    expect(Number(remainingCreds!.n)).toBe(0);

    const secondDevice = await store.db.write(tx =>
        store.issue(tx, { backendId: store.backendId, kind: 'client', userId: local.user.id })
    );
    const call = (path: string, token: string, body?: object) =>
        fetch(`${origin}/v1/${path}`, {
            method: body ? 'POST' : 'GET',
            headers: {
                authorization: `Bearer ${token}`,
                'content-type': 'application/json',
                'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
            },
            body: body && JSON.stringify(body),
        });
    const before = await call('machines', secondDevice.token);
    expect(await before.json()).toMatchObject([
        { id: result.machine.id, controllerRequired: true, workspace: { access: 'none' } },
    ]);
    const requested = await call('client-trust/request', secondDevice.token, { name: 'Travel MacBook' });
    expect(requested.status).toBe(200);
    const { id: requestId } = (await requested.json()) as { id: string };
    const issued = await call('client-trust/physical-code', membership!.token, { requestId });
    expect(issued.status).toBe(200);
    const { code } = (await issued.json()) as { code: string };
    const confirmed = await call('client-trust/confirm', secondDevice.token, { requestId, code });
    expect(confirmed.status).toBe(200);
    const after = await call('machines', secondDevice.token);
    expect(await after.json()).toMatchObject([{ id: result.machine.id, workspace: { access: 'owner' } }]);
});

test('re-running remote setup reuses the existing enrolled machine and its worker credential', async () => {
    const { store, origin, browserHeaders, workerStore } = await setupServerAndUser();

    const authorizeNext = (prompt: RemotePrompt) => {
        const parsed = new URL(prompt.consentUrl);
        void fetch(`${origin}/auth/desktop/authorize`, {
            method: 'POST',
            headers: browserHeaders,
            body: JSON.stringify({
                id: parsed.searchParams.get('desktop'),
                state: parsed.searchParams.get('state'),
                consent: true,
                code: prompt.verificationCode,
            }),
        });
    };

    const first = await setupRemoteAccess(workerStore, {
        url: origin,
        name: 'Server One',
        pollIntervalMs: 10,
        onPrompt: authorizeNext,
    });
    const firstToken = workerStore.membership(store.backendId)?.token;

    const second = await setupRemoteAccess(workerStore, {
        url: origin,
        name: 'Server Renamed',
        pollIntervalMs: 10,
        onPrompt: authorizeNext,
    });

    expect(second.machine.id).toBe(first.machine.id);
    expect(second.machine.name).toBe('Server Renamed');
    expect(second.code).toBeUndefined();
    expect(workerStore.membership(store.backendId)?.token).toBe(firstToken);
});

test('cancelling remote setup aborts polling, drops the server authorization transaction, and leaves worker state clean', async () => {
    const { store, origin, browserHeaders, workerStore } = await setupServerAndUser();
    const controller = new AbortController();
    let seenPrompt: RemotePrompt | undefined;

    await expect(
        setupRemoteAccess(workerStore, {
            url: origin,
            pollIntervalMs: 50,
            signal: controller.signal,
            onPrompt: prompt => {
                seenPrompt = prompt;
                setTimeout(() => controller.abort(), 15);
            },
        })
    ).rejects.toThrow('cancelled');

    expect(workerStore.membership(store.backendId)).toBeNull();
    const parsed = new URL(seenPrompt!.consentUrl);
    const lateApprove = await fetch(`${origin}/auth/desktop/authorize`, {
        method: 'POST',
        headers: browserHeaders,
        body: JSON.stringify({
            id: parsed.searchParams.get('desktop'),
            state: parsed.searchParams.get('state'),
            consent: true,
            code: seenPrompt!.verificationCode,
        }),
    });
    expect(lateApprove.status).toBe(409);
});

test.each([
    { transport: 'HTTP', publicOrigin: undefined },
    { transport: 'HTTP', publicOrigin: 'https://cloud.example.test' },
    { transport: 'WebSocket', publicOrigin: undefined },
    { transport: 'WebSocket', publicOrigin: 'https://cloud.example.test' },
])(
    'client recovery over $transport uses the confirmed email and trusted origin ($publicOrigin)',
    async ({ transport, publicOrigin }) => {
        const letters: BackendMailMessage[] = [];
        const { store, local, origin } = await setupServerAndUser(
            { send: async letter => void letters.push(letter) },
            publicOrigin
        );
        const email = 'verified@example.test';
        await store.db.write(tx =>
            tx.execute('INSERT INTO account_emails VALUES ($1,$2,$3)', [local.user.id, email, Date.now()])
        );
        const client = await store.db.write(tx =>
            store.issue(tx, { backendId: store.backendId, kind: 'client', userId: local.user.id })
        );
        const socket = transport === 'WebSocket' ? await interactiveClient(origin, client.token) : undefined;
        if (socket) cleanup.push(() => socket.socket.close());
        const call = async (path: string, body: object) => {
            if (socket) {
                const response = await socket.request('POST', `/v1/client-trust/${path}`, body);
                expect(response.type).toBe('response');
                return { status: response.status, body: response.body };
            }
            const response = await fetch(`${origin}/v1/client-trust/${path}`, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${client.token}`,
                    'content-type': 'application/json',
                    'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
                },
                body: JSON.stringify(body),
            });
            return { status: response.status, body: await response.json() };
        };

        const requested = await call('request', { name: 'New browser' });
        expect(requested.status).toBe(200);
        const { id: requestId } = requested.body as { id: string };
        const recovered = await call('recovery', { requestId, email: 'unverified@example.test' });
        expect({ status: recovered.status, reply: recovered.body }).toEqual({
            status: 200,
            reply: { ok: true, expiresAt: expect.any(Number) },
        });
        expect(letters.map(letter => letter.to)).toEqual([email]);
        const code = letters[0]?.text.match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)?.[0];
        expect(code).toBeDefined();
        expect(letters[0]?.html).toContain(`cid:${MAIL_LOGO_CID}`);
        expect(letters[0]?.html).toContain(`>${code!}</p>`);
        expect(letters[0]?.html).toContain(`href="${publicOrigin ?? origin}/login"`);
        expect(await call('confirm', { requestId, code })).toEqual({ status: 200, body: { ok: true } });
        if (socket) {
            expect(await socket.request('GET', '/v1/client-trust')).toMatchObject({
                type: 'response',
                status: 200,
                body: { trusted: true },
            });
        }
    }
);
