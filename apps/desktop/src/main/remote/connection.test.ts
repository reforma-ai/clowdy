import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';
import { afterEach, describe, expect, test } from 'vitest';

import { type ConnectionDeps, type DaemonAddress, RemoteConnection } from './connection';
import { DISCOVERY_COMMAND, parseHostKey, type SshExit, type SshProcess, type SshRunner, sshPaths } from './ssh';
import { KnownHosts } from './trust';

import type { RemoteEnvironment, RemoteStatus } from '../../shared/remote';
import type { ProbeAnswer } from './probe';

const TOKEN = 'tok_0123456789abcdef0123456789abcdef';
const NEW_TOKEN = 'tok_fedcba9876543210fedcba9876543210';

function keyOf(seed: number) {
    const blob = Buffer.concat([
        Buffer.from([0, 0, 0, 11]),
        Buffer.from('ssh-ed25519'),
        Buffer.from([0, 0, 0, 32]),
        Buffer.alloc(32, seed),
    ]);

    return parseHostKey('ssh-ed25519', blob.toString('base64'))!;
}

const HOST_KEY = keyOf(1);

interface Daemon {
    pid: number;
    port: number;
    token: string;
    protocol: number;
    startedAt: number;
}

class FakeProcess implements SshProcess {
    killed = false;
    readonly pid = 1000 + Math.floor(Math.random() * 1e6);
    readonly exited: Promise<SshExit>;
    ended = false;
    #end!: (exit: SshExit) => void;

    constructor(
        readonly args: string[],
        readonly localPort: number,
        readonly remotePort: number
    ) {
        this.exited = new Promise(resolve => {
            this.#end = resolve;
        });
    }

    /** The connection ended on its own (the network, the host) or by a kill. */
    end(stderr = '', code: number | null = 255, signal: NodeJS.Signals | null = null): void {
        this.ended = true;
        this.#end({ code, signal, stdout: '', stderr });
    }

    kill(): void {
        this.killed = true;
        this.end('', null, 'SIGTERM');
    }

    get alive(): boolean {
        return !this.killed && !this.ended;
    }
}

/** A host that is scripted from the test: its `daemon.json`, its keys, its ssh problems, and the tunnels made to it. */
class FakeHost {
    daemon: Daemon | undefined = {
        pid: 4242,
        port: 4310,
        token: TOKEN,
        protocol: PROTOCOL_VERSION,
        startedAt: 1_700_000_000_000,
    };
    /** What the daemon answers on `/v1/health`, apart from the pid and the protocol. */
    version = '1.2.3';
    healthDistro: string | undefined;
    healthProtocol: number | undefined;
    healthPid: number | undefined;
    keys = `10.0.0.5 ${HOST_KEY.keyType} ${HOST_KEY.key}\n`;
    config = 'hostname 10.0.0.5\nport 22\nuser clowdy\n';
    discoveryFailure: SshExit | undefined;
    discoveryDelay = 0;
    /** How many of the next tunnels find their local port taken. */
    bindFailures = 0;
    /** How ssh ends every carrier that also forwards a browser. */
    browserFailure: string | undefined;
    takenPorts = new Set<number>();
    /** Ports a connection holds for its window while the tunnel is down, and every port it ever held. */
    held = new Set<number>();
    holds: number[] = [];
    holdDelay = 0;
    /** What was held each time the host's `daemon.json` was asked for. */
    heldAtDiscovery: number[][] = [];
    networkCut = false;
    daemonListening = true;
    runs: { program: string; args: string[]; input?: string | Uint8Array; kind: 'config' | 'keyscan' | 'discovery' }[] =
        [];
    tunnels: FakeProcess[] = [];
    discoveries = 0;
    discoveryTimes: number[] = [];
    signals: (AbortSignal | undefined)[] = [];

    runner: SshRunner = {
        run: async (program, args, options) => {
            const kind = program === 'ssh-keyscan' ? 'keyscan' : args.includes('-G') ? 'config' : 'discovery';

            this.runs.push({ program, args: [...args], input: options.input, kind });
            this.signals.push(options.signal);

            if (kind === 'keyscan') return { code: 0, signal: null, stdout: this.keys, stderr: '' };

            if (kind === 'config') return { code: 0, signal: null, stdout: this.config, stderr: '' };

            this.discoveries++;
            this.discoveryTimes.push(Date.now());
            this.heldAtDiscovery.push([...this.held]);

            if (this.discoveryDelay > 0) {
                await new Promise(resolve => {
                    const timer = setTimeout(resolve, this.discoveryDelay);

                    options.signal?.addEventListener('abort', () => {
                        clearTimeout(timer);
                        resolve(undefined);
                    });
                });

                if (options.signal?.aborted) return { code: null, signal: 'SIGKILL', stdout: '', stderr: '' };
            }

            if (this.discoveryFailure) return this.discoveryFailure;

            if (!this.daemon)
                return {
                    code: 1,
                    signal: null,
                    stdout: '',
                    stderr: 'cat: /home/clowdy/.local/share/clowdy/daemon/daemon.json: No such file or directory',
                };

            return { code: 0, signal: null, stdout: JSON.stringify(this.daemon), stderr: '' };
        },
        start: args => {
            const forward = args[args.indexOf('-L') + 1];
            const [, local, , remote] = forward.split(':');
            const process = new FakeProcess([...args], Number(local), Number(remote));

            this.tunnels.push(process);

            // A port that is held is in use: ssh cannot bind it.
            if (this.held.has(process.localPort)) {
                process.end(
                    `bind [127.0.0.1]:${local}: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: ${local}`
                );
            }

            if (this.browserFailure !== undefined && args.includes('-D')) process.end(this.browserFailure);

            if (this.bindFailures > 0) {
                this.bindFailures--;
                this.takenPorts.add(process.localPort);
                process.end(
                    `bind [127.0.0.1]:${local}: Address already in use\nchannel_setup_fwd_listener_tcpip: cannot listen to port: ${local}`
                );
            }

            return process;
        },
    };

