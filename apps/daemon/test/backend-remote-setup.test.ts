import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKEND_PROTOCOL_VERSION } from '@clowdy/protocol';

import { BackendAuth } from '../src/backend/auth';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { type RemotePrompt, setupRemoteAccess } from '../src/backend/worker/remoteSetup';
import { WorkerStore } from '../src/backend/worker/store';

const cleanup: (() => unknown)[] = [];

afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

async function setupServerAndUser() {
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

    const server = startBackend(store, { web: { respond: () => undefined } });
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

test('headless remote setup authorizes without loopback, pairs machine, enables remote access, revokes setup token, and issues redeemable controller code', async () => {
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
    expect(result.code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);

    const membership = workerStore.membership(store.backendId);
    expect(membership?.machineId).toBe(result.machine.id);
    expect(membership?.url).toBe(origin);

    // No orphaned client credential from the temporary CLI sign-in remains active (browser session tokens use `bs:`).
    const remainingCreds = await store.db.read(tx =>
        tx.one<{ n: bigint }>("SELECT count(*) AS n FROM credential_lifecycle WHERE id NOT LIKE 'bs:%'")
    );
    expect(Number(remainingCreds!.n)).toBe(0);

    // Another client device on the account can redeem the printed XXXX-XXXX controller code.
    const secondDevice = await store.db.write(tx =>
        store.issue(tx, {
            backendId: store.backendId,
            kind: 'client',
            userId: local.user.id,
        })
    );
    const redeemRes = await fetch(`${origin}/v1/controller-pairings/redeem`, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${secondDevice.token}`,
            'content-type': 'application/json',
            'x-clowdy-backend-protocol': String(BACKEND_PROTOCOL_VERSION),
        },
        body: JSON.stringify({
            code: result.code,
            name: 'Travel MacBook',
            platform: 'darwin',
        }),
    });
    expect(redeemRes.status).toBe(200);
    const redeemed = (await redeemRes.json()) as {
        machine: { id: string; controllerRequired: boolean; workspace: { access: string } };
    };
    expect(redeemed.machine.id).toBe(result.machine.id);
    expect(redeemed.machine.controllerRequired).toBe(true);
    expect(redeemed.machine.workspace.access).toBe('owner');
});

test('re-running remote setup reuses existing paired machine and worker credential while issuing a fresh code', async () => {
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
    expect(second.code).not.toBe(first.code);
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
