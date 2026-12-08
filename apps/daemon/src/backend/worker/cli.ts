import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { daemonDataDir } from '@clowdy/protocol';

import { pairWithBackend } from './pair';
import { WorkerStore } from './store';

/**
 * The machine side of pairing, run on the worker's host. Works on the daemon's data folder (`CLOWDY_DATA_DIR` or the default);
 * a running daemon picks up a change within seconds.
 *
 *   pair <url> <code> [name] [--ca <pem file>]
 *   memberships
 *   leave <backendId>
 *   link <projectId> <backendId> <spaceId>
 *   unlink <projectId>
 *   map-folder <backendId> <spaceId> <folderId> <absolute path>   (an existing checkout stands for a Space folder)
 */
const store = new WorkerStore(daemonDataDir({ platform: process.platform, home: homedir(), env: process.env }));
const args = process.argv.slice(2);
const caIndex = args.indexOf('--ca');
const ca = caIndex >= 0 ? readFileSync(args.splice(caIndex, 2)[1], 'utf8') : undefined;
const [command, ...rest] = args;
try {
    switch (command) {
        case 'pair':
            console.log(
                JSON.stringify(await pairWithBackend(store, { url: rest[0], code: rest[1], name: rest[2], ca }))
            );
            break;
        case 'memberships':
            // Credentials stay in the store: the list shows where this machine belongs, not how it signs in.
            console.log(
                JSON.stringify(
                    store
                        .memberships()
                        .map(({ backendId, url, machineId }) => ({ backendId, url, machineId, key: store.machineKey }))
                )
            );
            break;
        case 'leave':
            store.removeMembership(rest[0]);
            break;
        case 'link':
            store.link(rest[0], rest[1], rest[2]);
            break;
        case 'unlink':
            store.unlink(rest[0]);
            break;
        case 'map-folder':
            if (!rest[3] || !isAbsolute(rest[3]))
                throw new Error('Expected map-folder <backend> <space> <folder> <absolute path>');
            store.mapFolder(rest[0], rest[1], rest[2], rest[3]);
            break;
        default:
            throw new Error(
                'Expected pair <url> <code> [name] [--ca <pem>], memberships, leave <backend>, link <project> <backend> <space>, unlink <project>, map-folder <backend> <space> <folder> <path>'
            );
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
} finally {
    store.close();
}