    /** The loopback of this computer: what answers on a local port depends on the tunnel behind it. */
    get = async (
        port: number,
        route: string,
        options: { headers?: Record<string, string>; socketPath?: string; signal?: AbortSignal }
    ): Promise<ProbeAnswer> => {
        if (options.signal?.aborted) return { kind: 'timeout' };

        // A private socket belongs to the one ssh process that was told to make it.
        const tunnel = [...this.tunnels]
            .reverse()
            .find(
                candidate =>
                    candidate.alive &&
                    (options.socketPath === undefined
                        ? candidate.localPort === port
                        : candidate.args.some(arg => arg.startsWith(`${options.socketPath}:`)))
            );

        if (!tunnel) return { kind: 'refused' };

        if (this.networkCut) return { kind: 'timeout' };

        if (!this.daemon || !this.daemonListening || this.daemon.port !== tunnel.remotePort) return { kind: 'closed' };

        if (route === ROUTES.health) {
            return {
                kind: 'answer',
                status: 200,
                body: JSON.stringify({
                    ok: true,
                    protocol: this.healthProtocol ?? this.daemon.protocol,
                    version: this.version,
                    pid: this.healthPid ?? this.daemon.pid,
                    startedAt: this.daemon.startedAt,
                    activeRuns: 0,
                    ...(this.healthDistro && { distro: this.healthDistro }),
                }),
            };
        }

        const authorized = options.headers?.authorization === `Bearer ${this.daemon.token}`;

        return {
            kind: 'answer',
            status: authorized ? 200 : 401,
            body: authorized ? '{}' : '{"error":{"code":"unauthorized"}}',
        };
    };

    /** `holdLoopbackPort` of the fake loopback: a taken or held port cannot be held. */
    hold = async (port: number): Promise<{ release: () => Promise<void> } | undefined> => {
        if (this.holdDelay > 0) await new Promise(resolve => setTimeout(resolve, this.holdDelay));

        if (this.takenPorts.has(port) || this.held.has(port)) return undefined;

        this.held.add(port);
        this.holds.push(port);

        return { release: async () => void this.held.delete(port) };
    };

    get liveTunnels(): FakeProcess[] {
        return this.tunnels.filter(tunnel => tunnel.alive);
    }

    /** Every argument of every ssh run and tunnel start. */
    get argv(): string[] {
        return [...this.runs.flatMap(run => run.args), ...this.tunnels.flatMap(tunnel => tunnel.args)];
    }
}

const ENVIRONMENT: RemoteEnvironment = {
    id: 'env_aaaaaaaaaaaaaaaa',
    name: 'Build server',
    host: 'build.example.com',
    user: 'clowdy',
};

const folders: string[] = [];
const connections: RemoteConnection[] = [];

