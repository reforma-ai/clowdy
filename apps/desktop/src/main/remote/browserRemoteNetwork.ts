import { type RemoteBrowserPartitions } from './browserPartition';
import { openBrowserProxy } from './browserProxy';
import { openBrowserSshOwner, openBrowserSshWebSocket } from './browserSshWebSocket';
import { openBrowserStream } from './browserStream';

let nextGeneration = 0;

/** Owns a private SSH-backed proxy; this does not permit a view or expose an Electron session. */
export async function openBrowserRemoteNetwork(
    options: Omit<Parameters<typeof openBrowserSshOwner>[0], 'onLost'> & {
        peerIdentity: string;
        partitions: RemoteBrowserPartitions;
        fence: () => Promise<void>;
    }
): Promise<{
    ready: Promise<void>;
    signal: AbortSignal;
    authenticateProxy: (challenge: {
        isProxy: boolean;
        host: string;
        port: number;
        scheme: string;
        realm: string;
    }) => { username: string; password: string } | undefined;
    dispose: () => Promise<void>;
}> {
    if (options.signal.aborted) throw new Error('Remote connection closed');
    if (nextGeneration >= Number.MAX_SAFE_INTEGER) throw new Error('Remote connection generation exhausted');
    const generation = ++nextGeneration;
    const lifetime = new AbortController();
    let proxy: Awaited<ReturnType<typeof openBrowserProxy>> | undefined;
    let owner: Awaited<ReturnType<typeof openBrowserSshOwner>> | undefined;
    let stopped = false;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        proxy?.disable();
        lifetime.abort();
        owner?.close();
    };
    options.signal.addEventListener('abort', stop, { once: true });
    if (options.signal.aborted) stop();
    try {
        owner = await openBrowserSshOwner({ ...options, signal: lifetime.signal, onLost: stop });
        if (stopped || owner.signal.aborted) throw new Error('Remote connection closed');
        const activeOwner = owner;
        proxy = await openBrowserProxy(async (host, port, signal) => {
            const streamSignal = AbortSignal.any([lifetime.signal, activeOwner.signal, signal]);
            if (streamSignal.aborted) throw new Error('Remote connection closed');
            const channel = await openBrowserSshWebSocket({
                ...options,
                signal: streamSignal,
                capability: activeOwner.capability,
            });
            return openBrowserStream(channel, host, port, streamSignal);
        });
        if (stopped || activeOwner.signal.aborted) throw new Error('Remote connection closed');
        const lease = options.partitions.open({
            environmentId: options.environmentId,
            peerIdentity: options.peerIdentity,
            generation,
            signal: lifetime.signal,
            proxy,
            fence: options.fence,
        });
        const ready = lease.ready.catch(error => {
            stop();
            throw error;
        });
        let disposing: Promise<void> | undefined;
        const heldProxy = proxy;
        return {
            ready,
            signal: lifetime.signal,
            authenticateProxy: challenge => {
                if (
                    stopped ||
                    !challenge.isProxy ||
                    challenge.host !== '127.0.0.1' ||
                    challenge.port !== heldProxy.port ||
                    challenge.scheme.toLowerCase() !== 'basic' ||
                    challenge.realm !== 'clowdy-remote'
                )
                    return undefined;
                return { username: heldProxy.username, password: heldProxy.password };
            },
            dispose: () => {
                if (disposing) return disposing;
                stop();
                disposing = lease
                    .dispose()
                    .then(() => {
                        options.signal.removeEventListener('abort', stop);
                    })
                    .catch(error => {
                        disposing = undefined;
                        throw error;
                    });
                return disposing;
            },
        };
    } catch (error) {
        stop();
        // No partition has been returned at this point, so it cannot have acquired any views.
        await proxy?.close();
        options.signal.removeEventListener('abort', stop);
        throw error;
    }
}
