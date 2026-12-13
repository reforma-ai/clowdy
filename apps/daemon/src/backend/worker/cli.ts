import { readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { DEFAULT_CLOUD_BACKEND_URL, daemonDataDir } from '@clowdy/protocol';

import { pairWithBackend } from './pair';
import { setupRemoteAccess } from './remoteSetup';
import { WorkerStore } from './store';

import type { EventEmitter } from 'node:events';

/**
 * The machine side of pairing, run on the worker's host. Works on the daemon's data folder (`CLOWDY_DATA_DIR` or the default);
 * a running daemon picks up a change within seconds.
 *
 *   remote [--url <url>] [--name <name>] [--ca <pem file>] [--json]
 *   pair <url> <code> [name] [--ca <pem file>] [--json]
 *   memberships [--json]
 *   leave <backendId>
 *   link <projectId> <backendId> <spaceId>
 *   unlink <projectId>
 *   map-folder <backendId> <spaceId> <folderId> <absolute path>   (an existing checkout stands for a Space folder)
 */
const USAGE =
    'Expected remote [--url <url>] [--name <name>] [--ca <pem>] [--json], pair <url> <code> [name] [--ca <pem>] [--json], memberships [--json], leave <backend>, link <project> <backend> <space>, unlink <project>, map-folder <backend> <space> <folder> <path>';

function takeFlag(args: string[], flag: string): boolean {
    const index = args.indexOf(flag);
    if (index < 0) return false;
    args.splice(index, 1);
    return true;
}

function takeOption(args: string[], flag: string): string | undefined {
    const index = args.indexOf(flag);
    if (index < 0) return undefined;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    args.splice(index, 2);
    return value;
}

const store = new WorkerStore(daemonDataDir({ platform: process.platform, home: homedir(), env: process.env }));
const args = process.argv.slice(2);
try {
    const caPath = takeOption(args, '--ca');
    const ca = caPath ? readFileSync(caPath, 'utf8') : undefined;
    const urlOption = takeOption(args, '--url');
    const nameOption = takeOption(args, '--name');
    const jsonOutput = takeFlag(args, '--json');
    const [command, ...rest] = args;
    switch (command) {
        case 'remote': {
            if (rest.length > 0) throw new Error(`remote: unexpected argument ${rest[0]}`);
            const targetUrl = urlOption ?? DEFAULT_CLOUD_BACKEND_URL;
            const targetName = nameOption ?? hostname();
            const controller = new AbortController();
            const cancel = () => controller.abort();
            process.on('SIGINT', cancel);
            process.on('SIGTERM', cancel);
            try {
                const result = await setupRemoteAccess(store, {
                    url: targetUrl,
                    name: nameOption,
                    ca,
                    signal: controller.signal,
                    onPrompt: ({ consentUrl, verificationCode }) => {
                        if (jsonOutput) return;
                        console.log(`Open this link in your browser to authorize ${targetName}:\n\n  ${consentUrl}\n`);
                        console.log(`Verification code: ${verificationCode}\n`);
                        console.log('Waiting for browser approval (press Ctrl+C to cancel)...');
                    },
                });
                if (jsonOutput) console.log(JSON.stringify(result));
                else {
                    const minutes = Math.max(1, Math.ceil((result.expiresAt - Date.now()) / 60_000));
                    console.log(`\nRemote access is enabled for ${result.machine.name}`);
                    console.log(`\nPairing code: ${result.code}`);
                    console.log(`Expires in ${minutes} minute${minutes === 1 ? '' : 's'}`);
                    console.log('\nEnter this code in Clowdy -> Connect machine -> Pairing code');
                }
            } finally {
                (process as EventEmitter).removeListener('SIGINT', cancel);
                (process as EventEmitter).removeListener('SIGTERM', cancel);
            }
            break;
        }
        case 'pair': {
            const result = await pairWithBackend(store, { url: rest[0], code: rest[1], name: rest[2], ca });
            if (jsonOutput) console.log(JSON.stringify(result));
            else console.log(`Paired ${result.machine.name} with ${rest[0]}`);
            break;
        }
        case 'memberships': {
            // Credentials stay in the store: the list shows where this machine belongs, not how it signs in.
            const list = store
                .memberships()
                .map(({ backendId, url, machineId }) => ({ backendId, url, machineId, key: store.machineKey }));
            if (jsonOutput) console.log(JSON.stringify(list));
            else if (list.length === 0) console.log('Not paired with any backend');
            else {
                for (const item of list) {
                    console.log(`${item.url} (${item.backendId}, machine ${item.machineId})`);
                }
            }
            break;
        }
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
            throw new Error(USAGE);
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
} finally {
    store.close();
}
