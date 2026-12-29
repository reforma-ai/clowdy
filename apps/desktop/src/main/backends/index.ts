import path from 'node:path';
import { friendlyDeviceName } from '@clowdy/lib/string';
import { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

import { CLOUD_BACKEND_NAME } from '../../shared/backends';
import { readComputerInfo } from '../computerInfo';
import { type DaemonContext, findRunning } from '../daemon';
import { type DaemonCall, daemonCaller } from '../localProcess';
import { KnownHosts } from '../remote/trust';
import { BackendCache } from './cache';
import { stopLegacyLocalBackend } from './legacyLocalBackend';
import { BackendSecrets } from './secrets';
import { BackendService, type BackendServiceDeps, checkBackendUrl } from './service';
import { BackendTunnels } from './ssh';
import { ConnectionStore } from './store';

import type { SecureStorage } from './secrets';

export { BackendService } from './service';

declare const __CLOWDY_CLOUD_URL__: string | undefined;

export { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

/** The default Clowdy Cloud URL, overridable via `CLOWDY_CLOUD_URL` or build-time `__CLOWDY_CLOUD_URL__`. */
export function cloudBackendUrl(env: NodeJS.ProcessEnv = process.env): string {
    const configured = env.CLOWDY_CLOUD_URL?.trim();
    if (configured) return checkBackendUrl(configured);

    return checkBackendUrl(
        typeof __CLOWDY_CLOUD_URL__ === 'string' && __CLOWDY_CLOUD_URL__
            ? __CLOWDY_CLOUD_URL__
            : DEFAULT_CLOUD_BACKEND_URL
    );
}

export interface BackendsOptions {
    /** `<userData>/backends`: `connections.json` and the encrypted credentials. */
    dir: string;
    /** This computer's daemon, for backend enrollment and memberships. */
    daemon: DaemonContext;
    storage: SecureStorage;
    /** Opens a backend's sign-in page in the system browser. */
    openBrowser?: (url: string) => Promise<void>;
    /** Shared known_hosts store; imports any legacy `<dir>/ssh_known_hosts` keys on startup. */
    known?: KnownHosts;
    /** Persists discovered remote backend machine IDs for connected SSH hosts. */
    onSshRemoteMachineIds?: (environmentId: string, bindings: Record<string, string>) => Promise<void> | void;
    /** The SSH connection saved for an enrolled machine (`RemoteService.browserRoute`). Without it only eligible Cloud routes can browse. */
    sshBrowserRoute?: BackendServiceDeps['sshBrowserRoute'];
    /** Enables native browsing over the advertised Cloud browser tunnel. */
    cloudBrowserEnabled?: BackendServiceDeps['cloudBrowserEnabled'];
    log?: (message: string) => void;
}

/**
 * The built-in cloud backend and saved remote connections, with durable renderer cache storage.
 */
export async function createBackendService({
    dir,
    daemon,
    storage,
    openBrowser,
    known,
    onSshRemoteMachineIds,
    sshBrowserRoute,
    cloudBrowserEnabled = process.platform === 'darwin',
    log = () => undefined,
}: BackendsOptions): Promise<BackendService> {
    const store = new ConnectionStore(dir, log);

    await store.load();
    void stopLegacyLocalBackend(process.env, log).catch(() => undefined);

    // This computer's own daemon, for leaving a backend (its worker memberships).
    const daemonCall = async (): Promise<DaemonCall | undefined> => {
        const running = await findRunning(daemon).catch(() => undefined);

        return running && daemonCaller(running.info);
    };

    const knownHosts = known ?? new KnownHosts(path.join(dir, 'known_hosts'));
    if (known) {
        await knownHosts.importFile(path.join(dir, 'ssh_known_hosts'));
    }

    return new BackendService({
        store,
        tunnels: new BackendTunnels(knownHosts),
        daemon: daemonCall,
        // The same name the page gives this computer when it enrolls it.
        deviceName: async () => friendlyDeviceName((await readComputerInfo()).model),
        secrets: new BackendSecrets(path.join(dir, 'secrets'), storage),
        cache: new BackendCache(path.join(dir, 'cache')),
        cloud: { name: CLOUD_BACKEND_NAME, url: cloudBackendUrl() },
        ...(openBrowser && { openBrowser }),
        ...(onSshRemoteMachineIds && { onSshRemoteMachineIds }),
        ...(sshBrowserRoute && { sshBrowserRoute }),
        cloudBrowserEnabled,
        remoteBrowserControlEnabled: process.platform === 'darwin',
        sshRelayEnabled: process.platform === 'darwin',
        log,
    });
}