afterEach(() => {
    for (const connection of connections.splice(0)) connection.dispose();

    for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

async function harness(
    options: {
        trusted?: boolean;
        environment?: RemoteEnvironment;
        host?: FakeHost;
        browserEgress?: boolean;
        timings?: Partial<ConnectionDeps['timings']>;
    } = {}
) {
    const dir = mkdtempSync(path.join(tmpdir(), 'clowdy-connection-'));

    folders.push(dir);

    const host = options.host ?? new FakeHost();
    const known = new KnownHosts(path.join(dir, 'known_hosts'));
    const logs: string[] = [];
    const statuses: RemoteStatus[] = [];
    const addresses: DaemonAddress[] = [];
    let nextPort = 51000;
    const deps: ConnectionDeps = {
        runner: host.runner,
        paths: sshPaths(path.join(dir, 'known_hosts'), 'linux', options.browserEgress ? dir : undefined),
        known,
        get: host.get,
        browserEgress: options.browserEgress,
        hold: host.hold,
        freePort: async preferred => {
            if (preferred !== undefined && !host.takenPorts.has(preferred) && !host.held.has(preferred))
                return preferred;

            while (host.takenPorts.has(nextPort)) nextPort++;

            return nextPort++;
        },
        now: () => Date.now(),
        log: message => logs.push(message),
        timings: {
            sshMs: 2000,
            readyMs: 1500,
            healthIntervalMs: 15,
            healthTimeoutMs: 100,
            healthMisses: 3,
            backoffMinMs: 20,
            backoffMaxMs: 80,
            stableMs: 60_000,
            ...options.timings,
        },
    };

    if (options.trusted !== false) await known.add('10.0.0.5', HOST_KEY, 'env_aaaaaaaaaaaaaaaa');

    const connection = new RemoteConnection(options.environment ?? ENVIRONMENT, deps, {
        status: status => statuses.push(status),
        address: address => addresses.push(address),
    });

    connections.push(connection);

    return { connection, host, known, logs, statuses, addresses };
}

async function until(condition: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;

    while (!condition()) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);

        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

describe('first contact with a host', () => {
    test('asks to trust the key, and connects nothing until the person has', async () => {
        const { connection, host } = await harness({ trusted: false });

        const status = await connection.start();

        expect(status).toEqual({ state: 'needs-trust', keyType: 'ssh-ed25519', fingerprint: HOST_KEY.fingerprint });
        expect(host.tunnels).toEqual([]);
        expect(host.discoveries).toBe(0);
        expect(connection.address).toBeUndefined();
        expect(host.runs.map(run => run.kind)).toEqual(['config', 'keyscan']);
    });

    test('scans the host and port the config resolves the alias to, and files the key under that name', async () => {
        const host = new FakeHost();

        host.config = 'hostname 10.0.0.5\nport 2200\n';

        const { connection } = await harness({ trusted: false, host });

        await connection.start();

        expect(host.runs.find(run => run.kind === 'keyscan')?.args).toEqual([
            '-p',
            '2200',
            '-t',
            'ed25519,ecdsa,rsa',
            '-T',
            '10',
            '--',
            '10.0.0.5',
        ]);
    });

    test('a host reached through a proxy cannot be looked at here, and says so', async () => {
        const host = new FakeHost();

        host.config = 'hostname 10.0.0.5\nport 22\nproxyjump bastion\n';

        const { connection } = await harness({ trusted: false, host });
        const status = await connection.start();

        expect(status).toMatchObject({ state: 'failed', failure: 'unknown' });
        expect(host.runs.some(run => run.kind === 'keyscan')).toBe(false);
    });

    test.each(['hostkeyalias bad;alias', 'hostkeyalias a b', 'hostkeyalias -oProxyCommand=x'])(
        'refuses a config whose host key alias cannot be written to the trusted hosts (%s), before any scan',
        async line => {
            const host = new FakeHost();

            host.config = `hostname 10.0.0.5\nport 2200\n${line}\n`;

            const { connection } = await harness({ host, trusted: false });
            const status = await connection.start();

            expect(status).toMatchObject({ state: 'failed', failure: 'unknown' });
            expect(host.runs.some(run => run.kind === 'keyscan')).toBe(false);
        }
    );

    test('refuses a config that adds port forwards, before anything connects', async () => {
        const host = new FakeHost();

        host.config = 'hostname 10.0.0.5\nport 22\nlocalforward [127.0.0.1]:5432 [db]:5432\n';

        const { connection } = await harness({ host });
        const status = await connection.start();

        expect(status).toMatchObject({ state: 'failed', failure: 'unknown' });
        expect((status as { message: string }).message).toContain('port forwards');
        expect(host.discoveries).toBe(0);
        expect(host.tunnels).toEqual([]);
    });
});

describe('connecting', () => {
    test('reads daemon.json over ssh, forwards loopback to the daemon port, and checks the daemon through the tunnel', async () => {
        const { connection, host, statuses } = await harness();

        const status = await connection.start();

        expect(status).toEqual({ state: 'connected', serverVersion: '1.2.3', protocol: PROTOCOL_VERSION });
        expect(statuses.map(entry => entry.state)).toEqual(['connecting', 'connected']);

        const [tunnel] = host.tunnels;

        expect(tunnel.args[tunnel.args.indexOf('-L') + 1]).toBe(`127.0.0.1:${tunnel.localPort}:127.0.0.1:4310`);
        expect(connection.address).toEqual({ url: `http://127.0.0.1:${tunnel.localPort}`, token: TOKEN });
        // Only the daemon of this daemon.json takes the token: it was proven with one authenticated call.
        expect(host.runs.filter(run => run.kind === 'discovery')).toHaveLength(1);
    });

    test('gives the discovery the data folder on its standard input, and the default (an empty line) otherwise', async () => {
        const first = await harness();

        await first.connection.start();

        expect(first.host.runs.find(run => run.kind === 'discovery')?.input).toBe('\n');

        const second = await harness({ environment: { ...ENVIRONMENT, dataDir: '/srv/clowdy data' } });

        await second.connection.start();

        expect(second.host.runs.find(run => run.kind === 'discovery')?.input).toBe('/srv/clowdy data\n');
        expect(second.host.argv).not.toContain('/srv/clowdy data');
    });

    test('puts the token in no argument, no log line, no status and no error', async () => {
        const { connection, host, logs, statuses } = await harness();

        await connection.start();
        host.tunnels[0].end('Connection closed by 10.0.0.5 port 22');
        await until(() => host.tunnels.length === 2, 'the second tunnel');
        await until(() => connection.status.state === 'connected', 'connected again');

        const everything = JSON.stringify([host.argv, host.runs.map(run => run.input), logs, statuses]);

        expect(everything).not.toContain(TOKEN);
        expect(everything).not.toContain('tok_');
        expect(host.runs.every(run => run.args.every(arg => !arg.includes(TOKEN)))).toBe(true);
    });

    test('runs the discovery command and nothing else on the host', async () => {
        const { connection, host } = await harness();

        await connection.start();

        for (const run of host.runs.filter(entry => entry.kind === 'discovery')) {
            expect(run.args.at(-1)).toBe(DISCOVERY_COMMAND);
            expect(run.args.at(-3)).toBe('--');
        }
    });

    test('refuses a host whose daemon speaks another protocol, before and after the tunnel', async () => {
        const early = new FakeHost();

        early.daemon = { ...early.daemon!, protocol: PROTOCOL_VERSION + 1 };

        const first = await harness({ host: early });

        expect(await first.connection.start()).toMatchObject({ state: 'failed', failure: 'protocol-mismatch' });
        expect(early.tunnels).toEqual([]);

        const late = new FakeHost();

        late.healthProtocol = PROTOCOL_VERSION + 1;

        const second = await harness({ host: late });

        expect(await second.connection.start()).toMatchObject({ state: 'failed', failure: 'protocol-mismatch' });
        expect(late.liveTunnels).toEqual([]);
    });

    test('says no-daemon when daemon.json is missing, unreadable, or names a process that is not the one answering', async () => {
        const missing = new FakeHost();

        missing.daemon = undefined;

        expect(await (await harness({ host: missing })).connection.start()).toMatchObject({
            state: 'failed',
            failure: 'no-daemon',
        });

        const garbage = new FakeHost();
        const original = garbage.runner.run;

        garbage.runner = {
            ...garbage.runner,
            run: async (program, args, options) =>
                args.at(-1) === DISCOVERY_COMMAND
                    ? { code: 0, signal: null, stdout: 'not json', stderr: '' }
                    : original(program, args, options),
        };

        expect(await (await harness({ host: garbage })).connection.start()).toMatchObject({
            state: 'failed',
            failure: 'no-daemon',
        });

        const stale = new FakeHost();

        stale.healthPid = 99;

        const staleRun = await harness({ host: stale });

        expect(await staleRun.connection.start()).toMatchObject({ state: 'failed', failure: 'no-daemon' });
        expect(stale.liveTunnels).toEqual([]);
    });

    test.each([
        ['a line break', 'abc\ndef'],
        ['a space', 'abc def'],
        ['a control character', 'abc\u0000def'],
        ['a character a header cannot hold', 'abc\u20ac'],
        ['more than 512 characters', 'a'.repeat(513)],
    ])('refuses a daemon.json whose token has %s, before any tunnel is started', async (_label, token) => {
        const host = new FakeHost();

        host.daemon = { ...host.daemon!, token };

        const run = await harness({ host });

        expect(await run.connection.start()).toMatchObject({ state: 'failed', failure: 'no-daemon' });
        expect(host.tunnels).toEqual([]);
    });

    test('a tunnel does not outlive an error raised while waiting for the daemon', async () => {
        const host = new FakeHost();

        host.get = async () => {
            throw new TypeError('Invalid character in header content');
        };

        const run = await harness({ host });

        expect(await run.connection.start()).toMatchObject({ state: 'failed', failure: 'unknown' });
        expect(host.tunnels).toHaveLength(1);
        expect(host.liveTunnels).toEqual([]);
    });

    test('says what is wrong with a daemon.json that is not a daemon record, or is far larger than one, as no-daemon', async () => {
        const host = new FakeHost();
        const original = host.runner.run;
        let answer: Partial<SshExit> = {};

        host.runner = {
            ...host.runner,
            run: async (program, args, options) =>
                args.at(-1) === DISCOVERY_COMMAND
                    ? { code: 0, signal: null, stdout: 'not json', stderr: '', ...answer }
                    : original(program, args, options),
        };

        const garbage = await (await harness({ host })).connection.start();

        expect(garbage).toMatchObject({ state: 'failed', failure: 'no-daemon' });
        expect((garbage as { message: string }).message).toContain('is not a Clowdy daemon record');

        // The runner stopped the program at its output limit: what it kept is the start of a larger file.
        answer = { code: null, signal: 'SIGKILL', stdout: JSON.stringify(host.daemon), truncated: true };

        const large = await (await harness({ host })).connection.start();

        expect(large).toMatchObject({ state: 'failed', failure: 'no-daemon' });
        expect((large as { message: string }).message).toContain('much larger than a daemon');
        expect(host.tunnels).toEqual([]);
    });

    test('says no-daemon when ssh works and nothing listens behind the tunnel, and closes the tunnel', async () => {
        const host = new FakeHost();

        host.daemonListening = false;

        const { connection } = await harness({ host });

        expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'no-daemon' });
        expect(host.liveTunnels).toEqual([]);
    });

    test('refuses a daemon that does not take its own token', async () => {
        const host = new FakeHost();
        const real = host.get;

        host.get = async (port, route, options) =>
            route === ROUTES.power ? { kind: 'answer', status: 401, body: '' } : real(port, route, options);

        const { connection } = await harness({ host });

        expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'unknown' });
        expect(host.liveTunnels).toEqual([]);
    });

    test.each([
        ['auth', 'clowdy@10.0.0.5: Permission denied (publickey).', 'auth'],
        [
            'host-key-changed',
            '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\nHost key verification failed.',
            'host-key-changed',
        ],
        ['unreachable', 'ssh: connect to host 10.0.0.5 port 22: Connection refused', 'unreachable'],
        [
            'unreachable by name',
            'ssh: Could not resolve hostname build.example.com: Name or service not known',
            'unreachable',
        ],
    ])('classifies a discovery that ssh refused: %s', async (_name, stderr, failure) => {
        const host = new FakeHost();

        host.discoveryFailure = { code: 255, signal: null, stdout: '', stderr };

        const { connection, logs } = await harness({ host });
        const status = await connection.start();

        expect(status).toMatchObject({ state: 'failed', failure });
        expect(host.tunnels).toEqual([]);
        // The message tells what to do and is not ssh's text, the command line, or a secret.
        expect(JSON.stringify([status, logs])).not.toMatch(/BatchMode|UserKnownHostsFile/);
    });

    test('an ssh that is not installed is ssh-missing', async () => {
        const host = new FakeHost();
        const real = host.runner;

        host.runner = {
            ...real,
            run: async () => ({
                code: null,
                signal: null,
                stdout: '',
                stderr: '',
                error: Object.assign(new Error('spawn ssh ENOENT'), { code: 'ENOENT' }),
            }),
        };

        const { connection } = await harness({ host });

        expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'ssh-missing' });
    });

    test('a host key that went missing from the known hosts in between is a question, not a failure', async () => {
        const host = new FakeHost();

        host.discoveryFailure = {
            code: 255,
            signal: null,
            stdout: '',
            stderr: 'No ED25519 host key is known for 10.0.0.5 and you have requested strict checking.\nHost key verification failed.',
        };

        const { connection, known } = await harness({ host });
        const run = host.runner.run;

        host.runner.run = async (program, args, options) => {
            if (!args.includes('-G') && program === 'ssh') await known.removeEnvironment('env_aaaaaaaaaaaaaaaa');

            return run(program, args, options);
        };

        expect(await connection.start()).toMatchObject({ state: 'needs-trust', fingerprint: HOST_KEY.fingerprint });
    });

    test.each(['discovery', 'tunnel'])(
        'a trusted host that shows a key of another type at the %s is a changed key, never offered as a first contact',
        async stage => {
            const host = new FakeHost();
            const unknown = {
                code: 255,
                signal: null,
                stdout: '',
                stderr: 'No ECDSA host key is known for 10.0.0.5 and you have requested strict checking.\nHost key verification failed.',
            };

            if (stage === 'discovery') host.discoveryFailure = unknown;
            else {
                host.runner.start = args => {
                    const process = new FakeProcess([...args], 51000, 4310);

                    host.tunnels.push(process);
                    process.end(unknown.stderr);

                    return process;
                };
            }

            const { connection, known } = await harness({ host });

            expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'host-key-changed' });
            // Another key is not trusted by looking at it: the one trusted stays the only one.
            expect(await known.keysFor('10.0.0.5')).toEqual([HOST_KEY]);
            expect(host.runs.filter(run => run.kind === 'keyscan')).toEqual([]);
        }
    );

    test('tries another local port when the one picked was taken before ssh bound it', async () => {
        const host = new FakeHost();

        host.bindFailures = 1;

        const { connection } = await harness({ host });
        const status = await connection.start();

        expect(status.state).toBe('connected');
        expect(host.tunnels).toHaveLength(2);
        expect(host.tunnels[1].localPort).not.toBe(host.tunnels[0].localPort);
        expect(host.tunnels[0].args).toContain('-L');
        expect(host.tunnels[1].args).toContain('-L');
        expect(host.tunnels.flatMap(tunnel => tunnel.args)).not.toContain('-R');
        expect(host.liveTunnels).toHaveLength(1);
    });
});

