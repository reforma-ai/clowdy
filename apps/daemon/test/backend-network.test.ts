import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { readBackendTLS } from '../src/backend/network';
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
    chmodSync(join(dir, 'key.pem'), 0o600);
    return { cert: readFileSync(join(dir, 'cert.pem'), 'utf8'), key: readFileSync(join(dir, 'key.pem'), 'utf8') };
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

test('hosted TLS backend handles enrollment, online state and revocation without widening member access', async () => {
    const dir = directory();
    const tls = certificate(dir);
    const store = await BackendStore.openSqlite(dir);
    cleanup.push(() => store.close());
    const { client } = (await store.db.write(tx => store.bootstrap(tx)))!;
    const server = startBackend(store, { hostname: '0.0.0.0', port: 0, tls, allowedHosts: ['127.0.0.1'] });
    cleanup.push(() => server.stop(true));
    const remote = `https://127.0.0.1:${server.port}`;
    const workerStore = new WorkerStore(directory());
    cleanup.push(() => workerStore.close());
    const worker = new BackendWorker(workerStore, { rescanMs: 25, backoffMs: 25 });
    cleanup.push(() => worker.stop());
    const { code } = await (await call(remote, client.token, 'pairings', 'POST', {}, tls.cert)).json();
    await expect(pairWithBackend(workerStore, { url: remote, code })).rejects.toThrow();
    await expect(pairWithBackend(workerStore, { url: remote, code: 'invalid', ca: tls.cert })).rejects.toThrow();
    const { machine } = await pairWithBackend(workerStore, { url: remote, code, ca: tls.cert });
    const secondWorkerStore = new WorkerStore(directory());
    cleanup.push(() => secondWorkerStore.close());
    await expect(pairWithBackend(secondWorkerStore, { url: remote, code, ca: tls.cert })).rejects.toThrow();
    worker.start();
    await until(
        async () =>
            (await (await call(remote, client.token, `machines/${machine.id}`, 'GET', undefined, tls.cert)).json())
                .online,
        value => value === true
    );
    expect((await call(remote, 'invalid', 'identity', 'GET', undefined, tls.cert)).status).toBe(401);
    expect((await call(remote, client.token, 'users', 'POST', { name: 'Denied' }, tls.cert)).status).toBe(403);
    const credential = workerStore.membership(store.backendId)!.token;
    expect((await call(remote, client.token, `machines/${machine.id}`, 'DELETE', undefined, tls.cert)).status).toBe(
        200
    );
    await until(
        () => server.workers.sockets.size,
        size => size === 0
    );
    expect((await call(remote, credential, 'identity', 'GET', undefined, tls.cert)).status).toBe(401);
    await server.stop(true);
    await expect(call(remote, client.token, 'identity', 'GET', undefined, tls.cert)).rejects.toThrow();
});

test('standalone backend ignores legacy network.json and CLOWDY_BACKEND_LOCAL and honors hosted TLS env', async () => {
    const dir = directory();
    const tls = certificate(dir);
    const entry = resolve(import.meta.dir, '../src/backend/main.ts');
    writeFileSync(
        join(dir, 'network.json'),
        JSON.stringify({
            enabled: true,
            hostname: '0.0.0.0',
            port: 8443,
            url: 'https://127.0.0.1:8443',
            certFile: join(dir, 'cert.pem'),
            keyFile: join(dir, 'key.pem'),
        })
    );
    const child = Bun.spawn([process.execPath, entry], {
        env: {
            PATH: process.env.PATH,
            CLOWDY_BACKEND_DATA_DIR: dir,
            CLOWDY_BACKEND_LOCAL: '1',
            CLOWDY_BACKEND_HOST: '0.0.0.0',
            CLOWDY_BACKEND_ALLOWED_HOSTS: '127.0.0.1',
            CLOWDY_BACKEND_TLS_CERT: join(dir, 'cert.pem'),
            CLOWDY_BACKEND_TLS_KEY: join(dir, 'key.pem'),
        },
        stdout: 'pipe',
        stderr: 'pipe',
    });
    cleanup.push(async () => {
        child.kill();
        await child.exited;
    });
    await until(() => existsSync(join(dir, 'endpoint.json')), Boolean);
    const endpoint = JSON.parse(readFileSync(join(dir, 'endpoint.json'), 'utf8'));
    expect(endpoint.url).toBe(`https://127.0.0.1:${endpoint.port}`);
    expect(endpoint.networkUrl).toBeUndefined();
    const { client } = JSON.parse(readFileSync(join(dir, 'local-credentials.json'), 'utf8'));
    await expect(call(endpoint.url, client.token, 'identity')).rejects.toThrow();
    expect((await call(endpoint.url, client.token, 'identity', 'GET', undefined, tls.cert)).status).toBe(200);
});

test('mismatched keys and expired certificates are rejected by readBackendTLS', () => {
    const dir = directory();
    certificate(dir);
    const other = directory();
    certificate(other);
    expect(() => readBackendTLS(join(dir, 'cert.pem'), join(other, 'key.pem'))).toThrow();
    try {
        setSystemTime(new Date('2100-01-01T00:00:00Z'));
        expect(() => readBackendTLS(join(dir, 'cert.pem'), join(dir, 'key.pem'))).toThrow();
    } finally {
        setSystemTime();
    }
});

test('readBackendTLS refuses a readable private key', () => {
    const dir = directory();
    certificate(dir);
    chmodSync(join(dir, 'key.pem'), 0o644);
    expect(() => readBackendTLS(join(dir, 'cert.pem'), join(dir, 'key.pem'))).toThrow();
    chmodSync(join(dir, 'key.pem'), 0o600);
    expect(readBackendTLS(join(dir, 'cert.pem'), join(dir, 'key.pem')).cert).toContain('CERTIFICATE');
});
