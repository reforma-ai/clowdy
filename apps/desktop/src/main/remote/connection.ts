import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type DaemonInfo, type Health, PROTOCOL_HEADER, PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';

import { type RemoteEnvironment, type RemoteFailure, type RemoteStatus } from '../../shared/remote';
import { parseDaemonInfo, parseHealth } from '../daemonProbe';
import { type openSshBrowserProxy } from './browserSshProxy';
import { type LoopbackGetOptions, type PortHolder, type ProbeAnswer } from './probe';
import {
    classifySsh,
    closeControlMaster,
    discoveryArguments,
    discoveryInput,
    hostKeyChanged,
    RemoteError,
    type SshExit,
    type SshPaths,
    type SshProcess,
    type SshRunner,
    type SshTarget,
} from './ssh';
import { type KnownHosts } from './trust';
import {
    ensureSshHostTrusted,
    type HostTarget,
    LoopbackPortHold,
    ManagedSshTunnel,
    NeedsTrust,
    resolveHost,
} from './tunnel';

export { type HostTarget, NeedsTrust, resolveHost };

/** Where the app reaches the daemon: the tunnel's local end and the daemon token. */
export interface DaemonAddress {
    url: string;
    token: string;
}

export interface ConnectionTimings {
    /** How long `ssh -G`, the discovery and a scan may take. */
    sshMs: number;
    /** From the tunnel's start until the daemon answers through it. */
    readyMs: number;
    healthIntervalMs: number;
    healthTimeoutMs: number;
    /** Consecutive failed health checks that make a connection lost. */
    healthMisses: number;
    backoffMinMs: number;
    backoffMaxMs: number;
    /** A connection that stayed up this long starts the backoff over when it is lost. */
    stableMs: number;
}

export const DEFAULT_TIMINGS: ConnectionTimings = {
    sshMs: 25_000,
    readyMs: 25_000,
    healthIntervalMs: 5000,
    healthTimeoutMs: 2000,
    healthMisses: 3,
    backoffMinMs: 1000,
    backoffMaxMs: 30_000,
    stableMs: 30_000,
};

export interface ConnectionDeps {
    runner: SshRunner;
    paths: SshPaths;
    known: KnownHosts;
    /** One GET through the tunnel. A browser-capable connection verifies the daemon over its private socket. */
    get: (port: number, route: string, options: LoopbackGetOptions) => Promise<ProbeAnswer>;
    /** Prefer a carrier that can also forward a browser. A host where only that part fails gets the ordinary tunnel. */
    browserEgress?: boolean;
    /** A free loopback port, `preferred` when it is free. */
    freePort: (preferred?: number) => Promise<number>;
    /**
     * Holds a loopback port while no tunnel does, for the window's retries (`holdLoopbackPort`); `undefined` when it cannot be
     * taken. Without it nothing is held.
     */
    hold?: (port: number) => Promise<PortHolder | undefined>;
    now: () => number;
    /** Progress for the log. It never gets the token, a command line or the host's output. */
    log: (message: string) => void;
    timings?: Partial<ConnectionTimings>;
}

export interface ConnectionListener {
    status: (status: RemoteStatus) => void;
    /** Connected, and the address the window uses is another one now: the daemon on the host was restarted. */
    address: (address: DaemonAddress) => void;
}

/** What a bearer token may be to travel in a header: printable ASCII without a space, of a sane length. */
const TOKEN = /^[\x21-\x7e]{1,512}$/;

/** A host's `daemon.json`, or `undefined` when it is not one this app can use: what it holds goes into a header and a port. */
function readDaemonInfo(text: string): DaemonInfo | undefined {
    const info = parseDaemonInfo(text);

    return info && TOKEN.test(info.token) ? info : undefined;
}

