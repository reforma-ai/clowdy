import { createHash } from 'node:crypto';

import { isRemoteId } from './validate';

/** Only a session created by Electron's fromPartition is accepted by the integration. */
export interface RemotePartitionSession {
    setProxy(config: { mode: 'fixed_servers'; proxyRules: string; proxyBypassRules: string }): Promise<void>;
    closeAllConnections(): Promise<void>;
}

export interface HeldRemoteProxy {
    readonly port: number;
    disable(): void;
    close(): Promise<void>;
}

/**
 * Owns the proxy port through partition teardown. This class does not grant browser access:
 * callers must not open a view or worker until browser network containment is independently proven.
 */
export class RemoteBrowserPartitions {
    static #active = new Set<string>();
    static #generation = new Map<string, number>();

    constructor(private readonly createSession: (partition: string) => RemotePartitionSession) {}

    open(options: {
        environmentId: string;
        /** Stable authenticated endpoint and host-key identity, supplied by the trusted connection owner. */
        peerIdentity: string;
        /** Desktop-owned monotonic connection generation, not the daemon's restartable owner generation. */
        generation: number;
        signal: AbortSignal;
        proxy: HeldRemoteProxy;
        /** Destroy and fence every view, child window, worker and other user of this partition. */
        fence: () => Promise<void>;
    }): { partition: string; ready: Promise<void>; dispose: () => Promise<void> } {
        const { environmentId, peerIdentity, generation, signal, proxy, fence } = options;
        if (
            !isRemoteId(environmentId) ||
            !peerIdentity ||
            peerIdentity.length > 2048 ||
            !Number.isSafeInteger(generation) ||
            generation < 0 ||
            !Number.isInteger(proxy.port) ||
            proxy.port < 1 ||
            proxy.port > 65535 ||
            signal.aborted
        )
            throw new Error('Invalid or disconnected remote partition');
        const digest = createHash('sha256')
            .update(JSON.stringify([environmentId, peerIdentity]))
            .digest('hex');
        const partition = `persist:clowdy-remote-${digest}`;
        if (RemoteBrowserPartitions.#active.has(environmentId)) throw new Error('Remote partition is already held');
        const previous = RemoteBrowserPartitions.#generation.get(environmentId);
        if (previous !== undefined && generation <= previous) throw new Error('Stale remote connection');
        RemoteBrowserPartitions.#generation.set(environmentId, generation);
        RemoteBrowserPartitions.#active.add(environmentId);
        let disconnected = false;
        let session: RemotePartitionSession | undefined;
        const disconnect = () => {
            disconnected = true;
            proxy.disable();
        };
        signal.addEventListener('abort', disconnect, { once: true });
        const ready = Promise.resolve()
            .then(async () => {
                if (signal.aborted) disconnect();
                if (disconnected) throw new Error('Remote partition disconnected');
                session = this.createSession(partition);
                await session.setProxy({
                    mode: 'fixed_servers',
                    proxyRules: `http=127.0.0.1:${proxy.port};https=127.0.0.1:${proxy.port}`,
                    proxyBypassRules: '<-loopback>',
                });
                if (disconnected) throw new Error('Remote partition disconnected');
            })
            .catch(error => {
                disconnect();
                throw error;
            });
        let disposing: Promise<void> | undefined;
        const dispose = () => {
            if (disposing) return disposing;
            disconnect();
            disposing = (async () => {
                // Wait for proxy configuration to settle before fencing; a failed configuration still needs a fence.
                await ready.catch(() => undefined);
                await fence();
                await session?.closeAllConnections();
                await proxy.close();
                signal.removeEventListener('abort', disconnect);
                RemoteBrowserPartitions.#active.delete(environmentId);
            })().catch(error => {
                // Keep the port held and prevent reuse when fencing or teardown fails; a retry may finish it.
                disposing = undefined;
                throw error;
            });
            return disposing;
        };
        return { partition, ready, dispose };
    }
}
