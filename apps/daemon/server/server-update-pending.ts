import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { ServerUpdateOperation } from '@clowdy/protocol';

export const MAX_UPDATE_ATTEMPTS = 5;

/** Private updater journal. The archive stays at one fixed path until the operation ends. */
export interface PendingServerUpdate {
    id: string;
    version: number;
    automatic: boolean;
    installedVersion: number;
    channel: 'stable' | 'dev';
    attempts: number;
    startedAt: number;
    recoveryAttempts?: number;
    lastRecoveryAt?: number;
    protocol?: number;
}

export function writeUpdateJson(path: string, value: unknown): void {
    const temporary = `${path}.${randomUUID()}`;
    try {
        writeFileSync(temporary, `${JSON.stringify(value)}\n`, { flag: 'wx', mode: 0o600 });
        renameSync(temporary, path);
    } finally {
        rmSync(temporary, { force: true });
    }
}

export function readPendingUpdate(serverDir: string): PendingServerUpdate | undefined {
    const path = join(serverDir, 'server-update-pending.json');
    if (!existsSync(path)) return;
    const pending = JSON.parse(readFileSync(path, 'utf8')) as PendingServerUpdate;
    if (
        !/^[a-zA-Z0-9-]+$/.test(pending.id) ||
        !Number.isSafeInteger(pending.version) ||
        pending.version <= 0 ||
        !Number.isSafeInteger(pending.installedVersion) ||
        pending.installedVersion <= 0 ||
        typeof pending.automatic !== 'boolean' ||
        !['stable', 'dev'].includes(pending.channel) ||
        !Number.isSafeInteger(pending.startedAt) ||
        pending.startedAt <= 0 ||
        !Number.isSafeInteger(pending.attempts) ||
        pending.attempts < 0 ||
        (pending.recoveryAttempts !== undefined &&
            (!Number.isSafeInteger(pending.recoveryAttempts) || pending.recoveryAttempts < 0)) ||
        (pending.lastRecoveryAt !== undefined &&
            (!Number.isSafeInteger(pending.lastRecoveryAt) || pending.lastRecoveryAt <= 0)) ||
        (pending.protocol !== undefined && (!Number.isSafeInteger(pending.protocol) || pending.protocol <= 0))
    )
        throw new Error('Invalid pending server update');
    return pending;
}

export function writePendingUpdate(serverDir: string, pending: PendingServerUpdate): void {
    writeUpdateJson(join(serverDir, 'server-update-pending.json'), pending);
}

export function readUpdateOperation(serverDir: string): ServerUpdateOperation | undefined {
    const path = join(serverDir, 'server-update.json');
    const previous: ServerUpdateOperation | undefined = existsSync(path)
        ? JSON.parse(readFileSync(path, 'utf8'))
        : undefined;
    const pending = readPendingUpdate(serverDir);
    // Acceptance writes the journal first. Repair a crash between those two atomic writes using its original identity/time.
    if (pending && previous?.id !== pending.id && previous?.status !== 'running') {
        const operation: ServerUpdateOperation = {
            id: pending.id,
            version: pending.version,
            startedAt: pending.startedAt,
            status: 'running',
            phase: pending.protocol ? 'waiting-for-idle' : 'preparing',
        };
        writeUpdateJson(path, operation);
        return operation;
    }
    return previous;
}

export function finishPendingUpdate(serverDir: string): void {
    rmSync(join(serverDir, 'server-update-pending.json'), { force: true });
    rmSync(join(serverDir, '.server-update-package'), { force: true, recursive: true });
}

/** Match the process command as well as its PID. An exited or reused PID cannot hold an operation forever. */
export function updaterIsAlive(operation: ServerUpdateOperation): boolean {
    if (!operation.updaterPid) return false;
    try {
        const command = readFileSync(`/proc/${operation.updaterPid}/cmdline`, 'utf8').split('\0');
        const matches =
            command.includes(operation.id) ||
            (operation.id.startsWith('auto-') &&
                command.includes('auto-update') &&
                command.includes('check') &&
                command.some(word => word.endsWith('/clowdy-server')));
        return matches && !/\) Z /.test(readFileSync(`/proc/${operation.updaterPid}/stat`, 'utf8'));
    } catch {
        return false;
    }
}
