import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION } from '@clowdy/protocol';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { sha256 } from '../bundleManifest';
import { signServerManifest } from '../serverManifest';
import { type ConnectionDeps, type DaemonAddress, type RemoteConnection } from './connection';
import { RemoteService, type RemoteServiceDeps } from './service';
import { parseHostKey, type SshRunner, sshPaths } from './ssh';
import { EnvironmentStore } from './store';
import { KnownHosts } from './trust';
import { RemoteInputError } from './validate';

import type { RemoteEnvironment, RemoteState, RemoteStatus } from '../../shared/remote';

function keyOf(seed: number) {
    const blob = Buffer.concat([
        Buffer.from([0, 0, 0, 11]),
        Buffer.from('ssh-ed25519'),
        Buffer.from([0, 0, 0, 32]),
        Buffer.alloc(32, seed),
    ]);

    return parseHostKey('ssh-ed25519', blob.toString('base64'))!;
}

let shownKey = keyOf(1);
/** Other keys the host offers beside the one shown. */
let otherKeys: ReturnType<typeof keyOf>[] = [];

/** What a host answers to `ssh -G` and `ssh-keyscan`. */
const runner: SshRunner = {
    run: async (program, args) =>
        program === 'ssh-keyscan'
            ? {
                  code: 0,
                  signal: null,
                  stdout: [shownKey, ...otherKeys].map(key => `h ${key.keyType} ${key.key}\n`).join(''),
                  stderr: '',
              }
            : { code: 0, signal: null, stdout: `hostname ${args.at(-1)}\nport 22\n`, stderr: '' },
    start: () => {
        throw new Error('The service starts no tunnel itself');
    },
};

/** Says how a connection to a host ends. */
interface Script {
    outcome: 'connected' | 'needs-trust' | 'failed' | 'no-daemon' | 'hang';
    port?: number;
    token?: string;
}

class FakeConnection {
    status: RemoteStatus = { state: 'idle' };
    address: DaemonAddress | undefined;
    stopped = false;
    disposed = false;

    constructor(
        readonly environment: RemoteEnvironment,
        private readonly script: Script,
        readonly listener: { status: (status: RemoteStatus) => void; address: (address: DaemonAddress) => void }
    ) {}

