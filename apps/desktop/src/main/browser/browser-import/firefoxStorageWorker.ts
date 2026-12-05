import { parentPort, workerData } from 'node:worker_threads';

import { configureSnapshotDirectory } from './cookie-database';
import { readFirefoxStorage } from './firefox-storage';

import type { FirefoxOriginStorage } from './firefox-storage';

const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_ENTRIES = 100_000;

async function run(): Promise<void> {
    const { profile, snapshotRoot } = workerData as { profile: string; snapshotRoot: string };
    await configureSnapshotDirectory(snapshotRoot);
    const origins: FirefoxOriginStorage[] = [];
    let skippedOrigins = 0;
    let size = 0;
    let count = 0;
    for await (const origin of readFirefoxStorage(profile)) {
        if (!origin) {
            skippedOrigins++;
            continue;
        }
        const bytes = origin.entries.reduce((sum, [key, value]) => sum + (key.length + value.length) * 2, 0);
        if (size + bytes > MAX_TOTAL_BYTES || count + origin.entries.length > MAX_TOTAL_ENTRIES) {
            skippedOrigins++;
            continue;
        }
        size += bytes;
        count += origin.entries.length;
        origins.push(origin);
    }
    parentPort?.postMessage({ ok: true, origins, skippedOrigins });
}

void run().catch(() => parentPort?.postMessage({ ok: false }));
