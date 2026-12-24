import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';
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
    relayPort?: number;
    reverseLocalPort?: number;
    distro?: string;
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
                ...(this.script.relayPort !== undefined && {
                    relayPort: this.script.relayPort,
                    reverseLocalPort: this.script.reverseLocalPort ?? 5500,
                }),
            };
            this.#set({
                state: 'connected',
                serverVersion: '1',
                protocol: 1,
                ...(this.script.distro && { distro: this.script.distro }),
            });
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
    extra: Partial<RemoteServiceDeps> = {}
) {
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-remote-service-'));

    folders.push(dir);

    const store = new EnvironmentStore(dir, { platform: 'linux', home: '/home/test' });
    const known = new KnownHosts(path.join(dir, 'known_hosts'));
    const daemonChanged = vi.fn();
    const connections: FakeConnection[] = [];
    const states: RemoteState[] = [];

    await store.load();

    const service = new RemoteService({
        store,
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
        daemonChanged,
        ...extra,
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

    return { service, store, known, daemonChanged, connections, states, dir, scripts };
}

afterEach(() => {
    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function addEnvironment(service: RemoteService, host: string, name = host): Promise<RemoteEnvironment> {
    return service.save({ name, host });
}

describe('connecting an environment', () => {
    test('connects an environment, exposes its tunnel address, and stores no active selection on disk', async () => {
        const { service, store, connections } = await setup();
        const { id } = await addEnvironment(service, 'build');

        expect(service.state().statuses).toEqual({});

        await service.connect(id);

        expect(service.state().statuses[id]).toMatchObject({ state: 'connected' });
        expect(service.address(id)).toEqual({ url: 'http://127.0.0.1:51000', token: 'token-a' });
        expect(connections).toHaveLength(1);

        const again = new EnvironmentStore(store.dir, { platform: 'linux' });

        await again.load();

        expect(again.get(id)?.host).toBe('build');
    });

    test('pushes every change of state to the listeners, ending with the settled one', async () => {
        const { service, states } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        expect(states.map(state => state.statuses[id]?.state)).toEqual([
            undefined,
            'connecting',
            'connecting',
            'connected',
        ]);
    });

    test('while it waits for trust, leaves no tunnel address', async () => {
        const { service } = await setup({ build: { outcome: 'needs-trust' } });
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        expect(service.state().statuses[id]).toMatchObject({ state: 'needs-trust' });
        expect(service.address(id)).toBeUndefined();
    });

    test('a failure keeps the failed status for that environment and leaves no tunnel address', async () => {
        const { service } = await setup({ build: { outcome: 'failed' } });
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        expect(service.state().statuses[id]).toMatchObject({ state: 'failed', failure: 'unreachable' });
        expect(service.address(id)).toBeUndefined();
    });

    test('connects multiple SSH environments concurrently, and a failure on one leaves the other connected', async () => {
        const { service, connections } = await setup({
            first: { outcome: 'connected', port: 51000, token: 'token-a' },
            second: { outcome: 'connected', port: 51001, token: 'token-b' },
            broken: { outcome: 'failed' },
        });
        const first = await addEnvironment(service, 'first');
        const second = await addEnvironment(service, 'second');
        const broken = await addEnvironment(service, 'broken');

        await service.connect(first.id);
        await service.connect(second.id);
        await service.connect(broken.id);

        expect(connections[0].disposed).toBe(false);
        expect(connections[1].disposed).toBe(false);
        expect(service.address(first.id)).toEqual({ url: 'http://127.0.0.1:51000', token: 'token-a' });
        expect(service.address(second.id)).toEqual({ url: 'http://127.0.0.1:51001', token: 'token-b' });
        expect(service.address(broken.id)).toBeUndefined();
        expect(service.state().statuses[first.id]?.state).toBe('connected');
        expect(service.state().statuses[second.id]?.state).toBe('connected');
        expect(service.state().statuses[broken.id]).toMatchObject({ state: 'failed', failure: 'unreachable' });
    });

    test('a tunnel that dropped keeps its address while it is restored', async () => {
        const { service, connections } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);
        connections[0].listener.status({ state: 'reconnecting', since: 1, reason: 'Dropped' });

        expect(service.state().statuses[id]).toMatchObject({ state: 'reconnecting', reason: 'Dropped' });
        expect(service.address(id)).toBeDefined();
    });

    test('reconnecting the same environment disposes its earlier connection', async () => {
        const scripts: Record<string, Script> = {
            build: { outcome: 'connected', port: 51000, token: 'token-a' },
        };
        const { service, connections } = await setup(scripts);
        const env = await addEnvironment(service, 'build');

        await service.connect(env.id);
        scripts.build = { outcome: 'connected', port: 51001, token: 'token-b' };
        await service.connect(env.id);

        expect(connections[0].disposed).toBe(true);
        expect(service.address(env.id)).toEqual({ url: 'http://127.0.0.1:51001', token: 'token-b' });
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

    test('a stale replaced connection cannot overwrite state or emit daemonChanged', async () => {
        const { service, connections, daemonChanged } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        const stale = connections[0];

        await service.connect(id);
        stale.listener.status({ state: 'failed', failure: 'auth', message: 'late' });
        stale.listener.address({ url: 'http://127.0.0.1:1', token: 'late' });

        expect(service.state().statuses[id]?.state).toBe('connected');
        expect(daemonChanged).not.toHaveBeenCalled();
    });

    test('notifies daemonChanged with the environment id when a connection finds a new address', async () => {
        const { service, connections, daemonChanged } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);
        connections[0].listener.address({ url: 'http://127.0.0.1:51000', token: 'token-new' });

        expect(daemonChanged).toHaveBeenCalledWith(id, { url: 'http://127.0.0.1:51000', token: 'token-new' });
    });

    test('the address is the loopback of this computer whatever the host is called', async () => {
        const { service } = await setup();
        const { id } = await service.save({ name: 'x', host: 'evil.example.com', port: 22 });

        await service.connect(id);

        expect(new URL(service.address(id)!.url).hostname).toBe('127.0.0.1');
    });
});

describe('trusting a host', () => {
    test('writes the key the person confirmed, then connects', async () => {
        const scripts: Record<string, Script> = { build: { outcome: 'needs-trust' } };
        const { service, known } = await setup(scripts);
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);

        scripts.build = { outcome: 'connected' };

        await service.trust(id, shownKey.fingerprint);

        expect(await known.has('build')).toBe(true);
        expect(service.state().statuses[id]?.state).toBe('connected');
        expect(service.address(id)).toBeDefined();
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
        expect(service.state().statuses[id]).toMatchObject({ state: 'needs-trust', fingerprint: shownKey.fingerprint });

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
            expect(service.state().statuses[id]).toMatchObject({
                state: 'needs-trust',
                fingerprint: shownKey.fingerprint,
            });
        } finally {
            otherKeys = [];
        }
    });

    test('has nothing to trust unless that environment waits for trust', async () => {
        const { service, known } = await setup({ build: { outcome: 'needs-trust' }, other: { outcome: 'connected' } });
        const first = await addEnvironment(service, 'build');
        const second = await addEnvironment(service, 'other');

        // Not connected yet.
        await expect(service.trust(first.id, shownKey.fingerprint)).rejects.toThrow(RemoteInputError);

        await service.connect(second.id);

        // Connected without waiting for trust.
        await expect(service.trust(second.id, shownKey.fingerprint)).rejects.toThrow(RemoteInputError);
        // First still has not connected yet.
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
    test('disconnect stops only that connection and clears its status and address', async () => {
        const { service, connections } = await setup({
            first: { outcome: 'connected', port: 51000, token: 'token-a' },
            second: { outcome: 'connected', port: 51001, token: 'token-b' },
        });
        const first = await addEnvironment(service, 'first');
        const second = await addEnvironment(service, 'second');

        await service.connect(first.id);
        await service.connect(second.id);
        await service.disconnect(first.id);

        expect(connections[0].disposed).toBe(true);
        expect(connections[1].disposed).toBe(false);
        expect(service.state().statuses[first.id]).toBeUndefined();
        expect(service.state().statuses[second.id]).toMatchObject({ state: 'connected' });
        expect(service.address(first.id)).toBeUndefined();
        expect(service.address(second.id)).toEqual({ url: 'http://127.0.0.1:51001', token: 'token-b' });
    });

    test('disconnect from an environment that failed clears its failed status', async () => {
        const { service } = await setup({ build: { outcome: 'failed' } });
        const { id } = await addEnvironment(service, 'build');

        await service.connect(id);
        expect(service.state().statuses[id]?.state).toBe('failed');

        await service.disconnect(id);

        expect(service.state().statuses[id]).toBeUndefined();
    });

    test('disconnect on an idle environment is a no-op', async () => {
        const { service } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await service.disconnect(id);

        expect(service.state().statuses).toEqual({});
    });

    test('disconnect during a connection that has not settled stops it', async () => {
        const { service, connections } = await setup({ build: { outcome: 'hang' } });
        const { id } = await addEnvironment(service, 'build');
        const connecting = service.connect(id);

        await new Promise(resolve => setTimeout(resolve, 20));
        await service.disconnect(id);

        expect(connections[0].disposed).toBe(true);
        expect(service.state().statuses[id]).toBeUndefined();
        connections[0].listener.status({ state: 'failed', failure: 'unknown', message: 'never' });
        void connecting;
    });

    test('removing a connected environment disconnects it, forgets it and its trusted host key', async () => {
        const { service, known, store } = await setup();
        const { id } = await addEnvironment(service, 'build');

        await known.add('build', shownKey, id);
        await service.connect(id);
        await service.remove(id);

        expect(store.list()).toEqual([]);
        expect(service.address(id)).toBeUndefined();
        expect(await known.has('build')).toBe(false);
    });

    test('removing another environment leaves existing connections alone', async () => {
        const { service, connections } = await setup();
        const first = await addEnvironment(service, 'build');
        const second = await addEnvironment(service, 'other');

        await service.connect(first.id);
        await service.remove(second.id);

        expect(connections[0].disposed).toBe(false);
        expect(service.state().statuses[first.id]).toMatchObject({ state: 'connected' });
    });

    test('reconnects an edited SSH target with fresh trust and keeps the connection on rename', async () => {
        const { service, known, connections } = await setup({ other: { outcome: 'needs-trust' } });
        const { id } = await addEnvironment(service, 'build');

        await known.add('build', shownKey, id);
        await service.connect(id);
        await service.setRemoteMachineIds(id, { cloud: 'machine_build' });
        await service.save({ id, name: 'Renamed', host: 'build' });

        expect(service.state().statuses[id]).toMatchObject({ state: 'connected' });
        expect(connections).toHaveLength(1);

        const withNewKey = await service.save({
            id,
            name: 'Build with new key',
            host: 'build',
            identityFile: '/keys/new',
        });
        expect(connections[1]?.environment).toEqual(withNewKey);
        expect(withNewKey.remoteMachineIds).toEqual({ cloud: 'machine_build' });
        expect(await known.has('build')).toBe(true);

        const saved = await service.save({ id, name: 'Renamed', host: 'other', port: 2200 });

        expect(connections[0]?.stopped).toBe(true);
        expect(connections[1]?.stopped).toBe(true);
        expect(connections[2]?.environment).toEqual(saved);
        expect(saved.remoteMachineIds).toBeUndefined();
        expect(service.state().statuses[id]).toMatchObject({ state: 'needs-trust' });
        expect(await known.has('build')).toBe(false);
    });

    test.each(['settings', 'trust'] as const)(
        'restores the previous SSH target if writing %s fails during an edit',
        async failure => {
            const { service, store, known, connections } = await setup();
            const { id } = await addEnvironment(service, 'build');
            await known.add('build', shownKey, id);
            await service.connect(id);
            const error = new Error('Could not write the file');
            if (failure === 'settings') vi.spyOn(store, 'save').mockRejectedValueOnce(error);
            else vi.spyOn(known, 'removeEnvironment').mockRejectedValueOnce(error);

            await expect(service.save({ id, host: 'other' })).rejects.toThrow(error);

            expect(store.get(id)?.host).toBe('build');
            expect(connections[1]?.environment.host).toBe('build');
            expect(service.state().statuses[id]).toMatchObject({ state: 'connected' });
            expect(await known.has('build')).toBe(true);
        }
    );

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

describe('installations, updates, and lifecycle', () => {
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
        expect(service.address(first.id)).toBeUndefined();
        expect(service.address(second.id)).toBeUndefined();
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
        const disconnecting = service.disconnect(id);

        await Promise.all([checking, duplicate, installation, disconnecting]);
        expect(probeCount).toBe(1);
        expect(service.state().statuses[id]).toBeUndefined();
    });

    test('disconnect cancels an installation queued behind a pending connection', async () => {
        const { service, connections } = await setup({ build: { outcome: 'hang' } });
        const { id } = await addEnvironment(service, 'build');
        const connecting = service.connect(id);
        await vi.waitFor(() => expect(connections).toHaveLength(1));

        const installation = expect(service.install(id)).rejects.toThrow('cancelled');
        const disconnecting = service.disconnect(id);
        await Promise.all([connecting, installation, disconnecting]);

        expect(service.state().statuses[id]).toBeUndefined();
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

        await expect(service.connect(build.id)).rejects.toThrow('Disconnect to cancel');
        const disconnecting = service.disconnect(build.id);
        await Promise.all([connecting, installation, disconnecting]);
        expect(connections).toHaveLength(1);
        expect(service.state().installations?.[operationId]).toBe('failed');
        expect(service.state().installingId).toBeUndefined();
    });

    test('publishes a successful installation once reconnected', async () => {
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
        const { service, known } = await setup(scripts, sshRunner);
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

        await service.install(id, operationId);

        expect(service.state().installations?.[operationId]).toBe('succeeded');
        expect(service.state().statuses[id]).toMatchObject({ state: 'connected', serverVersion: '1' });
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
            const disconnect = service.disconnect(id);
            await expect(update).rejects.toThrow();
            await disconnect;
            expect(service.state().statuses[id]).toBeUndefined();
            expect(service.state().updateResult).toEqual(expect.objectContaining({ id, failed: true }));
            return;
        }
        await update;
        expect(commands.at(-1)).toContain('--update-only');
        expect(connections).toHaveLength(2);
        expect(states.some(state => state.updatingId === id && state.statuses[id]?.state === 'connecting')).toBe(true);
        expect(service.state()).toMatchObject({
            updateResult: { id, failed: false },
        });
        expect(service.state().statuses[id]).toMatchObject({ state: 'connected' });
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
    mkdirSync(path.join(dir, 'secrets'));
    const secretFile = path.join(dir, 'secrets', `${env.id}.secret`);
    writeFileSync(secretFile, 'saved encrypted credential');
    const metadata = readFileSync(store.file, 'utf8');
    await service.connect(env.id);
    expect(service.state().statuses[env.id]).toMatchObject({ state: 'failed', failure: 'auth' });
    expect(service.address(env.id)).toBeUndefined();
    expect(connections).toHaveLength(0);
    await expect(service.save({ ...env, transport: undefined })).rejects.toBeInstanceOf(RemoteInputError);
    await expect(service.remove(env.id)).rejects.toBeInstanceOf(RemoteInputError);
    await service.disconnect(env.id);
    const ssh = await service.save({ host: 'ssh-server' });
    await service.connect(ssh.id);
    expect(service.state().statuses[ssh.id]?.state).toBe('connected');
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

test('pairs connected SSH environments into the local backend and revokes removed ones', async () => {
    let backendPort: number | undefined = 5500;
    const pairDaemon = vi.fn(async (env: RemoteEnvironment) => ({ machineId: `m_${env.host}` }));
    const onMachineRemoved = vi.fn(async () => undefined);
    const scripts: Record<string, Script> = {
        build: { outcome: 'connected', port: 51000, relayPort: 45100, reverseLocalPort: 5500 },
    };
    const { service, connections } = await setup(scripts, runner, undefined, {
        reverseTarget: () => backendPort,
        pairDaemon,
        onMachineRemoved,
    });
    const env = await service.save({ name: 'Build GPU', host: 'build' });

    await service.connect(env.id);
    await vi.waitFor(() => expect(pairDaemon).toHaveBeenCalledTimes(1));
    expect(pairDaemon).toHaveBeenCalledWith(
        expect.objectContaining({ id: env.id, name: 'Build GPU' }),
        expect.objectContaining({ relayPort: 45100, reverseLocalPort: 5500 }),
        expect.any(Function)
    );

    // Local backend restarting on a new port re-wires the SSH tunnel and re-pairs it.
    backendPort = 5600;
    scripts.build = { outcome: 'connected', port: 51000, relayPort: 45100, reverseLocalPort: 5600 };
    service.syncLocalBackend(5600);
    await vi.waitFor(() => expect(connections).toHaveLength(2));
    await vi.waitFor(() => expect(pairDaemon).toHaveBeenCalledTimes(2));

    await service.remove(env.id);
    expect(onMachineRemoved).toHaveBeenCalledWith('m_build');
});

test('calls pairDaemon without a relayPort when no local backend is running, then re-pairs once syncLocalBackend supplies one', async () => {
    let backendPort: number | undefined;
    const pairDaemon = vi.fn(async () => ({ machineId: 'm_cloud_only' }));
    const scripts: Record<string, Script> = {
        build: { outcome: 'connected', port: 51000 },
    };
    const { service, connections } = await setup(scripts, runner, undefined, {
        reverseTarget: () => backendPort,
        pairDaemon,
    });
    const env = await service.save({ name: 'Cloud Only SSH', host: 'build' });

    await service.connect(env.id);
    await vi.waitFor(() => expect(pairDaemon).toHaveBeenCalledTimes(1));
    expect(pairDaemon).toHaveBeenCalledWith(
        expect.objectContaining({ id: env.id, name: 'Cloud Only SSH' }),
        expect.not.objectContaining({ relayPort: expect.any(Number) }),
        expect.any(Function)
    );

    backendPort = 5600;
    scripts.build = { outcome: 'connected', port: 51000, relayPort: 45100, reverseLocalPort: 5600 };
    service.syncLocalBackend(5600);
    await vi.waitFor(() => expect(connections).toHaveLength(2));
    await vi.waitFor(() => expect(pairDaemon).toHaveBeenCalledTimes(2));
    expect(pairDaemon).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: env.id, name: 'Cloud Only SSH' }),
        expect.objectContaining({ relayPort: 45100, reverseLocalPort: 5600 }),
        expect.any(Function)
    );
});

test('sets automatic updates through the specified authenticated SSH tunnel only', async () => {
    const { service } = await setup({
        build: { outcome: 'connected', port: 51000, token: 'token-build' },
        lab: { outcome: 'connected', port: 51001, token: 'token-lab' },
    });
    const build = await service.save({ host: 'build' });
    const lab = await service.save({ host: 'lab' });
    await service.connect(build.id);
    await service.connect(lab.id);

    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ enabled: false }));
    try {
        await expect(service.serverAutoUpdate(lab.id, 'false')).rejects.toThrow(RemoteInputError);
        await expect(service.serverAutoUpdate(lab.id, false)).resolves.toEqual({ enabled: false });
        expect(request).toHaveBeenCalledExactlyOnceWith(
            `http://127.0.0.1:51001${ROUTES.serverAutoUpdate}`,
            expect.objectContaining({
                method: 'POST',
                headers: expect.objectContaining({ authorization: 'Bearer token-lab' }),
                body: JSON.stringify({ enabled: false }),
            })
        );
        await service.disconnect(lab.id);
        await expect(service.serverAutoUpdate(lab.id, true)).rejects.toThrow(RemoteInputError);
        expect(request).toHaveBeenCalledTimes(1);
    } finally {
        request.mockRestore();
    }
});

test('supports local dev package builds without a publicKey for install and update', async () => {
    const scripts: Record<string, Script> = {
        build: { outcome: 'no-daemon' },
    };
    const commands: string[] = [];
    const buildLocalPackage = vi.fn(async () => Buffer.from('dev-tarball'));
    const { service, known } = await setup(
        scripts,
        {
            ...runner,
            run: async (_program, args) => {
                if (args.includes('-G'))
                    return { code: 0, signal: null, stdout: 'hostname build\nport 22\n', stderr: '' };
                const cmd = args.at(-1)!;
                commands.push(cmd);
                return {
                    code: 0,
                    signal: null,
                    stdout: cmd.includes('readlink') ? 'x64 41' : 'x64',
                    stderr: '',
                };
            },
        },
        0
    );
    service.setPackageSource({
        repo: 'example/repo',
        shellVersion: '1.0.0',
        bundleVersion: 42,
        protocol: 1,
        publicKey: '',
        fetch: async () => new Response('unexpected'),
        buildLocalPackage,
    });
    const env = await service.save({ host: 'build' });
    await known.add('build', shownKey, env.id);
    await service.connect(env.id);

    scripts.build = { outcome: 'connected', port: 51000 };
    await service.install(env.id);
    expect(buildLocalPackage).toHaveBeenCalledWith('x64', expect.any(AbortSignal));
    expect(service.state().statuses[env.id]?.state).toBe('connected');

    await expect(service.checkUpdate(env.id)).resolves.toEqual({ version: 41, available: true });
    await service.update(env.id);
    expect(buildLocalPackage).toHaveBeenCalledTimes(2);
    expect(commands.some(cmd => cmd.includes('--update-only'))).toBe(true);
});

test('uninstalls the server over SSH, clears local pairing, and leaves the host saved as no-daemon', async () => {
    const scripts: Record<string, Script> = {
        build: { outcome: 'connected', port: 51000, relayPort: 45100, reverseLocalPort: 5500 },
    };
    const commands: string[] = [];
    const onMachineRemoved = vi.fn(async () => undefined);
    const { service, known } = await setup(
        scripts,
        {
            ...runner,
            run: async (_program, args) => {
                if (args.includes('-G'))
                    return { code: 0, signal: null, stdout: 'hostname build\nport 22\n', stderr: '' };
                commands.push(args.at(-1)!);
                return { code: 0, signal: null, stdout: '', stderr: '' };
            },
        },
        undefined,
        {
            reverseTarget: () => 5500,
            pairDaemon: async () => ({ machineId: 'm_build' }),
            onMachineRemoved,
        }
    );
    const env = await service.save({ host: 'build' });
    await known.add('build', shownKey, env.id);
    await service.connect(env.id);
    await vi.waitFor(() => expect(service.state().statuses[env.id]?.state).toBe('connected'));

    scripts.build = { outcome: 'no-daemon' };
    await service.uninstall(env.id, true);

    expect(commands.some(cmd => cmd.includes('uninstall --yes --purge'))).toBe(true);
    expect(onMachineRemoved).toHaveBeenCalledWith('m_build');
    expect(service.state().environments).toHaveLength(1);
    expect(service.state().statuses[env.id]).toMatchObject({ state: 'failed', failure: 'no-daemon' });
});

test('connectAuto connects active SSH hosts on startup, skips explicitly disconnected ones, and re-enables on Connect', async () => {
    const scripts: Record<string, Script> = {
        alpha: { outcome: 'connected', port: 51000 },
        beta: { outcome: 'connected', port: 51001 },
    };
    const { service, store } = await setup(scripts);
    const alpha = await service.save({ host: 'alpha' });
    const beta = await service.save({ host: 'beta' });
    await service.disconnect(beta.id);
    expect(store.get(beta.id)?.autoConnect).toBe(false);

    // Editing a disconnected host from the dialog omits autoConnect and must preserve autoConnect: false.
    await service.save({ id: beta.id, host: 'beta', name: 'Beta renamed' });
    expect(store.get(beta.id)?.autoConnect).toBe(false);

    await service.connectAuto();
    expect(service.state().statuses[alpha.id]?.state).toBe('connected');
    expect(service.state().statuses[beta.id]).toBeUndefined();

    await service.connect(beta.id);
    expect(store.get(beta.id)?.autoConnect).toBeUndefined();
    expect(service.state().statuses[beta.id]?.state).toBe('connected');
});

test('pauses saved SSH tunnels and resumes only hosts with auto-connect enabled', async () => {
    const { service } = await setup({
        alpha: { outcome: 'connected', port: 51000 },
        beta: { outcome: 'connected', port: 51001 },
    });
    const alpha = await service.save({ host: 'alpha' });
    const beta = await service.save({ host: 'beta' });
    await service.disconnect(beta.id);
    await service.connectAuto();
    expect(service.address(alpha.id)).toBeDefined();

    service.setPaused(true);
    await service.connectAuto();
    await expect(service.connect(alpha.id)).rejects.toThrow('paused');
    expect(service.address(alpha.id)).toBeUndefined();
    expect(service.state().environments.map(({ id, autoConnect }) => [id, autoConnect])).toEqual([
        [alpha.id, undefined],
        [beta.id, false],
    ]);

    service.setPaused(false);
    await vi.waitFor(() => expect(service.state().statuses[alpha.id]?.state).toBe('connected'));
    expect(service.address(beta.id)).toBeUndefined();
});

test('pausing closes an SSH control master even while its tunnel is being replaced', async () => {
    const run = vi.fn(runner.run);
    const { service, connections } = await setup({}, { ...runner, run }, undefined, {
        paths: sshPaths('/tmp/test-known-hosts', 'linux', '/tmp/test-clowdy-ssh'),
    });
    const host = await service.save({ host: 'build' });
    await service.connect(host.id);
    const stopping = Promise.withResolvers<void>();
    const connection = connections[0]!;
    const stop = connection.stop.bind(connection);
    const stopStarted = vi.spyOn(connection, 'stop').mockImplementationOnce(async () => {
        await stopping.promise;
        await stop();
    });
    const replacing = service.connect(host.id);
    await vi.waitFor(() => expect(stopStarted).toHaveBeenCalled());

    service.setPaused(true);
    stopping.resolve();
    await replacing;
    await vi.waitFor(() =>
        expect(run.mock.calls.some(([program, args]) => program === 'ssh' && args.includes('exit'))).toBe(true)
    );
    expect(service.address(host.id)).toBeUndefined();
});

test('resuming leaves an SSH device disconnected when a manual disconnect is queued', async () => {
    const { service } = await setup();
    const host = await service.save({ host: 'build' });
    service.setPaused(true);

    const disconnecting = service.disconnect(host.id);
    service.setPaused(false);
    await disconnecting;
    await service.connectAuto();

    expect(service.state().environments[0]?.autoConnect).toBe(false);
    expect(service.address(host.id)).toBeUndefined();
});

test('persists detected distro from connected health, preserves it on rename, and clears it when host changes', async () => {
    const scripts: Record<string, Script> = {
        build: { outcome: 'connected', port: 51000, distro: 'ubuntu' },
    };
    const { service, store } = await setup(scripts);
    const env = await service.save({ host: 'build', name: 'Build' });
    expect(env.distro).toBeUndefined();

    await service.connect(env.id);
    await vi.waitFor(() => expect(store.get(env.id)?.distro).toBe('ubuntu'));
    expect(service.state().environments.find(item => item.id === env.id)?.distro).toBe('ubuntu');

    // Disconnecting keeps the last known distro so offline SSH rows retain their distro icon.
    await service.disconnect(env.id);
    expect(store.get(env.id)?.distro).toBe('ubuntu');

    // Renaming preserves the detected distro.
    await service.save({ id: env.id, host: 'build', name: 'Ubuntu build' });
    expect(store.get(env.id)?.distro).toBe('ubuntu');

    // Changing the host clears the previous host's detected distro.
    await service.save({ id: env.id, host: 'other-host', name: 'Other build' });
    expect(store.get(env.id)?.distro).toBeUndefined();
    expect(service.state().statuses[env.id]).toBeUndefined();
});

test('setRemoteMachineIds emits updated state on change and skips redundant emits', async () => {
    const { service } = await setup({});
    const env = await service.save({ host: 'build', name: 'Build' });
    const listener = vi.fn();
    service.onChange(listener);

    await service.setRemoteMachineIds(env.id, { backend_cloud: 'machine_1' });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(service.state().environments[0]?.remoteMachineIds).toEqual({ backend_cloud: 'machine_1' });

    await service.setRemoteMachineIds(env.id, { backend_cloud: 'machine_1' });
    expect(listener).toHaveBeenCalledTimes(1);
});

test('remove aborts an in-progress server update instead of waiting for it to finish', async () => {
    const scripts: Record<string, Script> = {
        build: { outcome: 'connected', port: 51000 },
    };
    let installStarted = false;
    let aborted = false;
    const { service, known } = await setup(
        scripts,
        {
            ...runner,
            run: (_program, args, options) => {
                if (args.includes('-G'))
                    return Promise.resolve({ code: 0, signal: null, stdout: 'hostname build\nport 22\n', stderr: '' });
                const cmd = args.at(-1)!;
                if (cmd.includes('readlink')) {
                    return Promise.resolve({ code: 0, signal: null, stdout: 'x64 41', stderr: '' });
                }
                installStarted = true;
                return new Promise(resolve => {
                    options?.signal?.addEventListener('abort', () => {
                        aborted = true;
                        resolve({ code: null, signal: 'SIGTERM', stdout: '', stderr: '' });
                    });
                });
            },
        },
        0
    );
    service.setPackageSource({
        repo: 'example/repo',
        shellVersion: '1.0.0',
        bundleVersion: 42,
        protocol: 1,
        publicKey: '',
        fetch: async () => new Response('unexpected'),
        buildLocalPackage: async () => Buffer.from('dev-tarball'),
    });
    const env = await service.save({ host: 'build' });
    await known.add('build', shownKey, env.id);
    await service.connect(env.id);

    const updateOutcome = expect(service.update(env.id)).rejects.toThrow();
    await vi.waitFor(() => expect(installStarted).toBe(true));

    await service.remove(env.id);
    await updateOutcome;
    expect(aborted).toBe(true);
    expect(service.state().environments).toHaveLength(0);
    expect(service.state().updatingId).toBeUndefined();
});