    async start(): Promise<RemoteStatus> {
        this.#set({ state: 'connecting' });

        // Like the real connection, a hanging one ends its start when it is stopped.
        if (this.script.outcome === 'hang') return new Promise(resolve => (this.#release = () => resolve(this.status)));

        if (this.script.outcome === 'needs-trust') {
            this.#set({ state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: shownKey.fingerprint });
        } else if (this.script.outcome === 'no-daemon') {
            this.#set({ state: 'failed', failure: 'no-daemon', message: 'No server' });
        } else if (this.script.outcome === 'failed') {
            this.#set({ state: 'failed', failure: 'unreachable', message: 'Nobody home' });
        } else {
            this.address = {
                url: `http://127.0.0.1:${this.script.port ?? 51000}`,
                token: this.script.token ?? 'token-a',
            };
            this.#set({ state: 'connected', serverVersion: '1', protocol: 1 });
        }

        return this.status;
    }

    async stop(): Promise<void> {
        this.dispose();
    }

    dispose(): void {
        this.stopped = true;
        this.disposed = true;
        this.address = undefined;
        this.#release?.();
    }

    #release: (() => void) | undefined;

    #set(status: RemoteStatus): void {
        this.status = status;
        this.listener.status(status);
    }
}

const folders: string[] = [];

async function setup(
    scripts: Record<string, Script> = {},
    sshRunner: SshRunner = runner,
    health: number | undefined = undefined,
    enrolled?: RemoteServiceDeps['enrolled']
) {
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-remote-service-'));

    folders.push(dir);

    const store = new EnvironmentStore(dir, { platform: 'linux', home: '/home/test' });
    const known = new KnownHosts(path.join(dir, 'known_hosts'));
    const reloadWindows = vi.fn();
    const daemonChanged = vi.fn();
    const connections: FakeConnection[] = [];
    const states: RemoteState[] = [];

    await store.load();

    const service = new RemoteService({
        store,
        enrolled,
        known,
        runner: sshRunner,
        paths: sshPaths(path.join(dir, 'known_hosts'), 'linux'),
        get: async () =>
            health === undefined
                ? { kind: 'refused' }
                : {
                      kind: 'answer',
                      status: 200,
                      body: JSON.stringify({
                          ok: true,
                          protocol: PROTOCOL_VERSION,
                          version: '1',
                          pid: 12,
                          startedAt: 1,
                          activeRuns: health,
                      }),
                  },
        freePort: async () => 51000,
        now: () => Date.now(),
        log: () => undefined,
        reloadWindows,
        daemonChanged,
        createConnection: (environment, _deps: ConnectionDeps, listener) => {
            const connection = new FakeConnection(
                environment,
                scripts[environment.host] ?? { outcome: 'connected' },
                listener
            );

            connections.push(connection);

            return connection as unknown as RemoteConnection;
        },
    });

    service.onChange(state => states.push(state));

    return { service, store, known, reloadWindows, daemonChanged, connections, states, dir, scripts };
}

afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function addEnvironment(service: RemoteService, host: string, name = host): Promise<RemoteEnvironment> {
    return service.save({ name, host });
}

describe('connecting an environment', () => {
    test('makes it the active one, keeps it so across a restart, and reloads the windows onto its address', async () => {
        const { service, store, reloadWindows, connections } = await setup();
        const { id } = await addEnvironment(service, 'build');

        expect(service.state()).toMatchObject({ activeId: null, status: { state: 'idle' } });

        await service.connect(id);

        expect(service.state()).toMatchObject({ activeId: id, status: { state: 'connected' } });
        expect(service.address()).toEqual({ url: 'http://127.0.0.1:51000', token: 'token-a' });
        expect(reloadWindows).toHaveBeenCalledTimes(1);
        expect(connections).toHaveLength(1);

        const again = new EnvironmentStore(store.dir, { platform: 'linux' });

        await again.load();

        expect(again.activeId).toBe(id);
    });

    test('pushes every change of state to the listeners, ending with the settled one', async () => {
        const { service, states } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        expect(states.map(state => state.status.state)).toEqual(['idle', 'connecting', 'connecting', 'connected']);
    });

    test('while it waits for trust the window is given no daemon: it loads again once, and never onto this machine', async () => {
        const { service, reloadWindows } = await setup({ build: { outcome: 'needs-trust' } });
        const { id } = await addEnvironment(service, 'build');

        expect(service.source()).toBe('local');

        await service.connect(id);

        expect(service.state()).toMatchObject({ activeId: id, status: { state: 'needs-trust' } });
        expect(service.address()).toBeUndefined();
        expect(service.source()).toBe('none');
        expect(reloadWindows).toHaveBeenCalledTimes(1);
    });

    test('a failure leaves the environment active with its message and the window with no daemon, not on this machine', async () => {
        const { service, reloadWindows } = await setup({ build: { outcome: 'failed' } });
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        expect(service.state()).toMatchObject({ activeId: id, status: { state: 'failed', failure: 'unreachable' } });
        expect(service.address()).toBeUndefined();
        expect(service.source()).toBe('none');
        expect(reloadWindows).toHaveBeenCalledTimes(1);

        // Trying again that fails again changes nothing for the window.
        await service.connect(id);

        expect(reloadWindows).toHaveBeenCalledTimes(1);
    });

    test('a connection to another environment that fails takes the window off the tunnel of the first', async () => {
        const { service, reloadWindows } = await setup({ other: { outcome: 'failed' } });
        const first = await addEnvironment(service, 'build');
        const second = await addEnvironment(service, 'other');

        await service.connect(first.id);

        expect(service.source()).toBe('tunnel');

        await service.connect(second.id);

        expect(service.source()).toBe('none');
        expect(reloadWindows).toHaveBeenCalledTimes(2);
    });

    test('a tunnel that dropped keeps its address for the window while it is restored, and the window stays on it', async () => {
        const { service, connections, reloadWindows } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);
        connections[0].listener.status({ state: 'reconnecting', since: 1, reason: 'Dropped' });

        expect(service.source()).toBe('tunnel');
        expect(service.address()).toBeDefined();
        expect(reloadWindows).toHaveBeenCalledTimes(1);
    });

    test('moving to another environment stops the first and reloads once; connecting the same one again does not reload', async () => {
        const { service, reloadWindows, connections } = await setup({
            other: { outcome: 'connected', port: 51001, token: 'token-b' },
        });
        const first = await addEnvironment(service, 'build');
        const second = await addEnvironment(service, 'other');

        await service.connect(first.id);
        await service.connect(second.id);

        expect(connections[0].disposed).toBe(true);
        expect(service.address()).toEqual({ url: 'http://127.0.0.1:51001', token: 'token-b' });
        expect(reloadWindows).toHaveBeenCalledTimes(2);

        await service.connect(second.id);

        expect(connections).toHaveLength(3);
        expect(reloadWindows).toHaveBeenCalledTimes(2);
    });

    test('refuses an id that is not a saved environment, whatever the page sent', async () => {
        const { service, connections } = await setup();

        for (const id of [
            '../../etc/passwd',
            '',
            'env_aaaaaaaaaaaaaaaa',
            undefined,
            null,
            5,
            {},
            ['env_aaaaaaaaaaaaaaaa'],
            'ssh://evil.example.com',
        ]) {
            await expect(service.connect(id)).rejects.toThrow(RemoteInputError);
        }

        expect(connections).toEqual([]);
    });

    test('a connection that is not the current one cannot change the state or move the window', async () => {
        const { service, connections, daemonChanged } = await setup();
        const first = await addEnvironment(service, 'build');
        const second = await addEnvironment(service, 'other');

        await service.connect(first.id);

        const stale = connections[0];

        await service.connect(second.id);
        stale.listener.status({ state: 'failed', failure: 'auth', message: 'late' });
        stale.listener.address({ url: 'http://127.0.0.1:1', token: 'late' });

        expect(service.state().status.state).toBe('connected');
        expect(daemonChanged).not.toHaveBeenCalled();
    });

    test('tells the windows when the current connection finds the daemon at another address', async () => {
        const { service, connections, daemonChanged } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);
        connections[0].listener.address({ url: 'http://127.0.0.1:51000', token: 'token-new' });

        expect(daemonChanged).toHaveBeenCalledWith({ url: 'http://127.0.0.1:51000', token: 'token-new' });
    });

