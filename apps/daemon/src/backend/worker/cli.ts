import { readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { isAbsolute } from 'node:path';
import { daemonDataDir } from '@clowdy/protocol';

import { BackendPhysicalClientTrust } from '../client';
import { parseWorkerCliArgs } from './cliArgs';
import { pairWithBackend } from './pair';
import { setupRemoteAccess } from './remoteSetup';
import { WorkerStore } from './store';

import type { EventEmitter } from 'node:events';

/**
 * The machine side of pairing, run on the worker's host. Works on the daemon's data folder (`CLOWDY_DATA_DIR` or the default);
 * a running daemon picks up a change within seconds.
 *
 *   pair [--code <code>] [--url <url>] [--name <name>] [--ca <pem file>] [--json]
 *   remote [--url <url>] [--name <name>] [--ca <pem file>] [--json]
 *   memberships [--json]
 *   client-trust <backendId> [requestId]
 *   leave <backendId>
 *   link <projectId> <backendId> <spaceId>
 *   map-folder <backendId> <spaceId> <folderId> <absolute path>   (an existing checkout stands for a Space folder)
 */
const store = new WorkerStore(daemonDataDir({ platform: process.platform, home: homedir(), env: process.env }));
try {
    const parsed = parseWorkerCliArgs(process.argv.slice(2));
    switch (parsed.command) {
        case 'pair-interactive': {
            const ca = parsed.caPath ? readFileSync(parsed.caPath, 'utf8') : undefined;
            const targetName = parsed.name ?? hostname();
            const controller = new AbortController();
            const cancel = () => controller.abort();
            process.on('SIGINT', cancel);
            process.on('SIGTERM', cancel);
            try {
                const result = await setupRemoteAccess(store, {
                    url: parsed.url,
                    name: parsed.name,
                    ca,
                    signal: controller.signal,
                    onPrompt: ({ consentUrl, verificationCode }) => {
                        if (parsed.json) return;
                        console.log(`Open this link in your browser to authorize ${targetName}:\n\n  ${consentUrl}\n`);
                        console.log(`Verification code: ${verificationCode}\n`);
                        console.log('Waiting for browser approval (press Ctrl+C to cancel)...');
                    },
                });
                if (parsed.json) console.log(JSON.stringify(result));
                else {
                    console.log(`\nRemote access is enabled for ${result.machine.name}`);
                    if (result.code && result.expiresAt) {
                        const minutes = Math.max(1, Math.ceil((result.expiresAt - Date.now()) / 60_000));
                        console.log(`\nPairing code: ${result.code}`);
                        console.log(`Expires in ${minutes} minute${minutes === 1 ? '' : 's'}`);
                        console.log('\nEnter this code in Clowdy -> Settings -> Cloud & Devices -> Connect device');
                    } else {
                        console.log(
                            `\nTo confirm the first client, run clowdy-server machine client-trust ${result.backendId}`
                        );
                    }
                }
            } finally {
                (process as EventEmitter).removeListener('SIGINT', cancel);
                (process as EventEmitter).removeListener('SIGTERM', cancel);
            }
            break;
        }
        case 'pair-code': {
            const ca = parsed.caPath ? readFileSync(parsed.caPath, 'utf8') : undefined;
            const result = await pairWithBackend(store, {
                url: parsed.url,
                code: parsed.code,
                name: parsed.name,
                ca,
                remoteAccess: parsed.remoteAccess,
            });
            if (parsed.json) console.log(JSON.stringify(result));
            else {
                console.log(`Paired ${result.machine.name} with ${parsed.url}`);
                if (parsed.remoteAccess)
                    console.log(
                        `\nTo confirm the first client, run clowdy-server machine client-trust ${result.backendId}`
                    );
            }
            break;
        }
        case 'memberships': {
            // Credentials stay in the store: the list shows where this machine belongs, not how it signs in.
            const list = store
                .memberships()
                .map(({ backendId, url, machineId }) => ({ backendId, url, machineId, key: store.machineKey }));
            if (parsed.json) console.log(JSON.stringify(list));
            else if (list.length === 0) console.log('Not paired with any backend');
            else {
                for (const item of list) {
                    console.log(`${item.url} (${item.backendId}, machine ${item.machineId})`);
                }
            }
            break;
        }
        case 'client-trust': {
            const trust = new BackendPhysicalClientTrust(store, parsed.backendId);
            if (parsed.requestId) {
                const { code, expiresAt } = await trust.showCode(parsed.requestId);
                console.log(`Confirmation code: ${code}`);
                console.log(`Expires at ${new Date(expiresAt).toISOString()}`);
            } else {
                const { requests } = await trust.list();
                if (!requests.length) console.log('No pending client confirmation requests');
                for (const { id, name } of requests) console.log(`${id}\t${JSON.stringify(name)}`);
            }
            break;
        }
        case 'leave':
            store.removeMembership(parsed.backendId);
            break;
        case 'link':
            store.link(parsed.projectId, parsed.backendId, parsed.spaceId);
            break;
        case 'map-folder':
            if (!parsed.path || !isAbsolute(parsed.path))
                throw new Error('Expected map-folder <backend> <space> <folder> <absolute path>');
            store.mapFolder(parsed.backendId, parsed.spaceId, parsed.folderId, parsed.path);
            break;
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
} finally {
    store.close();
}
