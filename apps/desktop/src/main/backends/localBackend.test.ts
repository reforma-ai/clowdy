import path from 'node:path';
import { describe, expect, test } from 'vitest';

import {
    type BackendEndpoint,
    type BackendHost,
    backendEntry,
    backendEnvironment,
    ensureLocalBackend,
    ensureLocalWorkerPairing,
    LOCK_HELD_DETAIL,
    parseEndpoint,
    parseLocalCredentials,
} from './localBackend';

const TOKEN = 'a'.repeat(43);
const ENDPOINT: BackendEndpoint = { backendId: 'b1', port: 4100, url: 'http://127.0.0.1:4100', pid: 99 };
const CREDENTIALS = JSON.stringify({
    admin: { token: 'x'.repeat(43), principal: { backendId: 'b1', kind: 'admin' } },
    client: { token: TOKEN, principal: { backendId: 'b1', kind: 'client', userId: 'u1' } },
    user: { id: 'u1', name: 'Alice' },
    team: { id: 't1', name: 'Alice' },
});

describe('endpoint.json and local-credentials.json', () => {
    test.each([
        'http://machine.example:8443',
        'https://user:secret@machine.example',
        'https://localhost:8443',
        'https://machine.example/path',
    ])('ignores unsafe network advertisement %s while retaining private discovery', networkUrl => {
        expect(parseEndpoint(JSON.stringify({ ...ENDPOINT, networkUrl }))).toEqual(ENDPOINT);
    });

    test('retains the opt-in TLS address separately from private discovery', () => {
        expect(parseEndpoint(JSON.stringify({ ...ENDPOINT, networkUrl: 'https://machine.example:8443' }))).toEqual({
            ...ENDPOINT,
            networkUrl: 'https://machine.example:8443',
        });
    });

    test('read the endpoint and the member credential, never the administrative one', () => {
        expect(parseEndpoint(JSON.stringify(ENDPOINT))).toEqual(ENDPOINT);
        expect(parseLocalCredentials(CREDENTIALS)).toEqual({ token: TOKEN, userId: 'u1', userName: 'Alice' });
        expect(JSON.stringify(parseLocalCredentials(CREDENTIALS))).not.toContain('xxxx');
    });

    test('refuse text that is not what the backend writes', () => {
        expect(parseEndpoint(undefined)).toBeUndefined();
        expect(parseEndpoint('nope')).toBeUndefined();
        expect(parseEndpoint(JSON.stringify({ ...ENDPOINT, url: 'https://backend.example:4100' }))).toBeUndefined();
        expect(parseEndpoint(JSON.stringify({ ...ENDPOINT, url: 'http://127.0.0.1:1' }))).toBeUndefined();
        expect(parseEndpoint(JSON.stringify({ ...ENDPOINT, port: 0 }))).toBeUndefined();
        expect(parseLocalCredentials('{}')).toBeUndefined();
        expect(
            parseLocalCredentials(
                JSON.stringify({ client: { token: 'short', principal: { kind: 'client', userId: 'u' } } })
            )
        ).toBeUndefined();
        expect(
            parseLocalCredentials(
                JSON.stringify({ client: { token: TOKEN, principal: { kind: 'admin', userId: 'u' } } })
            )
        ).toBeUndefined();
    });
});

describe('launch settings', () => {
    test('the backend entry sits beside the daemon entry, in a checkout and in a bundle', () => {
        expect(backendEntry(path.resolve('/repo/apps/daemon/src/main.ts'))).toBe(
            path.resolve('/repo/apps/daemon/src/backend/main.ts')
        );
        expect(backendEntry(path.resolve('/bundle/daemon/main.js'))).toBe(path.resolve('/bundle/daemon/backend.js'));
    });

    test('the environment pins the data folder and drops Electron, network and web page settings', () => {
        const env = backendEnvironment(
            {
                PATH: '/bin',
                ELECTRON_RUN_AS_NODE: '1',
                CLOWDY_BACKEND_LOCAL: '0',
                CLOWDY_BACKEND_HOST: '0.0.0.0',
                CLOWDY_BACKEND_TLS_CERT: '/c',
                CLOWDY_BACKEND_TLS_KEY: '/k',
                CLOWDY_BACKEND_ALLOWED_HOSTS: 'x',
                CLOWDY_BACKEND_WEB_DIR: '/web',
            },
            path.resolve('/data/backend')
        );

        expect(env).toEqual({
            PATH: '/bin',
            CLOWDY_BACKEND_DATA_DIR: path.resolve('/data/backend'),
            CLOWDY_BACKEND_LOCAL: '1',
        });
    });
});