    test('the address is the loopback of this computer whatever the host is called', async () => {
        const { service } = await setup();
        const { id } = await service.save({ name: 'x', host: 'evil.example.com', port: 22 });

        await service.connect(id);

        expect(new URL(service.address()!.url).hostname).toBe('127.0.0.1');
    });
});

describe('trusting a host', () => {
    test('writes the key the person confirmed, then connects and reloads', async () => {
        const scripts: Record<string, Script> = { build: { outcome: 'needs-trust' } };
        const { service, known, reloadWindows } = await setup(scripts);
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        scripts.build = { outcome: 'connected' };

        await service.trust(id, shownKey.fingerprint);

        expect(await known.has('build')).toBe(true);
        expect(service.state().status.state).toBe('connected');
        expect(service.source()).toBe('tunnel');
        // Once for the first connection that ended without an address, once for the trusted one that has it.
        expect(reloadWindows).toHaveBeenCalledTimes(2);
    });

    test('refuses a key that changed between the two looks: nothing is trusted, and the new fingerprint is shown', async () => {
        const scripts: Record<string, Script> = { build: { outcome: 'needs-trust' } };
        const { service, known } = await setup(scripts);
        const { id } = await addEnvironment(service, 'build');
        const confirmed = shownKey.fingerprint;

        await service.connect(id);

        shownKey = keyOf(2);

        await expect(service.trust(id, confirmed)).rejects.toMatchObject({ failure: 'host-key-changed' });

        expect(await known.has('build')).toBe(false);
        expect(service.state().status).toMatchObject({ state: 'needs-trust', fingerprint: shownKey.fingerprint });

        shownKey = keyOf(1);
    });

    test('trusts only the fingerprint that was shown, even when the host offers another key too', async () => {
        const { service, known } = await setup({ build: { outcome: 'needs-trust' } });
        const { id } = await addEnvironment(service, 'build');
        const other = keyOf(3);

        await service.connect(id);

        otherKeys = [other];

        try {
            await expect(service.trust(id, other.fingerprint)).rejects.toThrow(RemoteInputError);

            expect(await known.has('build')).toBe(false);
            expect(service.state().status).toMatchObject({ state: 'needs-trust', fingerprint: shownKey.fingerprint });
        } finally {
            otherKeys = [];
        }
    });

    test('has nothing to trust unless that environment is the active one and waits for it', async () => {
        const { service, known } = await setup({ build: { outcome: 'needs-trust' }, other: { outcome: 'connected' } });
        const first = await addEnvironment(service, 'build');
        const second = await addEnvironment(service, 'other');

        // Not active yet.
        await expect(service.trust(first.id, shownKey.fingerprint)).rejects.toThrow(RemoteInputError);

        await service.connect(second.id);

        // Active, but connected.
        await expect(service.trust(second.id, shownKey.fingerprint)).rejects.toThrow(RemoteInputError);
        // Waiting, but not the active one.
        await expect(service.trust(first.id, shownKey.fingerprint)).rejects.toThrow(RemoteInputError);
        expect(await known.has('build')).toBe(false);
    });

    test.each(['', 'SHA256:short', 'MD5:aa:bb', 42, null, { fingerprint: 'x' }])(
        'refuses the fingerprint %j',
        async fingerprint => {
            const { service } = await setup({ build: { outcome: 'needs-trust' } });
            const { id } = await addEnvironment(service, 'build');

            await service.connect(id);
            await expect(service.trust(id, fingerprint)).rejects.toThrow(RemoteInputError);
        }
    );
});

