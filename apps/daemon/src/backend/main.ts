import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { acquireLock } from '../instance';
import { startBackend } from './server';
import { BackendStore } from './store';

const configuredDirectory = process.env.CLOWDY_BACKEND_DATA_DIR;
if (!configuredDirectory) throw new Error('CLOWDY_BACKEND_DATA_DIR is required');
const directory = resolve(configuredDirectory);
const releaseLock = acquireLock(directory);
let store: BackendStore | undefined;
let server: ReturnType<typeof startBackend> | undefined;
const endpoint = join(directory, 'endpoint.json');
try {
    store = new BackendStore(directory);
    store.bootstrap(bootstrap => {
        // This runs inside the bootstrap transaction: a failed file write rolls it back.
        const path = join(directory, 'local-credentials.json');
        const temporary = `${path}.${process.pid}.tmp`;
        try {
            writeFileSync(temporary, JSON.stringify(bootstrap), { mode: 0o600, flag: 'wx' });
            const fd = openSync(temporary, 'r');
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(temporary, path);
        } finally {
            rmSync(temporary, { force: true });
        }
    });
    const port = Number(process.env.CLOWDY_BACKEND_PORT ?? 0);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid backend port');
    server = startBackend(store, port);
    writeFileSync(endpoint, JSON.stringify({ backendId: store.backendId, port: server.port, pid: process.pid }), {
        mode: 0o600,
    });
    console.log(JSON.stringify({ backendId: store.backendId, port: server.port }));
} catch (error) {
    server?.stop(true);
    store?.close();
    releaseLock();
    throw error;
}
for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
        server?.stop(true);
        store?.close();
        rmSync(endpoint, { force: true });
        releaseLock();
        process.exit(0);
    });
