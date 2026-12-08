import { homedir } from 'node:os';
import { daemonDataDir } from '@clowdy/protocol';

import { acquireLock } from '../../instance';
import { WorkerStore } from './store';
import { BackendWorker } from './worker';

/**
 * The machine role alone: connects to every paired backend and answers their requests, without the rest of the daemon. It takes
 * the daemon's lock on the data folder, so a daemon and this process never serve the same machine at once.
 */
const dataDir = daemonDataDir({ platform: process.platform, home: homedir(), env: process.env });
const releaseLock = acquireLock(dataDir);
const store = new WorkerStore(dataDir);
const worker = new BackendWorker(store, {
    rescanMs: Number(process.env.CLOWDY_WORKER_RESCAN_MS) || undefined,
    maxBackoffMs: Number(process.env.CLOWDY_WORKER_MAX_BACKOFF_MS) || undefined,
});
worker.start();
console.log(JSON.stringify({ machineKey: store.machineKey, pid: process.pid }));
for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
        worker.stop();
        store.close();
        releaseLock();
        process.exit(0);
    });