describe('disconnecting, changing and removing', () => {
    test('disconnect stops the connection, forgets the active id and moves the windows back to this machine', async () => {
        const { service, store, connections, reloadWindows } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);
        await service.disconnect();

        expect(connections[0].disposed).toBe(true);
        expect(service.state()).toMatchObject({ activeId: null, status: { state: 'idle' } });
        expect(service.address()).toBeUndefined();
        expect(store.activeId).toBeNull();
        expect(reloadWindows).toHaveBeenCalledTimes(2);
    });

    test('disconnect from an environment that failed loads the window again, onto this machine', async () => {
        const { service, reloadWindows } = await setup({ build: { outcome: 'failed' } });
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        expect(reloadWindows).toHaveBeenCalledTimes(1);

        await service.disconnect();

        expect(service.state().activeId).toBeNull();
        expect(service.source()).toBe('local');
        expect(reloadWindows).toHaveBeenCalledTimes(2);
    });

    test('disconnect with this machine already in use reloads nothing', async () => {
        const { service, reloadWindows } = await setup();

        await service.disconnect();

        expect(service.source()).toBe('local');
        expect(reloadWindows).not.toHaveBeenCalled();
    });

    test('disconnect during a connection that has not settled stops it', async () => {
        const { service, connections } = await setup({ build: { outcome: 'hang' } });
        const { id } = await addEnvironment(service, 'build');
        const connecting = service.connect(id);

        await new Promise(resolve => setTimeout(resolve, 20));
        await service.disconnect();

        expect(connections[0].disposed).toBe(true);
        expect(service.state()).toMatchObject({ activeId: null, status: { state: 'idle' } });
        connections[0].listener.status({ state: 'failed', failure: 'unknown', message: 'never' });
        void connecting;
    });

    test('removing the active environment disconnects it, forgets it and its trusted host key', async () => {
        const { service, known, store } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await known.add('build', shownKey, id);
        await service.connect(id);
        await service.remove(id);

        expect(store.list()).toEqual([]);
        expect(service.address()).toBeUndefined();
        expect(await known.has('build')).toBe(false);
    });

    test('removing another environment leaves the connection alone', async () => {
        const { service, connections } = await setup();
        const first = await addEnvironment(service, 'build');
        const second = await addEnvironment(service, 'other');

        await service.connect(first.id);
        await service.remove(second.id);

        expect(connections[0].disposed).toBe(false);
        expect(service.state()).toMatchObject({ activeId: first.id, status: { state: 'connected' } });
    });

    test('renaming the active environment keeps the connection; changing where it connects ends it and its trust', async () => {
        const { service, known } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await known.add('build', shownKey, id);
        await service.connect(id);
        await service.save({ id, name: 'Renamed', host: 'build' });

        expect(service.state()).toMatchObject({ activeId: id, status: { state: 'connected' } });

        await service.save({ id, name: 'Renamed', host: 'build', port: 2200 });

        expect(service.state()).toMatchObject({ activeId: null, status: { state: 'idle' } });
        expect(await known.has('build')).toBe(false);
    });

    test('refuses an environment with a hostile field, and stores nothing of it', async () => {
        const { service, store } = await setup();

        for (const input of [
            { name: 'x', host: '-oProxyCommand=touch /tmp/pwned' },
            { name: 'x', host: 'h', user: '-l' },
            { name: 'x', host: 'h', port: '22; id' },
            { name: 'x', host: 'h', identityFile: '/k\n-oProxyCommand=x' },
            { name: 'x', host: 'h', dataDir: '/d\0' },
            'host',
        ]) {
            await expect(service.save(input)).rejects.toThrow(RemoteInputError);
        }

        expect(store.list()).toEqual([]);
        expect(service.state().environments).toEqual([]);
    });

    test('never holds a token in what it stores or tells', async () => {
        const { service, dir, states } = await setup({
            build: { outcome: 'connected', token: 'tok_must_stay_in_memory' },
        });
        const { id } = await service.save({ name: 'x', host: 'build', token: 'tok_must_stay_in_memory' });

        await service.connect(id);

        expect(readFileSync(path.join(dir, 'environments.json'), 'utf8')).not.toContain('tok_must_stay_in_memory');
        expect(JSON.stringify([service.state(), states])).not.toContain('tok_must_stay_in_memory');
    });
});

