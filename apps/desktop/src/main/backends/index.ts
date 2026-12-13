import { hostname } from 'node:os';
import path from 'node:path';
import { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

import { CLOUD_BACKEND_NAME } from '../../shared/backends';
import { type DaemonContext, type DaemonRuntime, findRunning } from '../daemon';
import { KnownHosts } from '../remote/trust';
import { callBackend } from './client';
import {
    currentBackendContext,
    type DaemonCall,
    daemonCaller,
    ensureLocalBackend,
    ensureLocalWorkerPairing,
    type LocalBackendResult,
} from './localBackend';
import { migrateUnlinkedLocalSpaces } from './localMigration';
import { BackendSecrets } from './secrets';
import { BackendService } from './service';
import { BackendTunnels } from './ssh';
import { ConnectionStore } from './store';

import type { SecureStorage } from '../remote/directSecrets';

export { BackendService } from './service';

declare const __CLOWDY_CLOUD_URL__: string | undefined;

export { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';

/** The default Clowdy Cloud URL, overridable via `CLOWDY_CLOUD_URL` or build-time `__CLOWDY_CLOUD_URL__`. */
export function cloudBackendUrl(env: NodeJS.ProcessEnv = process.env): string {
    const configured = env.CLOWDY_CLOUD_URL?.trim();
    if (configured) return configured;

    return typeof __CLOWDY_CLOUD_URL__ === 'string' && __CLOWDY_CLOUD_URL__
        ? __CLOWDY_CLOUD_URL__
        : DEFAULT_CLOUD_BACKEND_URL;
}

export interface BackendsOptions {
    /** `<userData>/backends`: `connections.json` and the encrypted credentials. */
    dir: string;
    /** The daemon's runtime; the local backend starts from the entry beside its own. Absent: no local backend can start. */
    runtime?: DaemonRuntime;
    /** The bundle version this app runs, for replacing a local backend an older bundle left running; absent for a run from the sources. */
    bundleVersion?: string;
    /** The daemon of this computer, to make it a machine of the local backend. */
    daemon: DaemonContext;
    storage: SecureStorage;
    /** Opens a backend's sign-in page in the system browser. */
    openBrowser?: (url: string) => Promise<void>;
    /** Shared known_hosts store; imports any legacy `<dir>/ssh_known_hosts` keys on startup. */
    known?: KnownHosts;
    /** Persists discovered remote backend machine IDs for connected SSH hosts. */
    onSshRemoteMachineIds?: (environmentId: string, bindings: Record<string, string>) => Promise<void> | void;
    log?: (message: string) => void;
}

/**
 * The backends of this app: the saved remote connections and the local backend, which `start` brings up in the background.
 * Once it answers, this computer's daemon is paired with it as a machine (the daemon's worker keeps the credential).
 */
export async function createBackendService({
    dir,
    runtime,
    bundleVersion,
    daemon,
    storage,
    openBrowser,
    known,
    onSshRemoteMachineIds,
    log = () => undefined,
}: BackendsOptions): Promise<BackendService> {
    const store = new ConnectionStore(dir, log);

    await store.load();

    const context = currentBackendContext(runtime && { bun: runtime.bun, daemonEntry: runtime.entry }, bundleVersion);
    // One pairing at a time: two at once each spend a code, and the backend drops the credential of the first while the
    // daemon may keep that one.
    let pairing: Promise<void> = Promise.resolve();
    let restartOnStartup = runtime !== undefined && path.basename(runtime.entry) === 'main.ts';
    const startLocal = async (): Promise<LocalBackendResult> => {
        const restart = restartOnStartup;
        restartOnStartup = false;
        const result = await ensureLocalBackend({ ...context, restartOnStartup: restart });

        if (result.kind === 'running') {
            log(`The local backend ${result.launched ? 'started' : 'is running'} at ${result.endpoint.url}`);
            pairing = pairing.then(() => pairThisComputer(result)).catch(() => undefined);
            await pairing;
        } else {
            log(`No local backend: ${result.detail}`);
        }

        return result;
    };
    const pairThisComputer = async (result: Extract<LocalBackendResult, { kind: 'running' }>): Promise<void> => {
        const running = await findRunning(daemon).catch(() => undefined);

        if (!running) {
            log('This computer is not paired with the local backend: no daemon is running');

            return;
        }

        const backendCall = (call: Parameters<typeof callBackend>[1]) =>
            callBackend({ url: result.endpoint.url, token: result.credentials.token }, call);
        const daemonApi = daemonCaller(running.info);
        const outcome = await ensureLocalWorkerPairing({
            endpoint: result.endpoint,
            backend: backendCall,
            daemon: daemonApi,
            name: hostname(),
        });

        log(
            outcome.kind === 'failed'
                ? `Pairing this computer failed: ${outcome.detail}`
                : `This computer's pairing: ${outcome.kind}`
        );

        if (outcome.kind !== 'failed' && outcome.machineId) {
            await migrateUnlinkedLocalSpaces({
                endpoint: result.endpoint,
                machineId: outcome.machineId,
                daemonInfo: running.info,
                backend: backendCall,
                daemon: daemonApi,
                pendingFile: path.join(dir, 'pending-migrations.json'),
                log,
            });
        }
    };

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
        secrets: new BackendSecrets(path.join(dir, 'secrets'), storage),
        startLocal,
        cloud: { name: CLOUD_BACKEND_NAME, url: cloudBackendUrl() },
        ...(openBrowser && { openBrowser }),
        ...(onSshRemoteMachineIds && { onSshRemoteMachineIds }),
        log,
    });
}
