import { homedir } from 'node:os';
import path from 'node:path';
import { safeStorage } from 'electron';

import { DirectSecrets } from './directSecrets';
import { freeLoopbackPort, getLoopback, holdLoopbackPort } from './probe';
import { RemoteService, type RemoteServiceDeps } from './service';
import { nodeSshRunner, sshPaths } from './ssh';
import { EnvironmentStore } from './store';
import { sweepLeftoverTunnels } from './sweep';
import { KnownHosts } from './trust';

import type { DaemonAddress } from './connection';

export { RemoteService } from './service';
export { daemonSource } from './source';

export type { DaemonAddress } from './connection';
export type { RemoteActions } from './service';
export type { DaemonSource } from './source';

export interface RemoteOptions {
    /** `<userData>/remote`: the environments, and the known hosts that decide which host keys are trusted. */
    dir: string;
    reloadWindows: () => void;
    daemonChanged: (address: DaemonAddress) => void;
    log?: (message: string) => void;
    platform?: NodeJS.Platform;
    /** For tests and the manual check: replaces what the service builds from the system. */
    overrides?: Partial<RemoteServiceDeps>;
}

/**
 * The remote environments of this app: the store, the trust, the `ssh` runner and the service over them. It first ends the
 * tunnels that an earlier run left when it was killed (`sweep.ts`), so it is made once, by the one instance that owns `dir`.
 */
export async function createRemoteService({
    dir,
    reloadWindows,
    daemonChanged,
    log = () => undefined,
    platform = process.platform,
    overrides,
}: RemoteOptions): Promise<RemoteService> {
    await sweepLeftoverTunnels(path.join(dir, 'known_hosts'), { log });

    const store = new EnvironmentStore(dir, { platform, home: homedir(), log });

    await store.load();

    return new RemoteService({
        store,
        secrets: new DirectSecrets(path.join(dir, 'secrets'), safeStorage),
        known: new KnownHosts(path.join(dir, 'known_hosts')),
        runner: nodeSshRunner(),
        paths: sshPaths(path.join(dir, 'known_hosts'), platform),
        get: getLoopback,
        freePort: freeLoopbackPort,
        hold: holdLoopbackPort,
        now: () => Date.now(),
        log,
        reloadWindows,
        daemonChanged,
        ...overrides,
    });
}