describe('keeping the connection', () => {
    test('a dropped tunnel comes back on the same local port, with no new address for the window', async () => {
        const { connection, host, addresses, statuses } = await harness();

        await connection.start();

        const port = host.tunnels[0].localPort;

        host.tunnels[0].end('Connection to 10.0.0.5 closed by remote host.');
        await until(() => connection.status.state === 'reconnecting', 'reconnecting');

        expect(connection.status).toMatchObject({
            state: 'reconnecting',
            reason: expect.stringContaining('Work on the host keeps running'),
        });
        // The address stays: a window reloaded now retries the same port.
        expect(connection.address?.url).toBe(`http://127.0.0.1:${port}`);

        await until(() => connection.status.state === 'connected', 'connected again');

        expect(host.tunnels).toHaveLength(2);
        expect(host.tunnels[1].localPort).toBe(port);
        expect(connection.address).toEqual({ url: `http://127.0.0.1:${port}`, token: TOKEN });
        expect(addresses).toEqual([]);
        expect(statuses.at(-1)).toEqual({ state: 'connected', serverVersion: '1.2.3', protocol: PROTOCOL_VERSION });
        expect(connection.daemonRestarted).toBe(false);
    });

    test('while the tunnel is down its port is held for the window, and given to ssh only for the next tunnel', async () => {
        const { connection, host, addresses } = await harness();

        await connection.start();

        const port = host.tunnels[0].localPort;
        const first = host.heldAtDiscovery.length;

        // Nothing is held while the tunnel is up, nor before the window knew an address.
        expect(host.holds).toEqual([]);

        host.discoveryFailure = {
            code: 255,
            signal: null,
            stdout: '',
            stderr: 'ssh: connect to host 10.0.0.5 port 22: Connection refused',
        };
        host.tunnels[0].end('Connection to 10.0.0.5 closed by remote host.');
        await until(() => host.held.has(port), 'the port held');
        await until(() => host.discoveries >= 3, 'three attempts');

        // The host stays unreachable: the port stays held through every attempt, and nobody else can bind it.
        expect(host.held.has(port)).toBe(true);
        expect(host.heldAtDiscovery.slice(first).every(held => held.includes(port))).toBe(true);
        expect(connection.address?.url).toBe(`http://127.0.0.1:${port}`);

        host.discoveryFailure = undefined;
        await until(() => connection.status.state === 'connected', 'connected again');

        expect(host.tunnels.at(-1)?.localPort).toBe(port);
        expect(host.tunnels.at(-1)?.alive).toBe(true);
        expect([...host.held]).toEqual([]);
        expect(addresses).toEqual([]);
    });

    test('a port that cannot be held is given up for a new address that the window is told', async () => {
        const { connection, host, addresses } = await harness();

        await connection.start();

        const port = host.tunnels[0].localPort;

        host.takenPorts.add(port);
        host.tunnels[0].end('Connection to 10.0.0.5 closed by remote host.');
        await until(() => connection.status.state === 'reconnecting', 'reconnecting');
        await until(() => connection.status.state === 'connected', 'connected again');

        expect(host.holds).toEqual([]);
        expect(host.tunnels.at(-1)?.localPort).not.toBe(port);
        expect(addresses).toHaveLength(1);
        expect(addresses[0].url).toBe(`http://127.0.0.1:${host.tunnels.at(-1)?.localPort}`);
    });

    test('the port stays held while the person has to act, and is given back when the connection ends', async () => {
        const { connection, host } = await harness();

        await connection.start();

        const port = host.tunnels[0].localPort;

        host.discoveryFailure = {
            code: 255,
            signal: null,
            stdout: '',
            stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.',
        };
        host.tunnels[0].end('Connection to 10.0.0.5 closed by remote host.');
        await until(() => connection.status.state === 'failed', 'failed');

        expect(host.held.has(port)).toBe(true);

        await connection.stop();

        expect([...host.held]).toEqual([]);
    });

    test.each(['dispose', 'a hold that finishes late'])('%s leaves no port held', async how => {
        const { connection, host } = await harness();

        await connection.start();

        const port = host.tunnels[0].localPort;

        if (how === 'dispose') {
            host.tunnels[0].end('Connection to 10.0.0.5 closed by remote host.');
            await until(() => host.held.has(port), 'the port held');
            connection.dispose();
        } else {
            host.holdDelay = 60;
            host.tunnels[0].end('Connection to 10.0.0.5 closed by remote host.');
            await until(() => connection.status.state === 'reconnecting', 'reconnecting');
            connection.dispose();
            await new Promise(resolve => setTimeout(resolve, 150));
        }

        await until(() => host.held.size === 0, 'nothing held');
    });

    test('a daemon that restarted with another port and token is found again and the window is told', async () => {
        const { connection, host, addresses } = await harness();

        await connection.start();

        const port = host.tunnels[0].localPort;

        // kill -9 on the host, and the service starts it again.
        host.daemon = {
            pid: 5151,
            port: 4411,
            token: NEW_TOKEN,
            protocol: PROTOCOL_VERSION,
            startedAt: 1_700_000_999_000,
        };

        await until(() => connection.status.state === 'reconnecting', 'reconnecting');
        await until(() => connection.status.state === 'connected', 'connected again');

        expect(host.tunnels.at(-1)?.args[host.tunnels.at(-1)!.args.indexOf('-L') + 1]).toBe(
            `127.0.0.1:${port}:127.0.0.1:4411`
        );
        expect(connection.address).toEqual({ url: `http://127.0.0.1:${port}`, token: NEW_TOKEN });
        expect(addresses).toEqual([{ url: `http://127.0.0.1:${port}`, token: NEW_TOKEN }]);
        expect(connection.status).toMatchObject({ state: 'connected' });
        expect(connection.status).not.toHaveProperty('notice');
        expect(connection.daemonRestarted).toBe(true);
        expect(host.liveTunnels).toHaveLength(1);
    });

    test('a restart on the same port is seen at once, from the process that answers', async () => {
        const { connection, host } = await harness();

        await connection.start();
        host.daemon = { ...host.daemon!, pid: 7777, token: NEW_TOKEN, startedAt: 1_700_000_999_000 };

        await until(() => connection.status.state === 'reconnecting', 'reconnecting');

        expect(connection.status).toMatchObject({ reason: expect.stringContaining('restarted') });

        await until(() => connection.status.state === 'connected', 'connected again');

        expect(connection.status).toMatchObject({ state: 'connected' });
        expect(connection.status).not.toHaveProperty('notice');
        expect(connection.daemonRestarted).toBe(true);
    });

    test('a daemon that stops answering for three checks is lost, and the reason says it may be restarting', async () => {
        const { connection, host } = await harness();

        await connection.start();
        host.daemonListening = false;

        await until(() => connection.status.state === 'reconnecting', 'reconnecting');

        expect(connection.status).toMatchObject({ reason: expect.stringContaining('stopped answering') });

        host.daemonListening = true;

        await until(() => connection.status.state === 'connected', 'connected again');

        expect(host.liveTunnels).toHaveLength(1);
    });

    test('one missed check is not a loss', async () => {
        const { connection, host } = await harness();

        await connection.start();
        host.networkCut = true;
        await new Promise(resolve => setTimeout(resolve, 10));
        host.networkCut = false;
        await new Promise(resolve => setTimeout(resolve, 100));

        expect(connection.status.state).toBe('connected');
        expect(host.tunnels).toHaveLength(1);
    });

    test('retries with a growing wait while the host is down, never in a hot loop, and comes back when it does', async () => {
        const { connection, host } = await harness();

        await connection.start();
        host.discoveryFailure = {
            code: 255,
            signal: null,
            stdout: '',
            stderr: 'ssh: connect to host 10.0.0.5 port 22: Connection refused',
        };
        host.tunnels[0].end('Connection reset by 10.0.0.5');
        await until(() => host.discoveries >= 6, 'six attempts', 5000);

        const gaps = host.discoveryTimes.slice(1).map((time, index) => time - host.discoveryTimes[index]);

        // 20 ms first (the minimum here), then 40, then 80, and no shorter than that again.
        expect(gaps[1]).toBeGreaterThanOrEqual(35);
        expect(gaps[2]).toBeGreaterThanOrEqual(70);
        expect(gaps[3]).toBeGreaterThanOrEqual(70);
        expect(gaps[4]).toBeGreaterThanOrEqual(70);
        expect(connection.status).toMatchObject({
            state: 'reconnecting',
            reason: expect.stringContaining('refused the connection'),
        });

        host.discoveryFailure = undefined;
        await until(() => connection.status.state === 'connected', 'connected again');

        expect(host.liveTunnels).toHaveLength(1);
    });

    test.each([
        ['a key ssh now refuses', 'clowdy@10.0.0.5: Permission denied (publickey).', 'auth'],
        [
            'a host key that changed',
            'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!\nHost key verification failed.',
            'host-key-changed',
        ],
    ])('stops trying on %s: only the person can fix it', async (_name, stderr, failure) => {
        const { connection, host } = await harness();

        await connection.start();
        host.discoveryFailure = { code: 255, signal: null, stdout: '', stderr };
        host.tunnels[0].end('Connection reset');
        await until(() => connection.status.state === 'failed', 'failed');

        const attempts = host.discoveries;

        await new Promise(resolve => setTimeout(resolve, 250));

        expect(connection.status).toMatchObject({ state: 'failed', failure });
        // No more attempts after it, and no tunnel left.
        expect(host.discoveries).toBe(attempts);
        expect(host.liveTunnels).toEqual([]);
    });

    test('a changed host key is never accepted: the old key stays the only one trusted', async () => {
        const { connection, host, known } = await harness();

        await connection.start();
        host.discoveryFailure = {
            code: 255,
            signal: null,
            stdout: '',
            stderr: 'WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!',
        };
        host.tunnels[0].end('x');
        await until(() => connection.status.state === 'failed', 'failed');

        expect(await known.keysFor('10.0.0.5')).toEqual([HOST_KEY]);
    });

    test('a restart that needs another protocol stops the retries with protocol-mismatch', async () => {
        const { connection, host } = await harness();

        await connection.start();
        host.daemon = { ...host.daemon!, pid: 5151, protocol: PROTOCOL_VERSION + 1 };
        host.tunnels[0].end('x');
        await until(() => connection.status.state === 'failed', 'failed');

        expect(connection.status).toMatchObject({ failure: 'protocol-mismatch' });
    });

    test('a backoff that restarts too soon after coming back does not start over', async () => {
        const { connection, host } = await harness();

        await connection.start();
        host.discoveryFailure = { code: 255, signal: null, stdout: '', stderr: 'Connection refused' };
        host.tunnels[0].end('x');
        await until(() => host.discoveries >= 4, 'four attempts');
        host.discoveryFailure = undefined;
        await until(() => connection.status.state === 'connected', 'connected');

        const before = host.discoveries;

        host.tunnels.at(-1)?.end('x');
        await until(() => host.discoveries > before, 'the next attempt');

        // The connection was up for no time at all: the wait stays where it was (the maximum here), not the minimum.
        const gap = host.discoveryTimes.at(-1)! - host.discoveryTimes.at(-2)!;

        expect(gap).toBeGreaterThanOrEqual(60);
    });
});