describe('launching with an environment that was active', () => {
    test('connects it without reloading anything, and says what became of it', async () => {
        const first = await setup();
        const { id } = await addEnvironment(first.service, 'build');

        await first.store.setActive(id);

        const status = await first.service.launch(1000);

        expect(status).toMatchObject({ state: 'connected' });
        expect(first.reloadWindows).not.toHaveBeenCalled();
        expect(first.service.address()).toBeDefined();
    });

    test('with none active it is idle and starts nothing', async () => {
        const { service, connections } = await setup();

        expect(await service.launch(1000)).toEqual({ state: 'idle' });
        expect(connections).toEqual([]);
    });

    test('a failure to start it is a status for the launch dialog, not a rejection that ends the launch', async () => {
        const { service, store } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await store.setActive(id);
        vi.spyOn(store, 'setActive').mockRejectedValue(new Error('No space left on device'));

        expect(await service.launch(1000)).toMatchObject({ state: 'failed', failure: 'unknown' });
        expect(await service.retry(1000)).toMatchObject({ state: 'failed', failure: 'unknown' });
    });

    test('stops waiting after the time given, with the connection still being made', async () => {
        const { service, store } = await setup({ build: { outcome: 'hang' } });
        const { id } = await addEnvironment(service, 'build');

        await store.setActive(id);

        const started = Date.now();
        const status = await service.launch(60);

        expect(status.state).toBe('connecting');
        expect(Date.now() - started).toBeLessThan(1000);
    });

    test('retry replaces the connection that did not settle', async () => {
        const scripts: Record<string, Script> = { build: { outcome: 'hang' } };
        const { service, store, connections } = await setup(scripts);
        const { id } = await addEnvironment(service, 'build');

        await store.setActive(id);
        await service.launch(30);

        scripts.build = { outcome: 'connected' };

        expect(await service.retry(1000)).toMatchObject({ state: 'connected' });
        expect(connections[0].disposed).toBe(true);
    });

    test('dispose also stops a connect that was waiting its turn: no connection is made after the app quit', async () => {
        const scripts: Record<string, Script> = { first: { outcome: 'hang' }, second: { outcome: 'connected' } };
        const { service, connections } = await setup(scripts);
        const first = await addEnvironment(service, 'first');
        const second = await addEnvironment(service, 'second');
        const running = service.connect(first.id);
        const waiting = service.connect(second.id);

        await vi.waitFor(() => expect(connections).toHaveLength(1));
        service.dispose();
        await Promise.all([running, waiting]);

        expect(connections).toHaveLength(1);
        expect(connections[0].disposed).toBe(true);
        expect(service.address()).toBeUndefined();
    });

    test('disconnect cancels an active installation check and an installation waiting behind it', async () => {
        let probeCount = 0;
        const sshRunner: SshRunner = {
            ...runner,
            run: async (program, args, options) => {
                if (program !== 'ssh' || args.includes('-G')) return runner.run(program, args, options);
                probeCount++;
                return new Promise(resolve =>
                    options.signal?.addEventListener(
                        'abort',
                        () =>
                            resolve({
                                code: null,
                                signal: 'SIGKILL',
                                stdout: '',
                                stderr: '',
                            }),
                        { once: true }
                    )
                );
            },
        };
        const { service, known } = await setup({ build: { outcome: 'no-daemon' } }, sshRunner);
        const { id } = await addEnvironment(service, 'build');
        await known.add('build', shownKey, id);
        await service.connect(id);
        const checking = expect(service.checkInstall(id)).rejects.toThrow();
        await vi.waitFor(() => expect(probeCount).toBe(1));
        const duplicate = expect(service.checkInstall(id)).rejects.toThrow();
        const installation = expect(service.install(id)).rejects.toThrow('cancelled');
        const disconnecting = service.disconnect();

        await Promise.all([checking, duplicate, installation, disconnecting]);
        expect(probeCount).toBe(1);
        expect(service.state()).toMatchObject({ activeId: null, status: { state: 'idle' } });
    });

    test('disconnect cancels an installation queued behind a pending connection', async () => {
        const { service, connections } = await setup({ build: { outcome: 'hang' } });
        const { id } = await addEnvironment(service, 'build');
        const connecting = service.connect(id);
        await vi.waitFor(() => expect(connections).toHaveLength(1));

        const installation = expect(service.install(id)).rejects.toThrow('cancelled');
        const disconnecting = service.disconnect();
        await Promise.all([connecting, installation, disconnecting]);

        expect(service.state()).toMatchObject({ activeId: null, status: { state: 'idle' } });
    });

    test('rejects a connection while an installation is queued', async () => {
        const { service, connections } = await setup({ build: { outcome: 'hang' }, other: { outcome: 'connected' } });
        const build = await addEnvironment(service, 'build');
        const other = await addEnvironment(service, 'other');
        const connecting = service.connect(build.id);
        await vi.waitFor(() => expect(connections).toHaveLength(1));
        const operationId = '12345678-1234-1234-1234-123456789abc';
        const installation = expect(service.install(build.id, operationId)).rejects.toThrow('cancelled');

        expect(service.state().installations?.[operationId]).toBe('pending');
        expect(service.state().installingId).toBe(build.id);
        const secondId = '12345678-1234-1234-1234-123456789abd';
        await expect(service.install(other.id, secondId)).rejects.toThrow('already in progress');
        expect(service.state().installations).toMatchObject({ [operationId]: 'pending', [secondId]: 'failed' });

        await expect(service.connect(other.id)).rejects.toThrow('Disconnect to cancel');
        const disconnecting = service.disconnect();
        await Promise.all([connecting, installation, disconnecting]);
        expect(connections).toHaveLength(1);
        expect(service.state().installations?.[operationId]).toBe('failed');
        expect(service.state().installingId).toBeUndefined();
    });

    test('publishes a successful installation before reloading the window', async () => {
        const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        const archive = Buffer.from('verified package');
        const entry = (arch: string) => ({
            name: `clowdy-server-42-linux-${arch}.tar.gz`,
            size: archive.length,
            sha256: sha256(archive),
        });
        const manifest = signServerManifest(
            { version: 42, protocol: 7, archives: { x64: entry('x64'), arm64: entry('arm64') } },
            privateKey
        );
        const sshRunner: SshRunner = {
            ...runner,
            run: async (_program, args) => ({
                code: 0,
                signal: null,
                stderr: '',
                stdout: args.includes('-G') ? 'hostname build\nport 22\n' : 'x64',
            }),
        };
        const scripts: Record<string, Script> = { build: { outcome: 'no-daemon' } };
        const { service, known, reloadWindows } = await setup(scripts, sshRunner);
        const { id } = await addEnvironment(service, 'build');
        await known.add('build', shownKey, id);
        await service.connect(id);
        service.setPackageSource({
            repo: 'example/repo',
            shellVersion: '1.0.0',
            bundleVersion: 42,
            protocol: 7,
            publicKey,
            fetch: async url => new Response(url.endsWith('.json') ? manifest : archive),
        });
        scripts.build = { outcome: 'connected' };
        const operationId = '12345678-1234-1234-1234-123456789abc';
        let outcomeAtReload: string | undefined;
        reloadWindows.mockImplementation(() => {
            outcomeAtReload = service.state().installations?.[operationId];
        });

        await service.install(id, operationId);

        expect(outcomeAtReload).toBe('succeeded');
        expect(service.state().status).toMatchObject({ state: 'connected', serverVersion: '1' });
    });

    test.each(['complete', 'cancel'] as const)('updates and reconnects: %s', async outcome => {
        const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
            privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
            publicKeyEncoding: { type: 'spki', format: 'pem' },
        });
        const archive = Buffer.from('verified package');
        const entry = (arch: string) => ({
            name: `clowdy-server-42-linux-${arch}.tar.gz`,
            size: archive.length,
            sha256: sha256(archive),
        });
        const manifest = signServerManifest(
            { version: 42, protocol: 7, archives: { x64: entry('x64'), arm64: entry('arm64') } },
            privateKey
        );
        const commands: string[] = [];
        const sshRunner: SshRunner = {
            ...runner,
            run: async (_program, args, options) => {
                if (args.includes('-G'))
                    return { code: 0, signal: null, stderr: '', stdout: 'hostname build\nport 22\n' };
                commands.push(args.at(-1)!);
                return { code: 0, signal: null, stderr: '', stdout: options.input ? '' : 'x64 41' };
            },
        };
        const { service, known, connections, states, scripts } = await setup({}, sshRunner, 0);
        const { id } = await addEnvironment(service, 'build');
        await known.add('build', shownKey, id);
        await service.connect(id);
        service.setPackageSource({
            repo: 'example/repo',
            shellVersion: '1.0.0',
            bundleVersion: 42,
            protocol: 7,
            publicKey,
            fetch: async url => new Response(url.endsWith('.json') ? manifest : archive),
        });
        if (outcome === 'cancel') scripts.build = { outcome: 'hang' };
        const update = service.update(id);
        if (outcome === 'cancel') {
            await vi.waitFor(() => expect(connections).toHaveLength(2));
            const disconnect = service.disconnect();
            await expect(update).rejects.toThrow();
            await disconnect;
            expect(service.state()).toMatchObject({ activeId: null, updateResult: { id, failed: true } });
            return;
        }
        await update;
        expect(commands.at(-1)).toContain('--update-only');
        expect(connections).toHaveLength(2);
        expect(states.some(state => state.updatingId === id && state.status.state === 'connecting')).toBe(true);
        expect(service.state()).toMatchObject({
            activeId: id,
            status: { state: 'connected' },
            updateResult: { id, failed: false },
        });
    });

    test('does not download an update when the server is already current', async () => {
        const sshRunner: SshRunner = {
            ...runner,
            run: async (_program, args) => ({
                code: 0,
                signal: null,
                stderr: '',
                stdout: args.includes('-G') ? 'hostname build\nport 22\n' : 'x64 42',
            }),
        };
        const { service, known } = await setup({}, sshRunner, 0);
        const { id } = await addEnvironment(service, 'build');
        await known.add('build', shownKey, id);
        await service.connect(id);
        const fetch = vi.fn();
        service.setPackageSource({
            repo: 'example/repo',
            shellVersion: '1.0.0',
            bundleVersion: 42,
            protocol: 7,
            publicKey: 'key',
            fetch,
        });
        await expect(service.update(id)).rejects.toThrow();
        expect(fetch).not.toHaveBeenCalled();
    });

    test.each([undefined, 2])('refuses an update when health is unavailable or chats are active: %s', async health => {
        const { service } = await setup({}, runner, health);
        const { id } = await addEnvironment(service, 'build');
        await service.connect(id);
        service.setPackageSource({
            repo: 'example/repo',
            shellVersion: '1.0.0',
            bundleVersion: 42,
            protocol: 7,
            publicKey: 'key',
            fetch: async () => {
                throw new Error('must not download');
            },
        });
        await expect(service.update(id)).rejects.toThrow(
            health === undefined ? 'health is unavailable' : 'Chats are active'
        );
        expect(service.state().updatingId).toBeUndefined();
    });

    test('dispose ends the connection without waiting', async () => {
        const { service, connections } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);
        service.dispose();

        expect(connections[0].disposed).toBe(true);
    });
});