/** A machine with files, a process table and a clock the test moves by sleeping. */
function fakeHost(options: { running?: boolean; launches?: 'starts' | 'exits' | 'hangs'; files?: string[] } = {}) {
    const files = new Map<string, string>();
    const launched: unknown[] = [];
    let time = 0;
    let alive = false;
    let up = false;

    if (options.running) {
        files.set(path.resolve('/data/endpoint.json'), JSON.stringify(ENDPOINT));
        files.set(path.resolve('/data/local-credentials.json'), CREDENTIALS);
        alive = true;
        up = true;
    }

    const host: BackendHost = {
        readText: async file => files.get(file),
        readLogTail: async () => 'Error: port in use',
        alive: () => alive,
        sleep: async ms => {
            time += ms;

            if (options.launches === 'starts' && launched.length > 0 && time >= 300) {
                files.set(path.resolve('/data/endpoint.json'), JSON.stringify(ENDPOINT));
                files.set(path.resolve('/data/local-credentials.json'), CREDENTIALS);
                alive = true;
                up = true;
            }
        },
        now: () => time,
        exists: file => (options.files ?? [path.resolve('/repo/apps/daemon/src/backend/main.ts')]).includes(file),
        probe: async (_endpoint, token) =>
            up && token === TOKEN
                ? { backendId: 'b1', protocol: 1, principal: { backendId: 'b1', kind: 'client', userId: 'u1' } }
                : undefined,
        terminate: () => undefined,
        launch: launch => {
            launched.push(launch);

            return options.launches === 'exits' ? Promise.resolve({ code: 1 }) : new Promise(() => undefined);
        },
    };

    return { host, launched };
}

const runtime = { bun: path.resolve('/bun'), daemonEntry: path.resolve('/repo/apps/daemon/src/main.ts') };

describe('ensureLocalBackend', () => {
    test('attaches to a healthy backend without launching one', async () => {
        const { host, launched } = fakeHost({ running: true });
        const result = await ensureLocalBackend({ host, env: {}, dataDir: path.resolve('/data'), runtime });

        expect(result).toMatchObject({ kind: 'running', launched: false, endpoint: ENDPOINT });
        expect(launched).toEqual([]);
    });

    test('launches a detached backend with its own data folder and waits for it', async () => {
        const { host, launched } = fakeHost({ launches: 'starts' });
        const result = await ensureLocalBackend({
            host,
            env: { PATH: '/bin' },
            dataDir: path.resolve('/data'),
            runtime,
        });

        expect(result).toMatchObject({ kind: 'running', launched: true });
        expect(launched).toEqual([
            {
                bun: path.resolve('/bun'),
                entry: path.resolve('/repo/apps/daemon/src/backend/main.ts'),
                cwd: path.resolve('/repo/apps/daemon'),
                env: { PATH: '/bin', CLOWDY_BACKEND_DATA_DIR: path.resolve('/data'), CLOWDY_BACKEND_LOCAL: '1' },
                logPath: path.resolve('/data/backend.log'),
            },
        ]);
    });

    test('a launched backend that exits and leaves nobody is a failure with the log tail', async () => {
        const { host } = fakeHost({ launches: 'exits' });
        const result = await ensureLocalBackend({ host, env: {}, dataDir: path.resolve('/data'), runtime });

        expect(result).toEqual({ kind: 'failed', detail: 'The backend exited with code 1: Error: port in use' });
    });

    test('a backend that never answers times out', async () => {
        const { host } = fakeHost({ launches: 'hangs' });
        const result = await ensureLocalBackend({ host, env: {}, dataDir: path.resolve('/data'), runtime });

        expect(result.kind).toBe('failed');
        expect(result).toMatchObject({ detail: expect.stringContaining('did not answer within 15 seconds') });
    });

    test('a stale endpoint of a dead process is not attached to', async () => {
        const { host, launched } = fakeHost({ running: true, launches: 'exits' });
        const dead: BackendHost = { ...host, alive: () => false };

        await ensureLocalBackend({ host: dead, env: {}, dataDir: path.resolve('/data'), runtime });

        expect(launched).toHaveLength(1);
    });

    test('without a runtime, or without a backend entry in this build, nothing is launched and the state says why', async () => {
        const none = fakeHost();

        expect(await ensureLocalBackend({ host: none.host, env: {}, dataDir: path.resolve('/data') })).toMatchObject({
            kind: 'unavailable',
        });

        const bare = fakeHost({ files: [] });

        expect(await ensureLocalBackend({ host: bare.host, env: {}, dataDir: path.resolve('/data'), runtime })).toEqual(
            {
                kind: 'unavailable',
                detail: 'This version has no local backend yet',
            }
        );
        expect(none.launched.concat(bare.launched)).toEqual([]);
    });
});

