import { type DaemonInfo, type Health, PROTOCOL_HEADER, PROTOCOL_VERSION, ROUTES } from '@clowdy/protocol';

import { isValidRemoteHost, type RemoteEnvironment, type RemoteFailure, type RemoteStatus } from '../../shared/remote';
import { parseDaemonInfo, parseHealth } from '../daemonProbe';
import { type PortHolder, type ProbeAnswer } from './probe';
import {
    cancelControlForwards,
    classifySsh,
    closeControlMaster,
    configArguments,
    discoveryArguments,
    discoveryInput,
    type EffectiveConfig,
    hostKeyChanged,
    knownHostsName,
    parseEffectiveConfig,
    RemoteError,
    type SshExit,
    type SshPaths,
    type SshProcess,
    type SshRunner,
    type SshTarget,
    tunnelArguments,
} from './ssh';
import { type KnownHosts, scanHostKeys } from './trust';

/** Where the app reaches the daemon: the tunnel's local end, the daemon token, and any reverse relay to the local backend. */
export interface DaemonAddress {
    url: string;
    token: string;
    relayPort?: number;
    reverseLocalPort?: number;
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
    /** One GET to the tunnel's local port. */
    get: (
        port: number,
        route: string,
        options: { headers?: Record<string, string>; timeoutMs: number }
    ) => Promise<ProbeAnswer>;
    /** A free loopback port, `preferred` when it is free. */
    freePort: (preferred?: number) => Promise<number>;
    /**
     * Holds a loopback port while no tunnel does, for the window's retries (`holdLoopbackPort`); `undefined` when it cannot be
     * taken. Without it nothing is held.
     */
    hold?: (port: number) => Promise<PortHolder | undefined>;
    /** Port of this computer's local backend to reverse-forward into the SSH tunnel, when running. */
    reverseTarget?: () => number | undefined;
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

/** The host's key is not trusted yet: `key` is what the host shows now. */
export class NeedsTrust extends Error {
    constructor(
        readonly keyType: string,
        readonly fingerprint: string
    ) {
        super('The host key is not trusted yet');
    }
}

/** What the app knows about a host after `ssh -G`: the name its key is filed under, and where to scan it. */
export interface HostTarget {
    config: EffectiveConfig;
    /** The name known_hosts files its key under. */
    name: string;
}

/** What a bearer token may be to travel in a header: printable ASCII without a space, of a sane length. */
const TOKEN = /^[\x21-\x7e]{1,512}$/;

/** A host's `daemon.json`, or `undefined` when it is not one this app can use: what it holds goes into a header and a port. */
function readDaemonInfo(text: string): DaemonInfo | undefined {
    const info = parseDaemonInfo(text);

    return info && TOKEN.test(info.token) ? info : undefined;
}

/** What `ssh` makes of the environment's host (an alias of the person's config, a `HostName`, a `Port`). Throws `RemoteError`. */
export async function resolveHost(
    runner: SshRunner,
    paths: SshPaths,
    target: SshTarget,
    timeoutMs: number,
    signal?: AbortSignal
): Promise<HostTarget> {
    const exit = await runner.run('ssh', configArguments(target, paths), { timeoutMs, signal });
    const config = exit.code === 0 ? parseEffectiveConfig(exit.stdout) : undefined;

    if (!config) throw problemFrom(exit, target);

    // The name a key is filed under (known_hosts) is the host name, or the alias the config gives it: both must be one that file can hold.
    if (
        !isValidRemoteHost(config.hostname) ||
        (config.hostKeyAlias !== undefined && !isValidRemoteHost(config.hostKeyAlias))
    ) {
        throw new RemoteError('unknown', `The SSH settings for ${target.host} name a host that cannot be used`);
    }

    // The config's own forwards would run beside ours, and `ClearAllForwardings` would clear ours with them.
    if (config.forwards.length > 0) {
        throw new RemoteError(
            'unknown',
            `Your SSH settings for ${target.host} add port forwards. Clowdy runs its own tunnel and will not add them: use another host entry for it.`
        );
    }

    return { config, name: knownHostsName(config) };
}

function problemFrom(exit: SshExit, target: SshTarget): RemoteError {
    const problem = classifySsh(exit, target.host, target.user);

    return new RemoteError(
        problem.failure === 'host-key-unknown' || problem.failure === 'bind' ? 'unknown' : problem.failure,
        problem.message
    );
}

/** Failures that retrying cannot fix: the person has to act. */
const NEEDS_THE_PERSON: ReadonlySet<RemoteFailure> = new Set([
    'host-key-changed',
    'auth',
    'ssh-missing',
    'protocol-mismatch',
]);

interface Adopted {
    info: DaemonInfo;
    health: Health;
    localPort: number;
    relayPort?: number;
    reverseLocalPort?: number;
    tunnel: SshProcess;
}

const RELAY_PORT_BASE = 43_000;
const RELAY_PORT_SPAN = 16_000;

function relayPortFor(environmentId: string, preferred: number | undefined, attempt: number): number {
    if (attempt === 0 && preferred !== undefined) return preferred;
    let hash = 2_166_136_261;
    for (let i = 0; i < environmentId.length; i++) {
        hash ^= environmentId.charCodeAt(i);
        hash = Math.imul(hash, 16_777_619);
    }
    return RELAY_PORT_BASE + (((hash >>> 0) + attempt * 7919) % RELAY_PORT_SPAN);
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
    #status: RemoteStatus = { state: 'idle' };
    #published?: DaemonAddress;
    #adopted?: Adopted;
    /** The window's address while the tunnel is down: kept here so no other process answers its retries. */
    #holder?: PortHolder;
    /** Settles when every port this connection held has been given back. */
    #released: Promise<unknown> = Promise.resolve();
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
    }