test('accepts SSH identity paths relative to the user home', async () => {
    const { service } = await setup();
    const saved = await service.save({ name: 'Server', host: 'server', identityFile: '~/.ssh/id_ed25519' });
    expect(saved.identityFile).toBe('/home/test/.ssh/id_ed25519');
});

test('retired Direct records cannot connect, become SSH records or remove credentials', async () => {
    const { service, store, connections, dir } = await setup();
    const env = await store.save({ transport: 'direct', host: '127.0.0.1', port: 4321 });
    await store.setActive(env.id);
    mkdirSync(path.join(dir, 'secrets'));
    const secretFile = path.join(dir, 'secrets', `${env.id}.secret`);
    writeFileSync(secretFile, 'saved encrypted credential');
    const metadata = readFileSync(store.file, 'utf8');
    expect(await service.launch(100)).toMatchObject({ state: 'failed', failure: 'auth' });
    expect(service.source()).toBe('none');
    expect(store.activeId).toBe(env.id);
    expect(service.address()).toBeUndefined();
    expect(connections).toHaveLength(0);
    await expect(service.save({ ...env, transport: undefined })).rejects.toBeInstanceOf(RemoteInputError);
    await expect(service.remove(env.id)).rejects.toBeInstanceOf(RemoteInputError);
    await service.disconnect();
    const ssh = await service.save({ host: 'ssh-server' });
    await service.connect(ssh.id);
    expect(service.state().status.state).toBe('connected');
    expect(store.get(env.id)).toEqual(env);
    expect(readFileSync(secretFile, 'utf8')).toBe('saved encrypted credential');
    const reloaded = new EnvironmentStore(dir);
    await reloaded.load();
    expect(reloaded.get(env.id)).toEqual(env);
    expect(JSON.parse(metadata).environments).toContainEqual(env);
    service.dispose();
});

