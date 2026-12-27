import { mkdtempSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { isValidRemoteHost } from '../../shared/remote';
import { openSshBrowserProxy } from './browserSshProxy';
import { holdLoopbackPort, type PortHolder } from './probe';
import {
    cancelControlForwards,
    classifySsh,
    closeControlMaster,
    configArguments,
    type EffectiveConfig,
    type HostKey,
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
import { confirmHostKey, type KnownHosts, scanHostKeys } from './trust';

import type { BrowserForwardSockets } from './ssh';

/** The host's key is not trusted yet: `keyType` and `fingerprint` describe what the host shows now. */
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

function problemFrom(exit: SshExit, target: SshTarget): RemoteError {
    const problem = classifySsh(exit, target.host, target.user);

    return new RemoteError(
        problem.failure === 'host-key-unknown' || problem.failure === 'bind' ? 'unknown' : problem.failure,
        problem.message
    );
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

export type HostTrustOutcome = { kind: 'trusted' } | { kind: 'untrusted'; best: HostKey };

export interface EnsureSshHostTrustedOptions {
    runner: SshRunner;
    known: KnownHosts;
    host: HostTarget;
    /** Optional display label for error messages and known_hosts comments. */
    label?: string;
    /** Error thrown when an untrusted host is only reachable via ProxyJump/ProxyCommand. */
    proxiedError: () => Error;
    /** When provided together with `environmentId`, verifies and pins the host key in `known`. */
    fingerprint?: string;
    environmentId?: string;
    signal?: AbortSignal;
}

/**
 * Checks whether `host` is trusted in `known`. When untrusted, refuses proxied hosts, confirms & persists a
 * caller-supplied fingerprint when given, or scans the host's public keys for interactive confirmation.
 */
export async function ensureSshHostTrusted({
    runner,
    known,
    host,
    label,
    proxiedError,
    fingerprint,
    environmentId,
    signal,
}: EnsureSshHostTrustedOptions): Promise<HostTrustOutcome> {
    if (await known.has(host.name)) return { kind: 'trusted' };
    if (host.config.proxied) throw proxiedError();

    if (fingerprint && environmentId) {
        await confirmHostKey(
            runner,
            known,
            {
                name: host.name,
                hostname: host.config.hostname,
                port: host.config.port,
                environmentId,
                label: label ?? host.config.hostname,
            },
            fingerprint,
            signal
        );
        return { kind: 'trusted' };
    }

    const { best } = await scanHostKeys(runner, host.config.hostname, host.config.port, label, signal);
    return { kind: 'untrusted', best };
}

export interface ManagedSshTunnelOptions {
    runner: SshRunner;
    paths: SshPaths;
    target: SshTarget;
    localPort: number;
    remotePort: number;
    browserEgress?: boolean;
}

/**
 * A supervised OpenSSH `-L` port-forwarding process.
 * Tracks liveness, abort signal, exit status, and ControlMaster forward/master teardown.
 */
export class ManagedSshTunnel {
    readonly process: SshProcess;
    readonly localPort: number;
    readonly remotePort: number;
    readonly url: string;
    readonly #abort = new AbortController();
    readonly #browser?: BrowserForwardSockets;
    #alive = true;
    #lastExit?: SshExit;

    constructor(private readonly options: ManagedSshTunnelOptions) {
        this.localPort = options.localPort;
        this.remotePort = options.remotePort;
        this.url = `http://127.0.0.1:${options.localPort}`;
        let directory: string | undefined;
        if (options.browserEgress) {
            if (!options.paths.controlDir)
                throw new RemoteError('unknown', 'A private SSH socket directory is unavailable');
            directory = mkdtempSync(join(options.paths.controlDir, 'b-'));
            this.#browser = { daemon: join(directory, 'daemon'), socks: join(directory, 'socks') };
        }
        try {
            this.process = options.runner.start(
                tunnelArguments(options.target, options.paths, options.localPort, options.remotePort, this.#browser)
            );
        } catch (error) {
            if (directory) rmSync(directory, { recursive: true, force: true });
            throw error;
        }
        void this.process.exited.then(exit => {
            this.#alive = false;
            this.#lastExit = exit;
            this.#abort.abort();
            if (directory) void rm(directory, { recursive: true, force: true }).catch(() => undefined);
        });
    }

    get alive(): boolean {
        return this.#alive;
    }

    get lastExit(): SshExit | undefined {
        return this.#lastExit;
    }

    get signal(): AbortSignal {
        return this.#abort.signal;
    }

    get daemonSocketPath(): string | undefined {
        return this.#browser?.daemon;
    }

    openBrowserProxy(signal: AbortSignal): ReturnType<typeof openSshBrowserProxy> | undefined {
        if (!this.#browser || !this.alive) return;
        return openSshBrowserProxy(this.#browser.socks, AbortSignal.any([this.signal, signal]));
    }

    kill(): void {
        this.#alive = false;
        this.#abort.abort();
        this.process.kill();
    }

    async cancelForwards(): Promise<void> {
        if (this.#browser) return;
        await cancelControlForwards(
            this.options.runner,
            this.options.target,
            this.options.paths,
            this.localPort,
            this.remotePort
        );
    }

    async closeControlMaster(): Promise<void> {
        if (this.#browser) return;
        await closeControlMaster(this.options.runner, this.options.target, this.options.paths);
    }

    async teardown(mode: 'cancel-forwards' | 'close-master'): Promise<void> {
        this.kill();
        await this.process.exited;
        if (mode === 'close-master') await this.closeControlMaster();
        else await this.cancelForwards();
    }
}

/**
 * Reserves a preferred loopback port while no SSH tunnel holds it, so no other local process can bind the port
 * and receive retries carrying bearer tokens.
 */
export class LoopbackPortHold {
    #holder?: PortHolder;
    #released: Promise<unknown> = Promise.resolve();
    #disposed = false;

    constructor(
        private readonly holdFn: ((port: number) => Promise<PortHolder | undefined>) | undefined = holdLoopbackPort
    ) {}

    get released(): Promise<unknown> {
        return this.#released;
    }

    async hold(port: number | undefined): Promise<void> {
        if (port === undefined || this.#holder || this.#disposed || !this.holdFn) return;

        const holder = await this.holdFn(port);

        if (!holder) return;

        if (this.#disposed || this.#holder) await holder.release();
        else this.#holder = holder;
    }

    async unhold(): Promise<void> {
        const holder = this.#holder;

        this.#holder = undefined;

        await holder?.release();
    }

    dispose(): void {
        this.#disposed = true;
        this.#released = Promise.all([this.#released, this.unhold()]);
    }
}