describe('ensureLocalWorkerPairing', () => {
    const backend = async (call: { path: string }) =>
        call.path === '/v1/pairings'
            ? ({ ok: true, status: 200, body: { code: 'CODE' } } as const)
            : ({ ok: false, status: 404, error: 'not_found' } as const);

    test('leaves a membership with the current URL alone', async () => {
        const calls: string[] = [];
        const result = await ensureLocalWorkerPairing({
            endpoint: ENDPOINT,
            backend,
            daemon: async (method, path) => {
                calls.push(`${method} ${path}`);

                return { status: 200, body: { memberships: [{ backendId: 'b1', url: ENDPOINT.url }], links: [] } };
            },
            name: 'Mac',
        });

        expect(result).toEqual({ kind: 'current' });
        expect(calls).toEqual(['GET /v1/backend-worker']);
    });

    test.each([
        ['no membership', []],
        ['a membership of an old port', [{ backendId: 'b1', url: 'http://127.0.0.1:1111' }]],
    ])('pairs again with %s', async (_name, memberships) => {
        const paired: unknown[] = [];
        const result = await ensureLocalWorkerPairing({
            endpoint: ENDPOINT,
            backend,
            daemon: async (method, path, body) => {
                if (method === 'GET') return { status: 200, body: { memberships, links: [] } };

                paired.push({ path, body });

                return { status: 200, body: {} };
            },
            name: 'Mac',
        });

        expect(result).toEqual({ kind: 'paired' });
        expect(paired).toEqual([
            { path: '/v1/backend-worker/pair', body: { url: ENDPOINT.url, code: 'CODE', name: 'Mac' } },
        ]);
    });

    test('a failure is a result, not an exception', async () => {
        const result = await ensureLocalWorkerPairing({
            endpoint: ENDPOINT,
            backend,
            daemon: async () => {
                throw new Error('connection refused');
            },
            name: 'Mac',
        });

        expect(result).toEqual({ kind: 'failed', detail: 'connection refused' });
    });
});

/** A backend that is running with a version, and a SIGTERM that stops it (or not). */
function staleHost(
    options: {
        version?: string;
        probeId?: string;
        lockPid?: number;
        stops?: boolean;
        launches?: 'starts' | 'exits';
    } = {}
) {
    const files = new Map<string, string>([
        [
            path.resolve('/data/endpoint.json'),
            JSON.stringify({ ...ENDPOINT, ...(options.version && { version: options.version }) }),
        ],
        [path.resolve('/data/local-credentials.json'), CREDENTIALS],
    ]);

    if (options.lockPid) files.set(path.resolve('/data/daemon.lock'), String(options.lockPid));

    const calls: string[] = [];
    const alivePids = new Set([ENDPOINT.pid, ...(options.lockPid ? [options.lockPid] : [])]);
    let time = 0;
    let replaced = false;
    const host: BackendHost = {
        readText: async file => files.get(file),
        readLogTail: async () => '',
        alive: pid => alivePids.has(pid),
        sleep: async ms => {
            time += ms;

            if (replaced && options.launches === 'starts') {
                files.set(path.resolve('/data/endpoint.json'), JSON.stringify({ ...ENDPOINT, pid: 100, version: '8' }));
                alivePids.add(100);
            }
        },
        now: () => time,
        exists: file => file === path.resolve('/repo/apps/daemon/src/backend/main.ts'),
        probe: async (endpoint, token) =>
            alivePids.has(endpoint.pid) && token === TOKEN
                ? {
                      backendId: options.probeId ?? 'b1',
                      protocol: 1,
                      principal: { backendId: 'b1', kind: 'client', userId: 'u1' },
                  }
                : undefined,
        terminate: pid => {
            calls.push(`terminate ${pid}`);

            if (options.stops !== false) alivePids.delete(pid);
        },
        launch: () => {
            calls.push('launch');
            replaced = true;

            return options.launches === 'exits' ? Promise.resolve({ code: 1 }) : new Promise(() => undefined);
        },
    };

    return { host, calls };
}