test('refuses new Direct connection inputs', async () => {
    const { service, store } = await setup();
    await expect(
        service.save({ transport: 'direct', host: '127.0.0.1', port: 4321, token: 'secret' })
    ).rejects.toBeInstanceOf(RemoteInputError);
    expect(store.list()).toEqual([]);
});

const enrolledSelection = { connectionId: 'local', backendId: 'backend', userId: 'user', machineId: 'machine' };
function enrolledFixture() {
    let callback: Parameters<NonNullable<RemoteServiceDeps['enrolled']>['open']>[1];
    const address = { url: 'http://127.0.0.1:52000', token: 'local-adapter-secret' };
    const connection = { address: address as DaemonAddress | undefined };
    const deps: NonNullable<RemoteServiceDeps['enrolled']> = {
        resolve: async selection => ({ ...selection }),
        open: async (_selection, status) => {
            callback = status;
            connection.address = address;
            status?.('connected');
            return connection;
        },
        stop: async () => {
            connection.address = undefined;
        },
    };
    return { deps, connection, status: (status: 'offline' | 'revoked' | 'connected') => callback?.(status) };
}

test('switches local to enrolled and back without SSH metadata or persisted secrets', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    expect([f.service.source(), f.service.state().activeId, f.service.state().enrolled]).toEqual([
        'enrolled',
        null,
        enrolledSelection,
    ]);
    expect(readFileSync(f.store.file, 'utf8')).not.toContain('local-adapter-secret');
    const restored = new EnvironmentStore(f.dir);
    await restored.load();
    expect(restored.enrolled).toEqual(enrolledSelection);
    await f.service.disconnect();
    expect([f.service.source(), f.service.state().enrolled, enrolled.connection.address]).toEqual([
        'local',
        undefined,
        undefined,
    ]);
    expect(f.reloadWindows).toHaveBeenCalledTimes(2);
});

test('switches enrolled to SSH and back using separate selections', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    const ssh = await addEnvironment(f.service, 'host');
    await f.service.connectEnrolled(enrolledSelection);
    await f.service.connect(ssh.id);
    expect([f.service.source(), f.service.state().enrolled]).toEqual(['tunnel', undefined]);
    await f.service.connectEnrolled(enrolledSelection);
    expect([f.service.source(), f.connections[0]?.disposed]).toEqual(['enrolled', true]);
    f.service.dispose();
});

test('reports offline and revoked enrolled access without local fallback', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    enrolled.status('offline');
    expect(f.service.state().status.state).toBe('reconnecting');
    enrolled.status('revoked');
    expect([f.service.state().status, f.service.source()]).toEqual([
        { state: 'failed', failure: 'auth', message: 'Workspace access is unavailable' },
        'none',
    ]);
    expect(f.reloadWindows).toHaveBeenCalledTimes(2);
    await f.service.disconnect();
    enrolled.status('connected');
    expect([f.service.source(), f.service.state().status.state]).toEqual(['local', 'idle']);
});

test('refuses a directory identity mismatch', async () => {
    const enrolled = enrolledFixture();
    enrolled.deps.resolve = async selection => ({ ...selection, userId: 'other' });
    const f = await setup({}, runner, undefined, enrolled.deps);
    await expect(f.service.connectEnrolled(enrolledSelection)).rejects.toThrow();
    expect(f.service.source()).toBe('local');
});

test('does not publish a stale enrolled open after disconnect', async () => {
    const enrolled = enrolledFixture();
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>(resolve => {
        started = resolve;
    });
    enrolled.deps.open = async () => {
        started();
        await new Promise<void>(resolve => {
            release = resolve;
        });
        return enrolled.connection;
    };
    const f = await setup({}, runner, undefined, enrolled.deps);
    const opening = f.service.connectEnrolled(enrolledSelection);
    await waiting;
    await f.service.disconnect();
    release();
    await opening;
    expect([f.service.source(), f.service.address()]).toEqual(['local', undefined]);
});