describe('carrying a browser', () => {
    const forwardsBrowser = (process: FakeProcess) => process.args.includes('-D');

    test('a carrier ends with its own connection, and the reconnect makes another', async () => {
        const { connection, host } = await harness({ browserEgress: true });
        await connection.start();
        const first = connection.browserCarrier!;
        expect(host.liveTunnels.map(forwardsBrowser)).toEqual([true]);

        host.tunnels[0]!.end();
        await until(() => first.signal.aborted, 'the first carrier to end');
        expect(connection.browserCarrier).toBeUndefined();
        await until(() => connection.status.state === 'connected', 'the reconnect');

        const second = connection.browserCarrier!;
        const { signal } = new AbortController();
        const ask = { signal, timeoutMs: 100, maxBytes: 1024 };
        await expect(first.openProxy(signal)).rejects.toThrow();
        // The same local port answers again, but the old carrier's socket is gone; the new one still carries the token.
        expect(await first.get(ROUTES.power, ask)).toEqual({ kind: 'timeout' });
        expect(await second.get(ROUTES.power, ask)).toMatchObject({ status: 200 });

        await connection.stop();
        expect(second.signal.aborted).toBe(true);
        expect(connection.browserCarrier).toBeUndefined();
    });

    test('a daemon that restarted ends the carrier while its ssh connection is still up', async () => {
        const { connection, host } = await harness({ browserEgress: true });
        await connection.start();
        const { signal } = connection.browserCarrier!;
        host.daemon = { ...host.daemon!, pid: 5000 };
        await until(() => signal.aborted, 'the carrier to end');
    });

    test('the port stays held while the ordinary connection is discovered', async () => {
        const { connection, host, addresses } = await harness({ browserEgress: true });
        await connection.start();
        const port = host.tunnels[0]!.localPort;
        const before = host.discoveries;

        host.browserFailure = 'Permission denied (publickey).';
        host.tunnels[0]!.end();
        await until(() => connection.address !== undefined && host.tunnels.length === 3, 'the fallback');
        await until(() => connection.status.state === 'connected', 'connected again');

        expect(host.heldAtDiscovery.slice(before)).toEqual([[port], [port]]);
        expect(host.liveTunnels.map(tunnel => tunnel.localPort)).toEqual([port]);
        expect(addresses).toEqual([]);
    });

    test('a daemon that refuses its token is not tried again without the browser', async () => {
        const host = new FakeHost();
        const { get } = host;
        host.get = (port, route, options) =>
            route === ROUTES.power
                ? Promise.resolve({ kind: 'answer', status: 401, body: '{}' })
                : get(port, route, options);
        const { connection } = await harness({ host, browserEgress: true });

        expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'unknown' });
        expect(host.tunnels.map(forwardsBrowser)).toEqual([true]);
    });

    test.each([
        ['refuses the SOCKS forward', "Bad dynamic forwarding specification '/tmp/socks'"],
        [
            'cannot make a private socket',
            'unix_listener: cannot bind to path /tmp/s: Address already in use\nCould not request local forwarding.',
        ],
        ['takes no second login', 'Permission denied (publickey).'],
    ])('a host that %s keeps its ordinary connection', async (_what, browserFailure) => {
        const host = new FakeHost();
        host.browserFailure = browserFailure;
        const { connection } = await harness({ host, browserEgress: true });

        expect(await connection.start()).toMatchObject({ state: 'connected' });
        expect(host.tunnels.map(forwardsBrowser)).toEqual([true, false]);
        expect(host.liveTunnels).toHaveLength(1);
        expect(connection.address).toBeDefined();
        expect(connection.browserCarrier).toBeUndefined();
    });

    test.each([
        ['host-key-changed', 'Host key verification failed.'],
        ['unreachable', 'Connection reset by 10.0.0.5 port 22'],
    ])('%s is not tried again without the browser', async (failure, browserFailure) => {
        const host = new FakeHost();
        host.browserFailure = browserFailure;
        const { connection } = await harness({ host, browserEgress: true });

        expect(await connection.start()).toMatchObject({ state: 'failed', failure });
        expect(host.tunnels.map(forwardsBrowser)).toEqual([true]);
    });

    test('a refused login is reported after one attempt', async () => {
        const host = new FakeHost();
        host.discoveryFailure = { code: 255, signal: null, stdout: '', stderr: 'Permission denied (publickey).' };
        const { connection } = await harness({ host, browserEgress: true });

        expect(await connection.start()).toMatchObject({ state: 'failed', failure: 'auth' });
        expect(host.discoveries).toBe(1);
    });
});