    get status(): RemoteStatus {
        return this.#status;
    }

    /** The window's address while there is one: also while the connection is being restored, so a reloaded window retries the same port. */
    get address(): DaemonAddress | undefined {
        return this.#stopped ? undefined : this.#published;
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
            const adopted = await this.#attempt(undefined, undefined);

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
            Promise.all([...processes.map(process => process.exited), this.#released]),
            new Promise(resolve => setTimeout(resolve, 4000).unref()),
        ]);

        if (adopted) {
            await cancelControlForwards(
                this.deps.runner,
                this.environment,
                this.deps.paths,
                adopted.localPort,
                adopted.info.port,
                adopted.relayPort !== undefined && adopted.reverseLocalPort !== undefined
                    ? { remotePort: adopted.relayPort, localPort: adopted.reverseLocalPort }
                    : undefined
            );
        }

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

        this.#released = Promise.all([this.#released, this.#unhold()]);
    }

    /** Holds `port` for the window's retries; nothing happens when it is held already, when the connection ended, or when the port is taken. */
    async #hold(port: number | undefined): Promise<void> {
        if (port === undefined || this.#holder || this.#stopped || !this.deps.hold) return;

        const holder = await this.deps.hold(port);

        if (!holder) return;

        if (this.#stopped || this.#holder) await holder.release();
        else this.#holder = holder;
    }

    /** Gives the held port up, for ssh to bind it or for the end of the connection. */
    async #unhold(): Promise<void> {
        const holder = this.#holder;

        this.#holder = undefined;

        await holder?.release();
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
    async #attempt(preferredPort: number | undefined, preferredRelayPort: number | undefined): Promise<Adopted> {
        const { runner, paths, known } = this.deps;
        const { signal } = this.#abort;
        const target = this.environment;
        const host = await resolveHost(runner, paths, target, this.#timings.sshMs, signal);

        this.#running();

        if (!(await known.has(host.name))) throw await this.#askToTrust(host);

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

        // Everything that could fail without a tunnel is behind us: the port is given back for ssh to bind it.
        await this.#unhold();

        for (let attempt = 0; attempt < 4; attempt++) {
            const localPort = await this.deps.freePort(attempt === 0 ? preferredPort : undefined);
            const reverseLocalPort = this.deps.reverseTarget?.();
            const relayPort =
                reverseLocalPort !== undefined ? relayPortFor(target.id, preferredRelayPort, attempt) : undefined;

            this.#running();

            const tunnel = runner.start(
                tunnelArguments(
                    target,
                    paths,
                    localPort,
                    info.port,
                    relayPort !== undefined && reverseLocalPort !== undefined
                        ? { remotePort: relayPort, localPort: reverseLocalPort }
                        : undefined
                )
            );

            this.#processes.add(tunnel);
            void tunnel.exited.then(() => this.#processes.delete(tunnel));

            // Whatever goes wrong while waiting for the daemon, this tunnel ends with it: nothing else holds it.
            const outcome = await this.#serving(tunnel, localPort, info, host).catch(
                (error: unknown): { kind: 'failed'; error: Error } => ({
                    kind: 'failed',
                    error: error instanceof Error ? error : new Error('The connection failed'),
                })
            );

            if (outcome.kind === 'ready')
                return { info, health: outcome.health, localPort, relayPort, reverseLocalPort, tunnel };

            tunnel.kill();
            await tunnel.exited;
            await cancelControlForwards(
                runner,
                target,
                paths,
                localPort,
                info.port,
                relayPort !== undefined && reverseLocalPort !== undefined
                    ? { remotePort: relayPort, localPort: reverseLocalPort }
                    : undefined
            );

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
        if (host.config.proxied) {
            throw new RemoteError(
                'unknown',
                `${this.environment.host} is reached through a proxy, and its host key cannot be checked from here yet. Connect to it once with ssh in a terminal, then add its key to the app's known hosts.`
            );
        }

        const { best } = await scanHostKeys(
            this.deps.runner,
            host.config.hostname,
            host.config.port,
            this.environment.host,
            this.#abort.signal
        );

        return new NeedsTrust(best.keyType, best.fingerprint);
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
        tunnel: SshProcess,
        localPort: number,
        info: DaemonInfo,
        host: HostTarget
    ): Promise<{ kind: 'ready'; health: Health } | { kind: 'bind' } | { kind: 'failed'; error: Error }> {
        const target = this.environment;
        const deadline = this.deps.now() + this.#timings.readyMs;
        let ended: SshExit | undefined;
        let closed = 0;

        void tunnel.exited.then(exit => {
            ended = exit;
        });

        while (!this.#stopped) {
            if (ended) {
                const problem = classifySsh(ended, target.host, target.user);

                return problem.failure === 'bind'
                    ? { kind: 'bind' }
                    : { kind: 'failed', error: await this.#fromExit(ended, host) };
            }

            const answer = await this.deps.get(localPort, ROUTES.health, { timeoutMs: this.#timings.healthTimeoutMs });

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

                return this.#verify(localPort, info, health);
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
        localPort: number,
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
        const answer = await this.deps.get(localPort, ROUTES.power, {
            headers: { authorization: `Bearer ${info.token}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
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

    /** Takes a connected attempt over: its tunnel is the one watched now, and the window is told when the address is another. */
    #adopt(adopted: Adopted): void {
        const previous = this.#adopted?.info;
        const address: DaemonAddress = {
            url: `http://127.0.0.1:${adopted.localPort}`,
            token: adopted.info.token,
            ...(adopted.relayPort !== undefined && {
                relayPort: adopted.relayPort,
                reverseLocalPort: adopted.reverseLocalPort,
            }),
        };
        const moved =
            this.#published !== undefined &&
            (this.#published.url !== address.url ||
                this.#published.token !== address.token ||
                this.#published.relayPort !== address.relayPort);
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

        void adopted.tunnel.exited.then(() => {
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

            const answer = await this.deps.get(adopted.localPort, ROUTES.health, { timeoutMs: healthTimeoutMs });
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
            lost.tunnel.kill();
            await lost.tunnel.exited;
        }
        await closeControlMaster(this.deps.runner, this.environment, this.deps.paths);

        // The port the window knows stays the address to come back to, and no one else answers there meanwhile.
        const preferred = lost?.localPort;
        const preferredRelay = lost?.relayPort;
        let reason = firstReason;

        await this.#hold(preferred);

        while (!this.#stopped) {
            await this.#sleep(Math.min(backoffMaxMs, backoffMinMs * 2 ** this.#attempts));
            this.#attempts++;

            if (this.#stopped) return;

            try {
                const adopted = await this.#attempt(preferred, preferredRelay);

                if (this.#stopped) {
                    adopted.tunnel.kill();

                    return;
                }

                this.#adopt(adopted);

                return;
            } catch (error) {
                if (this.#stopped) return;

                // The attempt may have given the port up for its tunnel.
                await this.#hold(preferred);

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