test('disconnect cancels a hung canonical directory lookup', async () => {
    const enrolled = enrolledFixture();
    let started!: () => void;
    const waiting = new Promise<void>(resolve => {
        started = resolve;
    });
    enrolled.deps.resolve = () => {
        started();
        return new Promise(() => undefined);
    };
    const f = await setup({}, runner, undefined, enrolled.deps);
    const opening = f.service.connectEnrolled(enrolledSelection);
    await waiting;
    await f.service.disconnect();
    await opening;
    expect(f.service.source()).toBe('local');
});

test('restores enrolled selection without falling back when directory access was removed', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.store.setEnrolled(enrolledSelection);
    enrolled.deps.resolve = async () => undefined;
    expect((await f.service.launch(100)).state).toBe('failed');
    expect(f.service.source()).toBe('none');
});

test('main invalidation reports lost backend access and retains enrolled selection', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    f.service.enrolledInvalidated(enrolledSelection.connectionId);
    expect([f.service.source(), f.service.state().status.state, f.service.state().enrolled]).toEqual([
        'none',
        'failed',
        enrolledSelection,
    ]);
});

test('a refused enrolled target keeps the working enrolled machine', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    const stop = vi.spyOn(enrolled.deps, 'stop');
    const other = { ...enrolledSelection, connectionId: 'other-connection', machineId: 'other-machine' };
    enrolled.deps.resolve = async selection => (selection.machineId === 'other-machine' ? undefined : selection);
    await expect(f.service.connectEnrolled(other)).rejects.toThrow();
    enrolled.deps.resolve = async () => {
        throw new Error('directory unavailable');
    };
    await expect(f.service.connectEnrolled(other)).rejects.toThrow();
    expect(stop).not.toHaveBeenCalled();
    expect([f.service.source(), f.service.state().status.state, f.service.state().enrolled]).toEqual([
        'enrolled',
        'connected',
        enrolledSelection,
    ]);
});

test('connecting an unknown SSH environment keeps the working enrolled machine', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    const stop = vi.spyOn(enrolled.deps, 'stop');
    await expect(f.service.connect('00000000-0000-4000-8000-000000000000')).rejects.toThrow();
    expect(stop).not.toHaveBeenCalled();
    expect([f.service.source(), f.service.state().enrolled]).toEqual(['enrolled', enrolledSelection]);
});

test('an enrolled target that fails to persist keeps the working environment', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    const stop = vi.spyOn(enrolled.deps, 'stop');
    vi.spyOn(f.store, 'setEnrolled').mockRejectedValueOnce(new Error('disk full'));
    await expect(f.service.connectEnrolled({ ...enrolledSelection, connectionId: 'next-connection' })).rejects.toThrow(
        'disk full'
    );
    expect(stop).not.toHaveBeenCalled();
    expect([f.service.source(), f.service.state().enrolled]).toEqual(['enrolled', enrolledSelection]);
});

test('invalidation reloads windows off the stale enrolled address', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    f.reloadWindows.mockClear();
    f.service.enrolledInvalidated(enrolledSelection.connectionId);
    expect(f.reloadWindows).toHaveBeenCalledTimes(1);
});

test('returns trusted enrolled mode and selection only with the local adapter address', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    expect(f.service.windowAddress()).toEqual({
        ...enrolled.connection.address,
        mode: 'enrolled-http-sse',
        selection: enrolledSelection,
    });
    await f.service.disconnect();
    expect(f.service.windowAddress()).toBeUndefined();
});

test('drops a delayed explicit selection after a newer local switch', async () => {
    const enrolled = enrolledFixture();
    let release!: () => void;
    enrolled.deps.select = async () => {
        await new Promise<void>(resolve => {
            release = resolve;
        });
        return enrolledSelection;
    };
    const f = await setup({}, runner, undefined, enrolled.deps);
    const pending = f.service.selectEnrolled('local', 'machine');
    await f.service.disconnect();
    release();
    await pending;
    expect([f.service.source(), f.service.state().enrolled]).toEqual(['local', undefined]);
});

test('a refused explicit selection leaves the working enrolled status live', async () => {
    const enrolled = enrolledFixture();
    const f = await setup({}, runner, undefined, enrolled.deps);
    await f.service.connectEnrolled(enrolledSelection);
    enrolled.deps.select = async () => undefined;
    await expect(f.service.selectEnrolled('local', 'other')).rejects.toThrow('Workspace access is unavailable');
    enrolled.status('offline');
    expect(f.service.state().status.state).toBe('reconnecting');
});

test('an SSH switch drops a delayed explicit enrolled selection', async () => {
    const enrolled = enrolledFixture();
    let release!: () => void;
    enrolled.deps.select = async () => {
        await new Promise<void>(resolve => {
            release = resolve;
        });
        return enrolledSelection;
    };
    const f = await setup({}, runner, undefined, enrolled.deps);
    const env = await f.service.save({ name: 'box', host: 'box.example', user: 'dev', port: 22 } as never);
    const pending = f.service.selectEnrolled('local', 'machine');
    await f.service.connect(env.id).catch(() => undefined);
    release();
    await pending;
    expect(f.service.state().enrolled).toBeUndefined();
});