describe('ending the connection', () => {
    test('stop kills the ssh child, waits for it, and leaves nothing running', async () => {
        const { connection, host, statuses } = await harness();

        await connection.start();
        await connection.stop();

        expect(host.tunnels.every(tunnel => tunnel.killed)).toBe(true);
        expect(host.liveTunnels).toEqual([]);
        expect(connection.address).toBeUndefined();
        expect(statuses.at(-1)).toEqual({ state: 'idle' });
    });

    test('stop while reconnecting ends the retries and the tunnel being made', async () => {
        const { connection, host } = await harness();

        await connection.start();
        host.tunnels[0].end('x');
        await until(() => connection.status.state === 'reconnecting', 'reconnecting');
        await connection.stop();

        const attempts = host.discoveries;

        await new Promise(resolve => setTimeout(resolve, 200));

        expect(host.discoveries).toBe(attempts);
        expect(host.liveTunnels).toEqual([]);
    });

    test('stop during the discovery aborts the ssh run, and no tunnel is started after it', async () => {
        const host = new FakeHost();

        host.discoveryDelay = 5000;

        const { connection } = await harness({ host });
        const starting = connection.start();

        await until(() => host.discoveries === 1, 'the discovery');
        await connection.stop();
        await starting;

        expect(host.signals.at(-1)?.aborted).toBe(true);
        expect(host.tunnels).toEqual([]);
    });

    test('dispose, as the app quits, kills the tunnel without waiting, and a later stop is harmless', async () => {
        const { connection, host } = await harness();

        await connection.start();
        connection.dispose();

        expect(host.tunnels.every(tunnel => tunnel.killed)).toBe(true);

        await connection.stop();
        connection.dispose();
    });

    test('a connection that was stopped does not report a late tunnel exit as a loss', async () => {
        const { connection, host, statuses } = await harness();

        await connection.start();
        await connection.stop();

        expect(statuses.map(status => status.state)).toEqual(['connecting', 'connected', 'idle']);
        expect(host.tunnels[0].alive).toBe(false);
    });

    test('start twice is one connection', async () => {
        const { connection, host } = await harness();

        await Promise.all([connection.start(), connection.start()]);

        expect(host.tunnels).toHaveLength(1);
    });

    test('propagates Linux distro reported by /v1/health onto the connected status', async () => {
        const host = new FakeHost();
        host.healthDistro = 'debian';
        const { connection } = await harness({ host });

        const status = await connection.start();

        expect(status).toEqual({
            state: 'connected',
            serverVersion: '1.2.3',
            protocol: PROTOCOL_VERSION,
            distro: 'debian',
        });
    });

    test('reconnectNow() wakes a reconnecting connection from backoff at once', async () => {
        const { connection, host } = await harness({
            timings: { backoffMinMs: 60_000, backoffMaxMs: 60_000 },
        });

        await connection.start();
        host.discoveryFailure = { code: 255, signal: null, stdout: '', stderr: 'Connection refused' };
        host.tunnels[0].end('Connection reset');
        await until(() => connection.status.state === 'reconnecting', 'reconnecting');

        host.discoveryFailure = undefined;
        connection.reconnectNow();
        await until(() => connection.status.state === 'connected', 'reconnected immediately', 1000);
        expect(host.liveTunnels).toHaveLength(1);
    });
});