function daemonHeaders(info: DaemonInfo): Record<string, string> {
    return { authorization: `Bearer ${info.token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
}

/** Failures that retrying cannot fix: the person has to act. */
const NEEDS_THE_PERSON: ReadonlySet<RemoteFailure> = new Set([
    'host-key-changed',
    'auth',
    'ssh-missing',
    'protocol-mismatch',
]);

/** Only the browser part of a carrier failed, by how ssh ended: the ordinary tunnel may still work. */
class NoBrowserForward extends Error {}

/** ssh could not make one of the carrier's private sockets. A taken local port reads otherwise. */
const SOCKET_REFUSED = /^unix_listener: /m;

export type BrowserProxy = Awaited<ReturnType<typeof openSshBrowserProxy>>;

/** One adopted SSH connection that can carry a browser. It never moves to the connection that replaces it. */
export interface BrowserCarrier {
    /** Aborts when this SSH connection ends, its daemon is lost or restarts, or the environment is disconnected. */
    readonly signal: AbortSignal;
    /** An authenticated GET to the daemon through this connection's private socket. */
    get(route: string, options: { signal: AbortSignal; timeoutMs: number; maxBytes: number }): Promise<ProbeAnswer>;
    openProxy(signal: AbortSignal): Promise<BrowserProxy>;
}

interface Adopted {
    info: DaemonInfo;
    health: Health;
    localPort: number;
    tunnel: ManagedSshTunnel;
}

/**
 * The connection to one remote environment (`.briefback/clo-280-remote-linux/plan.md`, decisions 1 to 6): trust the host's
 * key, read its `daemon.json` over SSH, carry the daemon's port to a loopback port here, check what answers, and keep it
 * so. The token is held here and nowhere else; it goes to the window through `address()`.
 *
 * A lost connection (the `ssh` process ended, or the daemon stopped answering) is tried again with a backoff of 1 to 30 s,
 * reading `daemon.json` again each time: the daemon on the host may have restarted with another port and token. The local
 * port stays the same while it is free, so the window's own retries find the tunnel again.
 */
export class RemoteConnection {
    readonly #timings: ConnectionTimings;
    readonly #abort = new AbortController();
    readonly #processes = new Set<SshProcess>();
    readonly #sleepers = new Set<() => void>();
    readonly #portHold: LoopbackPortHold;
    #status: RemoteStatus = { state: 'idle' };
    #published?: DaemonAddress;
    #adopted?: Adopted;
    #adoptedAt = 0;
    /** Set when the daemon on the host was restarted since the window last saw it connected. */
    #daemonRestarted = false;
    #attempts = 0;
    #epoch = 0;
    #stopped = false;
    #started = false;
    #reconnecting = false;

    constructor(
        readonly environment: RemoteEnvironment,
        private readonly deps: ConnectionDeps,
        private readonly listener: ConnectionListener
    ) {
        this.#timings = { ...DEFAULT_TIMINGS, ...deps.timings };
        this.#portHold = new LoopbackPortHold(deps.hold);
    }

    get status(): RemoteStatus {
        return this.#status;
    }

    /** The window's address while there is one: also while the connection is being restored, so a reloaded window retries the same port. */
    get address(): DaemonAddress | undefined {
        return this.#stopped ? undefined : this.#published;
    }

    /** The adopted connection when it can carry a browser. A reconnect makes a new one that has to be verified again. */
    get browserCarrier(): BrowserCarrier | undefined {
        const adopted = this.#adopted;
        const socketPath = adopted?.tunnel.daemonSocketPath;
        if (this.#stopped || this.#status.state !== 'connected' || !adopted?.tunnel.alive || !socketPath)
            return undefined;
        const { info, tunnel } = adopted;
        const signal = AbortSignal.any([this.#abort.signal, tunnel.signal]);
        return {
            signal,
            get: (route, options) =>
                this.deps.get(tunnel.localPort, route, {
                    ...options,
                    socketPath,
                    headers: daemonHeaders(info),
                    signal: AbortSignal.any([signal, options.signal]),
                }),
            openProxy: async lifetime => {
                const proxy = tunnel.openBrowserProxy(AbortSignal.any([signal, lifetime]));
                if (!proxy) throw new Error('The SSH connection closed');
                return proxy;
            },
        };
    }

    /** The proxy belongs to the current adopted carrier. A reconnect must obtain a new one. */
    openBrowserProxy(signal: AbortSignal = this.#abort.signal): Promise<BrowserProxy> | undefined {
        return this.browserCarrier?.openProxy(signal);
    }

    /** Whether the daemon on the host was restarted during this connection, which interrupted the runs that were in progress. */
    get daemonRestarted(): boolean {
        return this.#daemonRestarted;
    }

    /** Cuts short any pending reconnect backoff after OS sleep or a network change. */
    reconnectNow(): void {
        if (this.#stopped || !this.#reconnecting) return;
        this.#attempts = 0;
        for (const wake of [...this.#sleepers]) wake();
    }

    /** Makes the first connection. Resolves with the status it settled on: connected, needs-trust or failed. Never rejects. */
    async start(): Promise<RemoteStatus> {
        if (this.#started) return this.#status;

        this.#started = true;
        this.#set({ state: 'connecting' });
        this.deps.log(`Connecting to the environment ${this.environment.name}`);

        try {
            const adopted = await this.#attempt(undefined);

            if (this.#stopped) return this.#status;

            this.#adopt(adopted);
        } catch (error) {
            if (!this.#stopped) this.#settle(error);
        }

        return this.#status;
    }

    /** Ends the connection: the tunnel is stopped and waited for. Safe to call again. */
    async stop(): Promise<void> {
        const processes = [...this.#processes];
        const adopted = this.#adopted;

        this.dispose();

        await Promise.race([
            Promise.all([...processes.map(process => process.exited), this.#portHold.released]),
            new Promise(resolve => setTimeout(resolve, 4000).unref()),
        ]);

        if (adopted) await adopted.tunnel.cancelForwards();

        if (this.#status.state !== 'idle') this.#set({ state: 'idle' });
    }

    /** Ends the connection now, without waiting: for the app's exit, where nothing can be awaited. Kills every `ssh` it started. */
    dispose(): void {
        this.#stopped = true;
        this.#epoch++;
        this.#published = undefined;
        this.#adopted = undefined;
        this.#abort.abort();

        for (const wake of [...this.#sleepers]) wake();

        for (const process of this.#processes) process.kill();

        this.#portHold.dispose();
    }

    #set(status: RemoteStatus): void {
        this.#status = status;
        this.listener.status(status);
    }

    /** The first attempt ended without a connection, or a retry hit something only the person can fix. */
    #settle(error: unknown): void {
        if (error instanceof NeedsTrust) {
            this.#set({ state: 'needs-trust', keyType: error.keyType, fingerprint: error.fingerprint });

            return;
        }

        const failure = error instanceof RemoteError ? error.failure : 'unknown';
        const message =
            error instanceof RemoteError ? error.message : 'The connection failed for a reason Clowdy does not know';

        this.deps.log(`The environment ${this.environment.name} failed: ${failure}`);
        this.#set({ state: 'failed', failure, message });
    }

    #sleep(ms: number): Promise<void> {
        return new Promise(resolve => {
            const wake = () => {
                clearTimeout(timer);
                this.#sleepers.delete(wake);
                resolve();
            };
            const timer = setTimeout(wake, ms);

            timer.unref();
            this.#sleepers.add(wake);
        });
    }

    /** One try: trust, discovery, tunnel, and the check that the right daemon answers through it. Throws `RemoteError` or `NeedsTrust`. */
    async #attempt(preferredPort: number | undefined): Promise<Adopted> {
        const { runner, paths, known } = this.deps;
        const { signal } = this.#abort;
        const target = this.environment;
        const host = await resolveHost(runner, paths, target, this.#timings.sshMs, signal);

        this.#running();

        const trust = await ensureSshHostTrusted({
            runner,
            known,
            host,
            label: target.host,
            proxiedError: () =>
                new RemoteError(
                    'unknown',
                    `${target.host} is reached through a proxy, and its host key cannot be checked from here yet. Connect to it once with ssh in a terminal, then add its key to the app's known hosts.`
                ),
            signal,
        });

        if (trust.kind === 'untrusted') throw new NeedsTrust(trust.best.keyType, trust.best.fingerprint);

        if (this.deps.browserEgress) {
            const adopted = await this.#connectWithBrowser(host, preferredPort);
            if (adopted) return adopted;
            // That attempt gave the window's port up, and another discovery comes before the next tunnel.
            await this.#portHold.hold(preferredPort);
            this.#running();
        }

        const info = await this.#discover(target, paths, host);
        return this.#forward(target, paths, host, info, preferredPort, false);
    }

    /**
     * `undefined` when only the browser part cannot work here, so the device keeps its ordinary connection. ssh cannot add a
     * SOCKS socket to a running master, so discovery and the carrier each log in; the fallback is a third login.
     */
    async #connectWithBrowser(host: HostTarget, preferredPort: number | undefined): Promise<Adopted | undefined> {
        const { paths, known } = this.deps;
        const { port, user } = host.config;
        if (!paths.controlDir || !user) return undefined;

        const target = { ...this.environment, user, port };
        // Discovery and forwarding open separate SSH processes. Both must verify the same saved keys, even if
        // aliases or the trust file change between the two handshakes. Preserve the resolved account as well.
        let directory: string | undefined;
        const release = async () => {
            if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
        };
        try {
            directory = await mkdtemp(join(paths.controlDir, 'p-'));
            const knownHosts = join(directory, 'known');
            await writeFile(knownHosts, await readFile(known.file), { mode: 0o600 });
            const pinned = { ...paths, knownHosts, pinnedHostKeyName: host.config.hostKeyAlias ?? host.name };
            const info = await this.#discover(target, pinned, host);
            const adopted = await this.#forward(target, pinned, host, info, preferredPort, true);
            void adopted.tunnel.process.exited.then(release);
            return adopted;
        } catch (error) {
            await release();
            if (!(error instanceof NoBrowserForward)) throw error;
            this.deps.log(`${this.environment.name} cannot carry a browser; connecting without it`);
            return undefined;
        }
    }

    async #discover(
        target: SshTarget & Pick<RemoteEnvironment, 'dataDir'>,
        paths: SshPaths,
        host: HostTarget
    ): Promise<DaemonInfo> {
        this.#running();
        const { runner } = this.deps;
        const { signal } = this.#abort;
        const exit = await runner.run('ssh', discoveryArguments(target, paths), {
            input: discoveryInput(target.dataDir),
            timeoutMs: this.#timings.sshMs,
            signal,
        });

        this.#running();

        // A daemon's file is a few lines: the runner stopped this one at its output limit.
        if (exit.truncated) {
            throw new RemoteError(
                'no-daemon',
                `The daemon.json on ${target.host} is much larger than a daemon's file, so it is not one. Check the data folder of this environment.`
            );
        }

        const info = exit.code === 0 ? readDaemonInfo(exit.stdout) : undefined;

        if (!info) {
            if (exit.code === 0) {
                throw new RemoteError(
                    'no-daemon',
                    `The daemon.json on ${target.host} is not a Clowdy daemon record. Check the data folder of this environment, and restart the daemon there.`
                );
            }

            throw await this.#fromExit(exit, host);
        }

        if (info.protocol !== PROTOCOL_VERSION) throw this.#protocolMismatch(info.protocol);

        return info;
    }

    async #forward(
        target: SshTarget,
        paths: SshPaths,
        host: HostTarget,
        info: DaemonInfo,
        preferredPort: number | undefined,
        browserEgress: boolean
    ): Promise<Adopted> {
        const { runner } = this.deps;

        // Everything that could fail without a tunnel is behind us: the port is given back for ssh to bind it.
        await this.#portHold.unhold();

        for (let attempt = 0; attempt < 4; attempt++) {
            const localPort = await this.deps.freePort(attempt === 0 ? preferredPort : undefined);
            this.#running();

            const tunnel = new ManagedSshTunnel({
                runner,
                paths,
                target,
                localPort,
                remotePort: info.port,
                browserEgress,
            });

            this.#processes.add(tunnel.process);
            void tunnel.process.exited.then(() => this.#processes.delete(tunnel.process));

            // Whatever goes wrong while waiting for the daemon, this tunnel ends with it: nothing else holds it.
            const outcome = await this.#serving(tunnel, info, host).catch(
                (error: unknown): { kind: 'failed'; error: Error } => ({
                    kind: 'failed',
                    error: error instanceof Error ? error : new Error('The connection failed'),
                })
            );

            if (outcome.kind === 'ready') return { info, health: outcome.health, localPort, tunnel };

            await tunnel.teardown('cancel-forwards');

            // The port was taken between looking and binding: another one.
            if (outcome.kind !== 'bind') throw outcome.error;
        }

        throw new RemoteError('unknown', 'Clowdy could not find a free local port for the tunnel');
    }

    #running(): void {
        if (this.#stopped) throw new RemoteError('unknown', 'The connection was stopped');
    }

    #protocolMismatch(protocol: number): RemoteError {
        return new RemoteError(
            'protocol-mismatch',
            `The daemon on ${this.environment.host} speaks protocol ${protocol}, but this app needs ${PROTOCOL_VERSION}. Update ${protocol > PROTOCOL_VERSION ? 'this app' : 'the server'} so they match.`
        );
    }

    async #askToTrust(host: HostTarget): Promise<NeedsTrust> {
        const trust = await ensureSshHostTrusted({
            runner: this.deps.runner,
            known: this.deps.known,
            host,
            label: this.environment.host,
            proxiedError: () =>
                new RemoteError(
                    'unknown',
                    `${this.environment.host} is reached through a proxy, and its host key cannot be checked from here yet. Connect to it once with ssh in a terminal, then add its key to the app's known hosts.`
                ),
            signal: this.#abort.signal,
        });

        if (trust.kind === 'untrusted') return new NeedsTrust(trust.best.keyType, trust.best.fingerprint);

        throw new RemoteError('host-key-changed', hostKeyChanged(this.environment.host).message);
    }

    /**
     * Turns how `ssh` ended into what the person sees; a host whose key is not trusted yet is a question, not a failure. A host
     * that already has a trusted key but shows one of another type ("No ECDSA host key is known") has changed its key, and is
     * not a first contact: whoever answers instead of the host would otherwise be offered to the person as a new server.
     */
    async #fromExit(exit: SshExit, host: HostTarget): Promise<Error> {
        const problem = classifySsh(exit, this.environment.host, this.environment.user);

        if (problem.failure === 'host-key-unknown') {
            if (await this.deps.known.has(host.name)) {
                return new RemoteError('host-key-changed', hostKeyChanged(this.environment.host).message);
            }

            return this.#askToTrust(host);
        }

        return new RemoteError(problem.failure === 'bind' ? 'unknown' : problem.failure, problem.message);
    }

    /** Waits until the daemon answers through the tunnel, or says why not. */
    async #serving(
        tunnel: ManagedSshTunnel,
        info: DaemonInfo,
        host: HostTarget
    ): Promise<{ kind: 'ready'; health: Health } | { kind: 'bind' } | { kind: 'failed'; error: Error }> {
        const target = this.environment;
        const deadline = this.deps.now() + this.#timings.readyMs;
        let closed = 0;

        while (!this.#stopped) {
            const ended = tunnel.lastExit;
            if (ended) {
                const problem = classifySsh(ended, target.host, target.user);

                // The account logged in for discovery, so a login refused now is a second one this host or key does not take.
                if (
                    tunnel.daemonSocketPath &&
                    (problem.failure === 'auth' || problem.failure === 'unknown' || SOCKET_REFUSED.test(ended.stderr))
                )
                    return { kind: 'failed', error: new NoBrowserForward(problem.message) };

                return problem.failure === 'bind'
                    ? { kind: 'bind' }
                    : { kind: 'failed', error: await this.#fromExit(ended, host) };
            }

            const answer = await this.#probe(tunnel, ROUTES.health, { timeoutMs: this.#timings.healthTimeoutMs });

            if (answer.kind === 'answer' && answer.status === 200) {
                const health = parseHealth(answer.body);

                if (!health) {
                    return {
                        kind: 'failed',
                        error: new RemoteError(
                            'no-daemon',
                            `Something that is not a Clowdy daemon answers on ${target.host}`
                        ),
                    };
                }

                return this.#verify(tunnel, info, health);
            }

            // Not bound yet is waited for; a bound port nothing answers behind is a daemon that is gone.
            closed = answer.kind === 'closed' || answer.kind === 'answer' ? closed + 1 : 0;

            if (closed >= 6) {
                return {
                    kind: 'failed',
                    error: new RemoteError(
                        'no-daemon',
                        `SSH works, but no Clowdy daemon answers on ${target.host}. Start it there and try again.`
                    ),
                };
            }

            if (this.deps.now() > deadline) {
                return {
                    kind: 'failed',
                    error: new RemoteError(
                        'unreachable',
                        `The tunnel to ${target.host} did not come up in time. Check the network and try again.`
                    ),
                };
            }

            await this.#sleep(150);
        }

        return { kind: 'failed', error: new RemoteError('unknown', 'The connection was stopped') };
    }

    /** The daemon answers: it must be the one `daemon.json` names, speak this app's protocol, and take the token. */
    async #verify(
        tunnel: ManagedSshTunnel,
        info: DaemonInfo,
        health: Health
    ): Promise<{ kind: 'ready'; health: Health } | { kind: 'failed'; error: Error }> {
        const target = this.environment;

        if (health.protocol !== PROTOCOL_VERSION)
            return { kind: 'failed', error: this.#protocolMismatch(health.protocol) };

        if (health.pid !== info.pid) {
            return {
                kind: 'failed',
                error: new RemoteError(
                    'no-daemon',
                    `The daemon.json on ${target.host} names a daemon that is not running. Restart the daemon there and try again.`
                ),
            };
        }

        // Health is open to anyone on the host; only the daemon of this `daemon.json` takes its token.
        const answer = await this.#probe(tunnel, ROUTES.power, {
            headers: daemonHeaders(info),
            timeoutMs: this.#timings.healthTimeoutMs * 2,
        });

        if (answer.kind !== 'answer' || answer.status !== 200) {
            return {
                kind: 'failed',
                error: new RemoteError(
                    'unknown',
                    `The daemon on ${target.host} did not accept the token that its daemon.json names`
                ),
            };
        }

        return { kind: 'ready', health };
    }

    #probe(tunnel: ManagedSshTunnel, route: string, options: LoopbackGetOptions): Promise<ProbeAnswer> {
        const socketPath = tunnel.daemonSocketPath;
        return this.deps.get(
            tunnel.localPort,
            route,
            socketPath ? { ...options, socketPath, signal: tunnel.signal } : options
        );
    }

    /** Takes a connected attempt over: its tunnel is the one watched now, and the window is told when the address is another. */
    #adopt(adopted: Adopted): void {
        const previous = this.#adopted?.info;
        const address: DaemonAddress = {
            url: `http://127.0.0.1:${adopted.localPort}`,
            token: adopted.info.token,
        };
        const moved =
            this.#published !== undefined &&
            (this.#published.url !== address.url || this.#published.token !== address.token);
        const restarted =
            previous !== undefined &&
            (previous.pid !== adopted.info.pid || previous.startedAt !== adopted.info.startedAt);

        if (restarted) this.#daemonRestarted = true;

        this.#adopted = adopted;
        this.#adoptedAt = this.deps.now();
        this.#reconnecting = false;
        this.#published = address;
        this.#epoch++;

        const epoch = this.#epoch;

        this.deps.log(`Connected to ${this.environment.name} through 127.0.0.1:${adopted.localPort}`);
        this.#set({
            state: 'connected',
            serverVersion: adopted.health.version,
            protocol: adopted.health.protocol,
            ...(restarted && { notice: RESTART_NOTICE }),
            ...(adopted.health.distro && { distro: adopted.health.distro }),
        });

        if (moved) this.listener.address(address);

        void adopted.tunnel.process.exited.then(() => {
            if (this.#epoch === epoch)
                this.#lost(`The SSH connection to ${this.environment.host} closed. Work on the host keeps running.`);
        });
        void this.#watch(epoch);
    }

    /** Asks the daemon how it is every few seconds: a daemon that answers as another process restarted, one that stays silent is lost. */
    async #watch(epoch: number): Promise<void> {
        const { healthIntervalMs, healthTimeoutMs, healthMisses } = this.#timings;
        let misses = 0;

        while (this.#epoch === epoch) {
            await this.#sleep(healthIntervalMs);

            const adopted = this.#adopted;

            if (this.#epoch !== epoch || !adopted) return;

            const answer = await this.#probe(adopted.tunnel, ROUTES.health, { timeoutMs: healthTimeoutMs });
            const health = answer.kind === 'answer' && answer.status === 200 ? parseHealth(answer.body) : undefined;

            if (this.#epoch !== epoch) return;

            if (health && health.pid !== adopted.info.pid) {
                this.#lost(
                    `The daemon on ${this.environment.host} was restarted. Runs that were in progress were interrupted.`
                );

                return;
            }

            misses = health ? 0 : misses + 1;

            if (misses >= healthMisses) {
                this.#lost(
                    `The daemon on ${this.environment.host} stopped answering. If it is restarting, runs that were in progress are interrupted.`
                );

                return;
            }
        }
    }

    /** The connection is gone: end the tunnel and try again, with a growing wait, until it is back or the person has to act. */
    #lost(reason: string): void {
        if (this.#stopped || this.#reconnecting) return;

        this.#reconnecting = true;
        this.#epoch++;

        const adopted = this.#adopted;
        const since = this.deps.now();

        if (since - this.#adoptedAt >= this.#timings.stableMs) this.#attempts = 0;

        this.deps.log(`Lost the connection to ${this.environment.name}; trying again`);
        this.#set({ state: 'reconnecting', since, reason });
        void this.#restore(adopted, since, reason);
    }

    async #restore(lost: Adopted | undefined, since: number, firstReason: string): Promise<void> {
        const { backoffMinMs, backoffMaxMs } = this.#timings;

        if (lost) {
            await lost.tunnel.teardown('close-master');
        } else {
            await closeControlMaster(this.deps.runner, this.environment, this.deps.paths);
        }

        // The port the window knows stays the address to come back to, and no one else answers there meanwhile.
        const preferred = lost?.localPort;
        let reason = firstReason;

        await this.#portHold.hold(preferred);

        while (!this.#stopped) {
            await this.#sleep(Math.min(backoffMaxMs, backoffMinMs * 2 ** this.#attempts));
            this.#attempts++;

            if (this.#stopped) return;

            try {
                const adopted = await this.#attempt(preferred);

                if (this.#stopped) {
                    adopted.tunnel.kill();

                    return;
                }

                this.#adopt(adopted);

                return;
            } catch (error) {
                if (this.#stopped) return;

                // The attempt may have given the port up for its tunnel.
                await this.#portHold.hold(preferred);

                if (
                    error instanceof NeedsTrust ||
                    (error instanceof RemoteError && NEEDS_THE_PERSON.has(error.failure))
                ) {
                    this.#reconnecting = false;
                    this.#settle(error);

                    return;
                }

                reason = error instanceof RemoteError ? error.message : reason;
                this.#set({ state: 'reconnecting', since, reason });
            }
        }
    }
}

/** Said with the next `connected` after the daemon on the host was restarted. */
export const RESTART_NOTICE =
    'The daemon on the host was restarted, so runs that were in progress were interrupted. Your chats and files are as they were.';
