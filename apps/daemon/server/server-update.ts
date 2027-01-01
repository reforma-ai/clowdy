import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { launchServerUpdate } from './auto-update-background';
import { discoverAutoUpdate } from './auto-update-download';
import { installedReleaseSource } from './auto-update-setting';
import { updaterIsAlive } from './server-update-pending';

import type { ServerUpdateOperation, ServerUpdateStatus } from '@clowdy/protocol';

function outputPath(serverDir: string, id: string): string | undefined {
    if (/^[a-zA-Z0-9-]+$/.test(id)) return join(serverDir, `server-update-${id}.log`);
}

async function readOutput(serverDir: string, id: string): Promise<string | undefined> {
    const path = outputPath(serverDir, id);
    if (!path) return;
    try {
        const file = await open(path, 'r');
        try {
            const { size } = await file.stat();
            const tail = Buffer.alloc(Math.min(size, 8 * 1024));
            const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
            return tail.subarray(0, bytesRead).toString('utf8').trim() || undefined;
        } finally {
            await file.close();
        }
    } catch {
        // Older installations and updaters that have yet to start have no output.
    }
}

async function operation(serverDir: string): Promise<ServerUpdateOperation | null> {
    try {
        const result: ServerUpdateOperation = JSON.parse(await readFile(join(serverDir, 'server-update.json'), 'utf8'));
        if (result.status === 'running' && Date.now() - result.startedAt > 60_000) {
            const alive = updaterIsAlive(result);
            // The watchdog recovers durable preparation and waiting operations with the same identity.
            if (!alive && result.phase && result.phase !== 'activating') return result;
            if (!alive) {
                result.status = 'failed';
                result.phase = undefined;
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

export function discoveryErrorMessage(error: unknown): string {
    const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    let clean = raw.replace(/\s+/g, ' ').trim();
    if (!clean) return 'Could not check server releases';
    if (!/\.\s/.test(clean)) clean = clean.replace(/\.$/, '');
    const chars = Array.from(clean);
    return chars.length > 240 ? `${chars.slice(0, 239).join('')}…` : clean;
}

export async function checkServerUpdate(statusOnly = false): Promise<ServerUpdateStatus> {
    const serverDir = process.platform === 'linux' ? process.env.CLOWDY_SERVER_DIR : undefined;
    const source = serverDir && (await installedReleaseSource(serverDir));
    if (!serverDir || !source || (process.arch !== 'arm64' && process.arch !== 'x64'))
        return { supported: false, reason: 'This device is not a managed server installation' };
    const installedVersion = Number((await readFile(join(serverDir, 'current/VERSION'), 'utf8')).trim());
    const previous = await operation(serverDir);
    if (previous) previous.output = await readOutput(serverDir, previous.id);
    const status = { supported: true, installedVersion, operation: previous, canCheckOperation: true } as const;
    if (statusOnly) return { ...status, availableVersion: null };
    try {
        const candidate = await discoverAutoUpdate({
            source,
            arch: process.arch,
            installedVersion,
            skipThroughVersion: 0,
        });
        return { ...status, availableVersion: candidate?.version ?? null };
    } catch (error) {
        return {
            ...status,
            availableVersion: null,
            discoveryError: discoveryErrorMessage(error),
        };
    }
}

let launching = false;
export async function applyServerUpdate(version: number): Promise<ServerUpdateOperation | null> {
    if (launching) return null;
    launching = true;
    try {
        const serverDir = process.env.CLOWDY_SERVER_DIR;
        const source = serverDir && (await installedReleaseSource(serverDir));
        const status = await checkServerUpdate();
        if (!status.supported) throw new Error(status.reason);
        if (status.operation?.status === 'running') return null;
        if (status.availableVersion !== version) throw new Error('The selected server release is no longer available');
        if (!serverDir || !source) throw new Error('This device is not a managed server installation');
        const request = Bun.spawn(
            [
                join(serverDir, 'current/bin/clowdy-server'),
                'server-update-request',
                String(version),
                randomUUID(),
                String(status.installedVersion),
                source.channel ?? 'stable',
            ],
            {
                stdin: 'ignore',
                stdout: 'pipe',
                stderr: 'ignore',
                env: process.env,
            }
        );
        const [code, output] = await Promise.all([request.exited, new Response(request.stdout).text()]);
        if (code === 3) return null;
        if (code !== 0) throw new Error('The selected server release is no longer available');
        const result: ServerUpdateOperation = JSON.parse(output);
        const path = join(serverDir, 'server-update.json');
        const previousOutput = status.operation && outputPath(serverDir, status.operation.id);
        if (previousOutput) void rm(previousOutput, { force: true }).catch(() => {});
        try {
            const task = launchServerUpdate(serverDir, version, result.id);
            void task.exited
                .then(async code => {
                    if (code === 0) return;
                    const latest = await operation(serverDir);
                    if (latest?.id !== result.id || latest.status !== 'running') return;
                    if (latest.phase === 'preparing' || latest.phase === 'waiting-for-idle') return;
                    latest.status = 'failed';
                    latest.phase = undefined;
                    latest.finishedAt = Date.now();
                    latest.detail = 'The server updater exited before reporting its result';
                    const failedPath = `${path}.${randomUUID()}`;
                    await writeFile(failedPath, JSON.stringify(latest), { mode: 0o600 });
                    await rename(failedPath, path);
                })
                .catch(error => console.error('Could not record server update launch failure', error));
        } catch {
            result.status = 'failed';
            result.phase = undefined;
            result.finishedAt = Date.now();
            result.detail = 'Could not start the server updater';
            await writeFile(path, JSON.stringify(result), { mode: 0o600 });
        }
        return result;
    } finally {
        launching = false;
    }
}
