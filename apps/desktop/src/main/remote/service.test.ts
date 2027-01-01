import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';
import { afterEach, describe, expect, test, vi } from 'vitest';

import { sshDaemonId } from '../../shared/daemons';
import { sha256 } from '../bundleManifest';
import { signServerManifest } from '../serverManifest';
import { type BrowserCarrier, type ConnectionDeps, type DaemonAddress, type RemoteConnection } from './connection';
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
    distro?: string;
}

class FakeConnection {
    status: RemoteStatus = { state: 'idle' };
    address: DaemonAddress | undefined;
    browserCarrier: BrowserCarrier | undefined;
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

    test('editing a device that cannot reconnect leaves other devices and settings usable', async () => {
        const { service } = await setup({ unreachable: { outcome: 'hang' } });
        const original = await service.save({ host: 'build' });
        await service.connect(original.id);
        const editing = service.save({ id: original.id, host: 'unreachable' });
        try {
            await vi.waitFor(() => expect(service.state().statuses[original.id]?.state).toBe('connecting'));
            const healthy = await service.save({ host: 'healthy' });
            await service.connect(healthy.id);
            expect(service.state().statuses[healthy.id]?.state).toBe('connected');
            await service.disconnect(original.id);
            expect((await editing).host).toBe('unreachable');
            expect(service.state().statuses[original.id]).toBeUndefined();
        } finally {
            service.dispose();
        }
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
    test('a pending device does not delay another connection and disposal stops both', async () => {
        const scripts: Record<string, Script> = { first: { outcome: 'hang' }, second: { outcome: 'connected' } };
        const { service, connections } = await setup(scripts);
        const first = await addEnvironment(service, 'first');
        const second = await addEnvironment(service, 'second');
        const running = service.connect(first.id);
        const waiting = service.connect(second.id);

        await waiting;
        expect(service.state().statuses[second.id]?.state).toBe('connected');
        expect(service.state().statuses[first.id]?.state).toBe('connecting');
        service.dispose();
        await Promise.all([running, waiting]);

        expect(connections.map(connection => connection.disposed)).toEqual([true, true]);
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
        const { service, connections } = await setup({
            build: { outcome: 'no-daemon' },
            other: { outcome: 'connected' },
        });
        const build = await addEnvironment(service, 'build');
        const other = await addEnvironment(service, 'other');
        await service.connect(build.id);
        await service.connect(other.id);
        const stopped = Promise.withResolvers<void>();
        const stop = vi.spyOn(connections[1]!, 'stop').mockReturnValue(stopped.promise);
        const stopping = service.disconnect(other.id);
        await vi.waitFor(() => expect(stop).toHaveBeenCalled());
        const operationId = '12345678-1234-1234-1234-123456789abc';
        const installation = expect(service.install(build.id, operationId)).rejects.toThrow('cancelled');

        expect(service.state().installations?.[operationId]).toBe('pending');
        expect(service.state().installingId).toBe(build.id);
        const secondId = '12345678-1234-1234-1234-123456789abd';
        await expect(service.install(other.id, secondId)).rejects.toThrow('already in progress');
        expect(service.state().installations).toMatchObject({ [operationId]: 'pending', [secondId]: 'failed' });

        await expect(service.connect(build.id)).rejects.toThrow('Disconnect to cancel');
        const disconnecting = service.disconnect(build.id);
        stopped.resolve();
        await Promise.all([stopping, installation, disconnecting]);
        expect(connections).toHaveLength(2);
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

    test('legacy update dispatches the selected host candidate without pushing a package', async () => {
        const { service } = await setup({ build: { outcome: 'connected', port: 51000 } });
        const env = await service.save({ host: 'build' });
        await service.connect(env.id);
        const request = vi
            .spyOn(globalThis, 'fetch')
            .mockResolvedValueOnce(
                Response.json({ supported: true, installedVersion: 41, availableVersion: 42, operation: null })
            )
            .mockResolvedValueOnce(Response.json({ id: 'op', version: 42, status: 'running', startedAt: 1 }));
        try {
            await service.update(env.id);
            expect(request).toHaveBeenLastCalledWith(
                `http://127.0.0.1:51000${ROUTES.serverUpdate}`,
                expect.objectContaining({ method: 'POST', body: JSON.stringify({ version: 42 }) })
            );
            expect(request).toHaveBeenCalledTimes(2);
        } finally {
            request.mockRestore();
        }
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

test('enrolls connected SSH environments through the direct tunnel and re-enrolls changed addresses', async () => {
    const pairDaemon = vi.fn(async () => undefined);
    const scripts: Record<string, Script> = {
        build: { outcome: 'connected', port: 51000 },
    };
    const { service } = await setup(scripts, runner, undefined, { pairDaemon });
    const env = await service.save({ name: 'Build GPU', host: 'build' });

    await service.connect(env.id);
    await vi.waitFor(() => expect(pairDaemon).toHaveBeenCalledTimes(1));
    expect(pairDaemon).toHaveBeenCalledWith(
        expect.objectContaining({ id: env.id, name: 'Build GPU' }),
        expect.objectContaining({ url: 'http://127.0.0.1:51000' }),
        expect.any(Function)
    );

    scripts.build = { outcome: 'connected', port: 51001 };
    await service.connect(env.id);
    await vi.waitFor(() => expect(pairDaemon).toHaveBeenCalledTimes(2));
    expect(pairDaemon).toHaveBeenLastCalledWith(
        expect.objectContaining({ id: env.id }),
        expect.objectContaining({ url: 'http://127.0.0.1:51001' }),
        expect.any(Function)
    );
    await service.remove(env.id);
    expect(service.state().environments).toHaveLength(0);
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

test('reports source checkouts without a trusted release key as unavailable', async () => {
    const { service, known } = await setup({ build: { outcome: 'no-daemon' } });
    const fetch = vi.fn(async () => new Response('unexpected'));
    service.setPackageSource({
        repo: 'example/repo',
        shellVersion: '1.0.0',
        bundleVersion: 42,
        protocol: 1,
        publicKey: '',
        fetch,
    });
    const env = await service.save({ host: 'build' });
    await known.add('build', shownKey, env.id);
    await service.connect(env.id);
    await expect(service.install(env.id)).rejects.toThrow();
    await expect(service.update(env.id)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
});

test('uninstalls the server over SSH and leaves the host saved as no-daemon', async () => {
    const scripts: Record<string, Script> = {
        build: { outcome: 'connected', port: 51000 },
    };
    const commands: string[] = [];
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
            pairDaemon: async () => ({ machineId: 'm_build' }),
        }
    );
    const env = await service.save({ host: 'build' });
    await known.add('build', shownKey, env.id);
    await service.connect(env.id);
    await vi.waitFor(() => expect(service.state().statuses[env.id]?.state).toBe('connected'));

    scripts.build = { outcome: 'no-daemon' };
    await service.uninstall(env.id, true);

    expect(commands.some(cmd => cmd.includes('uninstall --yes --purge'))).toBe(true);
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

test('auto-connect reaches a healthy device while another device never answers', async () => {
    const { service } = await setup({
        slow: { outcome: 'hang' },
        healthy: { outcome: 'connected', port: 51001 },
    });
    const slow = await service.save({ host: 'slow' });
    const healthy = await service.save({ host: 'healthy' });
    const connecting = service.connectAuto();
    try {
        await vi.waitFor(() => expect(service.state().statuses[healthy.id]?.state).toBe('connected'));
        expect(service.state().statuses[slow.id]?.state).toBe('connecting');
        await service.disconnect(slow.id);
        await connecting;
        expect(service.address(healthy.id)?.url).toBe('http://127.0.0.1:51001');
    } finally {
        service.dispose();
    }
});

test('a stalled backend enrollment does not prevent another SSH device from being enrolled', async () => {
    const stalled = Promise.withResolvers<void>();
    const { service } = await setup({}, runner, undefined, {
        pairDaemon: async environment => {
            if (environment.host === 'slow') await stalled.promise;
            await service.setRemoteMachineIds(environment.id, { backend: `machine-${environment.host}` });
        },
    });
    const slow = await service.save({ host: 'slow' });
    const healthy = await service.save({ host: 'healthy' });
    try {
        await service.connectAuto();
        await vi.waitFor(() =>
            expect(
                service.state().environments.find(environment => environment.id === healthy.id)?.remoteMachineIds
            ).toEqual({ backend: 'machine-healthy' })
        );
        expect(
            service.state().environments.find(environment => environment.id === slow.id)?.remoteMachineIds
        ).toBeUndefined();
    } finally {
        stalled.resolve();
        service.dispose();
    }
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

test('reads persisted updater outcomes after reconnect and uses only the selected authenticated tunnel', async () => {
    const { service } = await setup({
        build: { outcome: 'connected', port: 51000, token: 'token-build' },
        lab: { outcome: 'connected', port: 51001, token: 'token-lab' },
    });
    const build = await service.save({ host: 'build' });
    const lab = await service.save({ host: 'lab' });
    await service.connect(build.id);
    await service.connect(lab.id);
    const running = { id: 'op', version: 42, status: 'running', startedAt: 1 };
    const completed = { ...running, status: 'successful', finishedAt: 2 };
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json(running));
    try {
        await expect(service.applyServerUpdate(lab.id, 0)).rejects.toThrow(RemoteInputError);
        await expect(service.applyServerUpdate(lab.id, '42')).rejects.toThrow(RemoteInputError);
        await expect(service.applyServerUpdate(lab.id, 42)).resolves.toEqual(running);
        expect(request).toHaveBeenCalledExactlyOnceWith(
            `http://127.0.0.1:51001${ROUTES.serverUpdate}`,
            expect.objectContaining({
                method: 'POST',
                body: JSON.stringify({ version: 42 }),
                headers: expect.objectContaining({ authorization: 'Bearer token-lab' }),
            })
        );
        await service.disconnect(lab.id);
        await expect(service.checkServerUpdate(lab.id)).rejects.toThrow(RemoteInputError);
        await expect(service.applyServerUpdate(lab.id, 42)).rejects.toThrow(RemoteInputError);
        expect(request).toHaveBeenCalledTimes(1);
        await service.connect(lab.id);
        request.mockResolvedValue(
            Response.json({ supported: true, installedVersion: 42, availableVersion: null, operation: completed })
        );
        await expect(service.checkServerUpdate(lab.id)).resolves.toMatchObject({
            installedVersion: 42,
            operation: completed,
        });
        expect(request).toHaveBeenLastCalledWith(
            `http://127.0.0.1:51001${ROUTES.serverUpdate}`,
            expect.objectContaining({
                method: 'GET',
                headers: expect.objectContaining({ authorization: 'Bearer token-lab' }),
            })
        );
    } finally {
        request.mockRestore();
    }
});

test('finds the browser carrier only through the saved machine binding of a connected device', async () => {
    const { service, connections } = await setup({}, runner, undefined, { browserEgress: true });
    const [a, b] = [await addEnvironment(service, 'a'), await addEnvironment(service, 'b')];
    await service.setRemoteMachineIds(a.id, { backend: 'machine-a' });
    await service.setRemoteMachineIds(b.id, { backend: 'machine-b' });
    const device = { backendId: 'backend', machineId: 'machine-a' };

    expect(service.browserRoute(device)).toEqual({ state: 'unavailable' });
    await Promise.all([service.connect(a.id), service.connect(b.id)]);
    // Both took the ordinary tunnel.
    expect(service.browserRoute(device)).toEqual({ state: 'unsupported' });

    const [first] = ['a', 'b'].map(host => {
        const carrier = {} as BrowserCarrier;
        connections.find(connection => connection.environment.host === host)!.browserCarrier = carrier;
        return carrier;
    });
    const found = service.browserRoute(device);
    expect(found.state === 'available' && found.carrier === first && found.environmentId === a.id).toBe(true);
    expect(service.browserRoute({ ...device, backendId: 'other' })).toEqual({ state: 'unsupported' });
    expect(service.browserRoute({ ...device, machineId: 'relay-only' })).toEqual({ state: 'unsupported' });

    await service.setRemoteMachineIds(a.id, { backend: 'machine-new' });
    expect(service.browserRoute(device)).toEqual({ state: 'unsupported' });
    expect(service.browserRoute({ ...device, machineId: 'machine-new' })).toMatchObject({ carrier: first });

    service.setPaused(true);
    expect(service.browserRoute({ ...device, machineId: 'machine-new' })).toEqual({ state: 'unavailable' });
    service.dispose();
    expect(service.browserRoute(device)).toEqual({ state: 'unsupported' });
});

test('has no browser route where the browser carrier is off', async () => {
    const { service } = await setup();
    const { id } = await addEnvironment(service, 'a');
    await service.setRemoteMachineIds(id, { backend: 'machine-a' });
    expect(service.browserRoute({ backendId: 'backend', machineId: 'machine-a' })).toEqual({ state: 'unsupported' });
    expect(service.browserRouteByEnvironment(id)).toEqual({ state: 'unsupported' });
});

describe('ensureDaemon and direct SSH browser routes', () => {
    test('ensureDaemon connects an idle environment, reuses a live tunnel, and deduplicates in-flight calls', async () => {
        const { service, connections } = await setup({
            build: { outcome: 'connected', port: 51234, token: 'tok-direct' },
        });
        const env = await addEnvironment(service, 'build');

        const [first, second] = await Promise.all([service.ensureDaemon(env.id), service.ensureDaemon(env.id)]);

        expect(connections).toHaveLength(1);
        expect(first).toEqual({
            daemonId: sshDaemonId(env.id),
            environmentId: env.id,
            url: 'http://127.0.0.1:51234',
            token: 'tok-direct',
            status: 'connected',
        });
        expect(second).toEqual(first);

        const reused = await service.ensureDaemon(env.id);
        expect(reused).toEqual(first);
        expect(connections).toHaveLength(1);
    });

    test('ensureDaemon validates ids and rejects when paused', async () => {
        const { service } = await setup();
        const env = await addEnvironment(service, 'build');

        await expect(service.ensureDaemon('bad-id')).rejects.toThrow(RemoteInputError);
        await expect(service.ensureDaemon('env_aaaaaaaaaaaaaaaa')).rejects.toThrow(RemoteInputError);

        service.setPaused(true);
        await expect(service.ensureDaemon(env.id)).rejects.toThrow('Remote device connections are paused');
    });

    test('ensureDaemon maps unreachable, failed, and needs-trust outcomes without leaking raw errors', async () => {
        const { service } = await setup({
            offline: { outcome: 'failed' },
            nodaemon: { outcome: 'no-daemon' },
            untrusted: { outcome: 'needs-trust' },
        });
        const offline = await addEnvironment(service, 'offline');
        const noDaemon = await addEnvironment(service, 'nodaemon');
        const untrusted = await addEnvironment(service, 'untrusted');

        await expect(service.ensureDaemon(offline.id)).resolves.toEqual({
            daemonId: sshDaemonId(offline.id),
            environmentId: offline.id,
            url: '',
            token: '',
            status: 'offline',
            error: 'Nobody home',
        });
        await expect(service.ensureDaemon(noDaemon.id)).resolves.toEqual({
            daemonId: sshDaemonId(noDaemon.id),
            environmentId: noDaemon.id,
            url: '',
            token: '',
            status: 'failed',
            error: 'No server',
        });
        await expect(service.ensureDaemon(untrusted.id)).resolves.toEqual({
            daemonId: sshDaemonId(untrusted.id),
            environmentId: untrusted.id,
            url: '',
            token: '',
            status: 'failed',
            error: 'Verify this host key before connecting',
        });
    });

    test('browserRouteByEnvironment and browserDeviceKey work directly by environment id without Cloud enrollment', async () => {
        const { service, store, connections } = await setup({}, runner, undefined, { browserEgress: true });
        const env = await addEnvironment(service, 'build');
        const retired = await store.save({ transport: 'direct', host: '127.0.0.1', port: 4321 });

        expect(service.browserRouteByEnvironment('env_aaaaaaaaaaaaaaaa')).toEqual({ state: 'unsupported' });
        expect(service.browserRouteByEnvironment(retired.id)).toEqual({ state: 'unsupported' });
        expect(service.browserDeviceKey(retired.id)).toBeUndefined();
        expect(service.browserRouteByEnvironment(env.id)).toEqual({ state: 'unavailable' });

        const initialKey = service.browserDeviceKey(env.id);
        expect(initialKey).toBeTruthy();

        await service.connect(env.id);
        // Connected without a browser carrier: host only takes the ordinary tunnel.
        expect(service.browserRouteByEnvironment(env.id)).toEqual({ state: 'unsupported' });

        const carrier = {} as BrowserCarrier;
        connections[0]!.browserCarrier = carrier;
        expect(service.browserRouteByEnvironment(env.id)).toEqual({
            state: 'available',
            environmentId: env.id,
            carrier,
        });

        // Renaming preserves the device key; changing host rotates it.
        await service.save({ id: env.id, name: 'Build renamed', host: 'build' });
        expect(service.browserDeviceKey(env.id)).toBe(initialKey);
        await service.save({ id: env.id, name: 'Build moved', host: 'other-host' });
        expect(service.browserDeviceKey(env.id)).not.toBe(initialKey);

        service.setPaused(true);
        expect(service.browserRouteByEnvironment(env.id)).toEqual({ state: 'unavailable' });
        service.dispose();
        expect(service.browserRouteByEnvironment(env.id)).toEqual({ state: 'unsupported' });
        expect(service.browserDeviceKey(env.id)).toBeUndefined();
    });
});
