import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { launchServerUpdate } from './auto-update-background';
import { discoverAutoUpdate } from './auto-update-download';
import { installedReleaseSource } from './auto-update-setting';

import type { ServerUpdateOperation, ServerUpdateStatus } from '@clowdy/protocol';

async function operation(serverDir: string): Promise<ServerUpdateOperation | null> {
    try {
        const result: ServerUpdateOperation = JSON.parse(await readFile(join(serverDir, 'server-update.json'), 'utf8'));
        if (result.status === 'running' && Date.now() - result.startedAt > 60_000) {
            let alive = false;
            if (result.updaterPid) {
                try {
                    const command = await readFile(`/proc/${result.updaterPid}/cmdline`, 'utf8');
                    const stat = await readFile(`/proc/${result.updaterPid}/stat`, 'utf8');
                    alive = command.split('\0').includes(result.id) && !/\) Z /.test(stat);
                } catch {
                    /* The installer has exited */
                }
            }
            if (!alive) {
                result.status = 'failed';
                result.finishedAt = Date.now();
                result.detail = 'The server updater stopped before reporting its result';
            }
        }
        return result;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
    }
}

export async function checkServerUpdate(): Promise<ServerUpdateStatus> {
    const serverDir = process.platform === 'linux' ? process.env.CLOWDY_SERVER_DIR : undefined;
    const source = serverDir && (await installedReleaseSource(serverDir));
    if (!serverDir || !source || (process.arch !== 'arm64' && process.arch !== 'x64'))
        return { supported: false, reason: 'This device is not a managed server installation' };
    const installedVersion = Number((await readFile(join(serverDir, 'current/VERSION'), 'utf8')).trim());
    const previous = await operation(serverDir);
    try {
        const candidate = await discoverAutoUpdate({
            source,
            arch: process.arch,
            installedVersion,
            skipThroughVersion: 0,
        });
        return { supported: true, installedVersion, availableVersion: candidate?.version ?? null, operation: previous };
    } catch {
        return {
            supported: true,
            installedVersion,
            availableVersion: null,
            operation: previous,
            discoveryError: 'Could not check server releases',
        };
    }
}

let launching = false;
export async function applyServerUpdate(version: number): Promise<ServerUpdateOperation | null> {
    if (launching) return null;
    launching = true;
    try {
        const status = await checkServerUpdate();
        if (!status.supported) throw new Error(status.reason);
        if (status.operation?.status === 'running') return null;
        if (status.availableVersion !== version) throw new Error('The selected server release is no longer available');
        const serverDir = process.env.CLOWDY_SERVER_DIR!;
        const result: ServerUpdateOperation = { id: randomUUID(), version, status: 'running', startedAt: Date.now() };
        const path = join(serverDir, 'server-update.json');
        const staging = `${path}.${result.id}`;
        await writeFile(staging, JSON.stringify(result), { mode: 0o600, flag: 'wx' });
        await rename(staging, path);
        try {
            const task = launchServerUpdate(serverDir, version, result.id);
            void task.exited
                .then(async code => {
                    if (code === 0) return;
                    const latest = await operation(serverDir);
                    if (latest?.id !== result.id || latest.status !== 'running') return;
                    latest.status = 'failed';
                    latest.finishedAt = Date.now();
                    const failedPath = `${path}.${randomUUID()}`;
                    await writeFile(failedPath, JSON.stringify(latest), { mode: 0o600 });
                    await rename(failedPath, path);
                })
                .catch(error => console.error('Could not record server update launch failure', error));
        } catch {
            result.status = 'failed';
            result.finishedAt = Date.now();
            await writeFile(path, JSON.stringify(result), { mode: 0o600 });
        }
        return result;
    } finally {
        launching = false;
    }
}