describe('replacing a backend an older bundle left running', () => {
    const context = (host: BackendHost, version?: string) => ({
        host,
        env: {},
        dataDir: path.resolve('/data'),
        runtime,
        ...(version && { version }),
    });

    test('the same version is attached to, and nothing is stopped', async () => {
        const { host, calls } = staleHost({ version: '8' });
        const result = await ensureLocalBackend(context(host, '8'));

        expect(result).toMatchObject({ kind: 'running', launched: false });
        expect(calls).toEqual([]);
    });

    test('a retry from the sources reuses a healthy backend', async () => {
        const { host, calls } = staleHost({ version: '7' });

        expect(await ensureLocalBackend(context(host))).toMatchObject({ kind: 'running', launched: false });
        expect(calls).toEqual([]);
    });

    test('the initial source launch replaces a verified backend without a bundle version', async () => {
        const { host, calls } = staleHost({ launches: 'starts' });
        const result = await ensureLocalBackend({ ...context(host), restartOnStartup: true });

        expect(calls).toEqual([`terminate ${ENDPOINT.pid}`, 'launch']);
        expect(result).toMatchObject({ kind: 'running', launched: true, endpoint: { pid: 100 } });
    });

    test('a newer backend than this app stays', async () => {
        const { host, calls } = staleHost({ version: '9' });

        expect(await ensureLocalBackend(context(host, '8'))).toMatchObject({ kind: 'running', launched: false });
        expect(calls).toEqual([]);
    });

    test('a verified older backend is stopped by its pid, then the new one is launched', async () => {
        const { host, calls } = staleHost({ version: '7', launches: 'starts' });
        const result = await ensureLocalBackend(context(host, '8'));

        expect(calls).toEqual([`terminate ${ENDPOINT.pid}`, 'launch']);
        expect(result).toMatchObject({ kind: 'running', launched: true, endpoint: { pid: 100 } });
    });

    test('one that does not stop in time is left alone and reported', async () => {
        const { host, calls } = staleHost({ version: '7', stops: false });

        expect(await ensureLocalBackend(context(host, '8'))).toEqual({
            kind: 'unavailable',
            detail: LOCK_HELD_DETAIL,
        });
        expect(calls).toEqual([`terminate ${ENDPOINT.pid}`]);
    });

    test('an unverified process is never stopped; the lock holder is reported', async () => {
        const { host, calls } = staleHost({
            version: '7',
            probeId: 'someone-else',
            lockPid: ENDPOINT.pid,
            launches: 'exits',
        });
        const result = await ensureLocalBackend(context(host, '8'));

        expect(calls).not.toContain(`terminate ${ENDPOINT.pid}`);
        expect(result).toEqual({ kind: 'unavailable', detail: LOCK_HELD_DETAIL });
    });

    test('a launch that exits for a lock nobody holds is a plain failure', async () => {
        const { host } = staleHost({ probeId: 'someone-else', launches: 'exits' });
        // The endpoint's process is gone and no lock names a live one.
        const gone = { ...host, alive: () => false };

        expect(await ensureLocalBackend(context(gone, '8'))).toMatchObject({ kind: 'failed' });
    });
});
