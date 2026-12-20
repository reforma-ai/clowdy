import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { readBackendTLS, readLocalBackendNetwork } from '../src/backend/network';
import { startBackend } from '../src/backend/server';
import { BackendStore } from '../src/backend/store';
import { pairWithBackend } from '../src/backend/worker/pair';
import { WorkerStore } from '../src/backend/worker/store';
import { BackendWorker } from '../src/backend/worker/worker';

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});
function directory() {
    const dir = mkdtempSync(join(tmpdir(), 'clowdy-backend-network-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    return dir;
}
function certificate(dir: string) {
    const result = Bun.spawnSync([
        'openssl',
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=127.0.0.1',
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        join(dir, 'key.pem'),
        '-out',
        join(dir, 'cert.pem'),
    ]);
    if (result.exitCode !== 0) throw new Error(`openssl failed: ${result.stderr}`);
    return { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') };
}
function config(dir: string, overrides: Record<string, unknown> = {}) {
    return {
        enabled: true,
        hostname: '0.0.0.0',
        port: 8443,
        url: 'https://127.0.0.1:8443',
        certFile: join(dir, 'cert.pem'),
        keyFile: join(dir, 'key.pem'),
        ...overrides,
    };
}
function configure(dir: string, value: unknown) {
    writeFileSync(join(dir, 'network.json'), JSON.stringify(value));
}
async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 5000;
    for (;;) {
        const value = await read();
        if (done(value)) return value;
        if (Date.now() > deadline) throw new Error('Network fixture timed out');
        await Bun.sleep(25);
    }
}
function call(url: string, token: string, path: string, method = 'GET', body?: unknown, ca?: string) {
    return fetch(`${url}/v1/${path}`, {
        method,
        headers: {
            authorization: `Bearer ${token}`,
            'x-clowdy-backend-protocol': '1',
            'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        ...(ca && { tls: { ca } }),
    });
}

test('local network access requires explicit opt-in and valid TLS settings', () => {
    const dir = directory();
    expect(readLocalBackendNetwork(dir)).toBeUndefined();
    configure(dir, { enabled: false, port: 'bad' });
    expect(readLocalBackendNetwork(dir)).toBeUndefined();
    configure(dir, {});
    expect(() => readLocalBackendNetwork(dir)).toThrow();
    certificate(dir);
    configure(dir, config(dir));
    expect(readLocalBackendNetwork(dir)).toMatchObject({ url: 'https://127.0.0.1:8443', listener: { port: 8443 } });
});

test.each([
    { url: 'http://127.0.0.1:8443' },
    { url: 'https://127.0.0.1:9443' },
    { url: 'https://user:password@127.0.0.1:8443' },
    { url: 'https://localhost:8443' },
    { url: 'https://0.0.0.0:8443' },
    { hostname: 'https://backend.example' },
    { port: 0 },
    { keyFile: '/missing/clowdy-test.pem' },
])('invalid network settings fail closed: %j', overrides => {
    const dir = directory();
    certificate(dir);
    configure(dir, config(dir, overrides));
    expect(() => readLocalBackendNetwork(dir)).toThrow();
});

test('both listeners share enrollment, online state and revocation without widening member access', async () => {
    const dir = directory();
    const tls = certificate(dir);
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const { client } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const server = startBackend(store, { network: { hostname: '0.0.0.0', port: 0, tls, allowedHosts: ['127.0.0.1'] } });
    cleanup.push(() => server.stop(true));
    const local = `http://127.0.0.1:${server.port}`;
    const remote = `https://127.0.0.1:${server.network!.port}`;
    const workerStore = new WorkerStore(directory());
    cleanup.push(() => workerStore.close());
    const worker = new BackendWorker(workerStore, { rescanMs: 25, backoffMs: 25 });
    cleanup.push(() => worker.stop());
    const { code } = await (await call(local, client.token, 'pairings', 'POST', {})).json();
    await expect(pairWithBackend(workerStore, { url: remote, code })).rejects.toThrow();
    await expect(pairWithBackend(workerStore, { url: remote, code: 'invalid', ca: tls.cert })).rejects.toThrow();
    const { machine } = await pairWithBackend(workerStore, { url: remote, code, ca: tls.cert });
    const secondWorkerStore = new WorkerStore(directory());
    cleanup.push(() => secondWorkerStore.close());
    await expect(pairWithBackend(secondWorkerStore, { url: remote, code, ca: tls.cert })).rejects.toThrow();
    worker.start();
    await until(
        async () => (await (await call(local, client.token, `machines/${machine.id}`)).json()).online,
        value => value === true
    );
    expect((await call(remote, 'invalid', 'identity', 'GET', undefined, tls.cert)).status).toBe(401);
    expect((await call(remote, client.token, 'users', 'POST', { name: 'Denied' }, tls.cert)).status).toBe(403);
    const credential = workerStore.membership(store.backendId)!.token;
    expect((await call(local, client.token, `machines/${machine.id}`, 'DELETE')).status).toBe(200);
    await until(
        () => server.workers.sockets.size,
        size => size === 0
    );
    expect((await call(remote, credential, 'identity', 'GET', undefined, tls.cert)).status).toBe(401);
    await server.stop(true);
    await expect(call(local, client.token, 'identity')).rejects.toThrow();
    await expect(call(remote, client.token, 'identity', 'GET', undefined, tls.cert)).rejects.toThrow();
});

test('a disposable local backend retains identity and data through invalid settings and opt-out recovery', async () => {
    const dir = directory();
    const entry = resolve(import.meta.dir, '../src/backend/main.ts');
    async function start() {
        const child = Bun.spawn([process.execPath, entry], {
            env: { PATH: process.env.PATH, CLOWDY_BACKEND_DATA_DIR: dir, CLOWDY_BACKEND_LOCAL: '1' },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        cleanup.push(async () => {
            child.kill();
            await child.exited;
        });
        await until(() => existsSync(join(dir, 'endpoint.json')), Boolean);
        return { child, endpoint: JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8')) };
    }
    const first = await start();
    expect(first.endpoint.url).toBe(`http://127.0.0.1:${first.endpoint.port}`);
    expect(first.endpoint.networkUrl).toBeUndefined();
    const credentials = readFileSync(join(dir, 'local-credentials.json'), 'utf8');
    const { client, team } = JSON.parse(credentials);
    const space = await (
        await call(first.endpoint.url, client.token, 'spaces', 'POST', { teamId: team.id, name: 'Preserved' })
    ).json();
    first.child.kill();
    await first.child.exited;
    const tls = certificate(dir);
    const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reservation.port;
    await reservation.stop(true);
    configure(dir, config(dir, { port, url: `https://127.0.0.1:${port}` }));
    const enabled = await start();
    expect(enabled.endpoint.backendId).toBe(first.endpoint.backendId);
    expect(enabled.endpoint.url).toBe(`http://127.0.0.1:${enabled.endpoint.port}`);
    expect(enabled.endpoint.networkUrl).toBe(`https://127.0.0.1:${port}`);
    await expect(call(enabled.endpoint.networkUrl, client.token, 'identity')).rejects.toThrow();
    expect((await call(enabled.endpoint.networkUrl, client.token, 'identity', 'GET', undefined, tls.cert)).status).toBe(
        200
    );
    enabled.child.kill();
    await enabled.child.exited;
    configure(dir, { enabled: true, hostname: '0.0.0.0' });
    const failed = Bun.spawn([process.execPath, entry], {
        env: { PATH: process.env.PATH, CLOWDY_BACKEND_DATA_DIR: dir, CLOWDY_BACKEND_LOCAL: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
    });
    expect(await failed.exited).not.toBe(0);
    expect(existsSync(join(dir, 'endpoint.json'))).toBe(false);
    expect(existsSync(join(dir, 'daemon.lock'))).toBe(false);
    expect(readFileSync(join(dir, 'local-credentials.json'), 'utf8')).toBe(credentials);
    configure(dir, { enabled: false });
    const recovered = await start();
    expect(recovered.endpoint.backendId).toBe(first.endpoint.backendId);
    expect((await (await call(recovered.endpoint.url, client.token, `spaces/${space.id}`)).json()).name).toBe(
        'Preserved'
    );
});

test('mismatched keys and expired certificates cannot enable network access', () => {
    const dir = directory();
    certificate(dir);
    const other = directory();
    certificate(other);
    configure(dir, config(dir, { keyFile: join(other, 'key.pem') }));
    expect(() => readLocalBackendNetwork(dir)).toThrow();
    expect(() => readBackendTLS(join(dir, 'cert.pem'), join(other, 'key.pem'))).toThrow();
    configure(dir, config(dir));
    try {
        setSystemTime(new Date('2100-01-01T00:00:00Z'));
        expect(() => readBackendTLS(join(dir, 'cert.pem'), join(dir, 'key.pem'))).toThrow();
        expect(() => readLocalBackendNetwork(dir)).toThrow();
    } finally {
        setSystemTime();
    }
});

test('a failed TLS listener bind closes the primary listener', async () => {
    const dir = directory();
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const tls = certificate(dir);
    const occupied = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    cleanup.push(() => occupied.stop(true));
    const reservation = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() });
    const port = reservation.port;
    await reservation.stop(true);
    expect(() =>
        startBackend(store, {
            port,
            network: {
                hostname: '127.0.0.1',
                port: occupied.port!,
                tls,
                allowedHosts: [],
            },
        })
    ).toThrow();
    const recovered = startBackend(store, { port });
    cleanup.push(() => recovered.stop(true));
    expect(recovered.port).toBe(port);
});

test('both TLS configuration paths refuse a readable private key', () => {
    const dir = directory();
    certificate(dir);
    configure(dir, config(dir));
    chmodSync(join(dir, 'key.pem'), 0o644);
    expect(() => readLocalBackendNetwork(dir)).toThrow();
    expect(() => readBackendTLS(join(dir, 'cert.pem'), join(dir, 'key.pem'))).toThrow();
    chmodSync(join(dir, 'key.pem'), 0o600);
    expect(readBackendTLS(join(dir, 'cert.pem'), join(dir, 'key.pem')).cert).toContain('CERTIFICATE');
});
