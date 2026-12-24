import { SSH_FINGERPRINT_PROMPT } from '../../shared/backends';
import { isValidRemoteHost, isValidRemotePort, isValidRemoteUser } from '../../shared/remote';
import { freeLoopbackPort, getLoopback } from '../remote/probe';
import { classifySsh, nodeSshRunner, sshControlDir, sshPaths } from '../remote/ssh';
import { ensureSshHostTrusted, ManagedSshTunnel, resolveHost } from '../remote/tunnel';

import type { BackendSsh } from '../../shared/backends';
import type { SshRunner } from '../remote/ssh';
import type { KnownHosts } from '../remote/trust';

export function checkBackendSsh(value: BackendSsh): BackendSsh {
    if (
        !value ||
        typeof value.host !== 'string' ||
        !isValidRemoteHost(value.host) ||
        (value.user !== undefined && (typeof value.user !== 'string' || !isValidRemoteUser(value.user))) ||
        (value.port !== undefined && !isValidRemotePort(value.port)) ||
        (value.identityFile !== undefined &&
            (typeof value.identityFile !== 'string' || /[\0\r\n]/.test(value.identityFile)))
    ) {
        throw new Error('Enter valid SSH host settings');
    }
    return {
        host: value.host,
        ...(value.user && { user: value.user }),
        ...(value.port && { port: value.port }),
        ...(value.identityFile && { identityFile: value.identityFile }),
    };
}

/** Backend-only tunnels. No daemon discovery, credential storage, shell commands or window switching. */
export class BackendTunnels {
    readonly #active = new Map<string, ManagedSshTunnel>();
    readonly #pending = new Map<string, Promise<string>>();
    readonly #versions = new Map<string, number>();
    readonly #controlDir = sshControlDir();
    #closed = false;

    constructor(
        readonly known: KnownHosts,
        readonly runner: SshRunner = nodeSshRunner()
    ) {}

    open(id: string, ssh: BackendSsh, remoteUrl: string, fingerprint?: string): Promise<string> {
        const pending = this.#pending.get(id);
        if (pending) return pending;
        const promise = this.#open(id, ssh, remoteUrl, fingerprint).finally(() => {
            if (this.#pending.get(id) === promise) this.#pending.delete(id);
        });
        this.#pending.set(id, promise);
        return promise;
    }

    async #open(id: string, ssh: BackendSsh, remoteUrl: string, fingerprint?: string): Promise<string> {
        const version = this.#versions.get(id) ?? 0;
        if (this.#closed) throw new Error('Backend connections are shutting down');
        const active = this.#active.get(id);
        if (active?.alive) return active.url;
        const target = checkBackendSsh(ssh);
        const url = new URL(remoteUrl);
        if (
            url.protocol !== 'http:' ||
            url.hostname !== '127.0.0.1' ||
            url.pathname !== '/' ||
            url.search ||
            url.hash ||
            url.username ||
            url.password
        ) {
            throw new Error('SSH backends require an http://127.0.0.1:port address on the remote host');
        }
        const port = Number(url.port || 80);
        if (!isValidRemotePort(port)) throw new Error('Enter a valid backend port');
        const paths = sshPaths(this.known.file, undefined, this.#controlDir);
        const host = await resolveHost(this.runner, paths, target, 15000);
        const trust = await ensureSshHostTrusted({
            runner: this.runner,
            known: this.known,
            host,
            label: target.host,
            proxiedError: () =>
                new Error(
                    'First-contact host key discovery requires direct SSH reachability; jump-only hosts cannot be added yet'
                ),
            fingerprint,
            environmentId: id,
        });
        if (trust.kind === 'untrusted') {
            throw new Error(`${SSH_FINGERPRINT_PROMPT}: ${trust.best.fingerprint}`);
        }
        if (this.#closed) throw new Error('Backend connections are shutting down');
        const localPort = await freeLoopbackPort();
        if (this.#closed || (this.#versions.get(id) ?? 0) !== version) throw new Error('SSH connection cancelled');
        const tunnel = new ManagedSshTunnel({
            runner: this.runner,
            paths,
            target,
            localPort,
            remotePort: port,
        });
        this.#active.set(id, tunnel);
        try {
            for (let attempt = 0; attempt < 40; attempt++) {
                if (!tunnel.alive || this.#closed) {
                    const problem = tunnel.lastExit
                        ? classifySsh(tunnel.lastExit, target.host, target.user).message
                        : 'The SSH tunnel closed';
                    throw new Error(problem);
                }
                const answer = await getLoopback(localPort, '/v1/identity', { timeoutMs: 500 });
                if (answer.kind === 'answer' && tunnel.alive) return tunnel.url;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            throw new Error('The backend did not answer through SSH');
        } catch (error) {
            if (this.#active.get(id) === tunnel) this.close(id);
            throw error;
        }
    }

    signal(id: string): AbortSignal {
        const tunnel = this.#active.get(id);
        if (!tunnel?.alive) return AbortSignal.abort();
        return tunnel.signal;
    }

    close(id: string): void {
        this.#versions.set(id, (this.#versions.get(id) ?? 0) + 1);
        this.#pending.delete(id);
        const tunnel = this.#active.get(id);
        if (tunnel) {
            tunnel.kill();
            void tunnel.closeControlMaster();
            this.#active.delete(id);
        }
    }

    dispose(): void {
        this.#closed = true;
        for (const id of this.#active.keys()) this.close(id);
    }
}
