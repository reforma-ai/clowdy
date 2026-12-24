import { readMemorySettings } from '../../db/appSettings';
import { BackendMemoryClient, backendLinkOf, workerStoreFor } from '../client';

import type { Database } from 'bun:sqlite';
import type { MemoryNoteSummary, MemoryScope } from '@clowdy/protocol';
import type { WorkerMembership } from './store';

/**
 * The execution a memory request names: the chat and run, and the chat's owner, for whom a worker reads and writes personal notes. The
 * owner is a user of `ownerBackendId`; a chat without one is the machine owner's.
 */
export interface MemoryExecution {
    chatId?: string;
    runId?: string;
    ownerUserId?: string;
    ownerBackendId?: string;
}

/** A scope this run can reach: its client and the key its last good index is cached under. */
export interface MemoryTarget {
    scope: MemoryScope;
    client: BackendMemoryClient;
    key: string;
}

/**
 * The memory scopes of a run in `projectId`, none when memory is off: the Space's notes when the project is linked to a backend Space, and the
 * user's personal notes. A member's chat reads its owner's notes on the owner's own backend. The machine owner's chat (no owner recorded)
 * reads them on the home the app named (`MemorySettings.personalBackendId`) when this daemon is paired with it, else on the backend of the
 * run's Space, where the backend takes the machine's owner: that is how a remote or enrolled machine, which no app tells the home, reaches
 * them. A store that cannot be read leaves that scope out: memory never fails a turn.
 */
export function memoryTargets(
    db: Database,
    dataDir: string,
    projectId: string,
    execution: MemoryExecution = {}
): MemoryTarget[] {
    const settings = readMemorySettings(db);
    if (!settings.enabled) return [];
    const targets: MemoryTarget[] = [];
    let spaceMembership: WorkerMembership | undefined;
    try {
        const link = backendLinkOf(dataDir, projectId);
        const membership = workerStoreFor(dataDir).linkOf(projectId)?.membership;
        if (link && membership) {
            spaceMembership = membership;
            targets.push({
                scope: 'space',
                client: BackendMemoryClient.space(link, execution),
                key: `space:${membership.backendId}:${link.spaceId}`,
            });
        }
    } catch {
        // No Space memory while the memberships cannot be read.
    }
    let home: WorkerMembership | undefined;
    try {
        const store = workerStoreFor(dataDir);
        if (execution.ownerUserId)
            home = execution.ownerBackendId ? (store.membership(execution.ownerBackendId) ?? undefined) : undefined;
        else
            home =
                (settings.personalBackendId ? store.membership(settings.personalBackendId) : null) ?? spaceMembership;
    } catch {
        // No personal memory while the memberships cannot be read.
    }
    if (home) {
        targets.push({
            scope: 'personal',
            client: BackendMemoryClient.personal(home, execution, workerStoreFor(dataDir), home.backendId),
            key: `personal:${home.backendId}:${execution.ownerUserId ?? ''}`,
        });
    }
    return targets;
}

/** The notes of each scope the prompt lists; a scope that could not be read and was never read before is absent. */
export type MemoryIndex = Partial<Record<MemoryScope, MemoryNoteSummary[]>>;

/** How long a turn start waits for an index before it takes the last good one. */
export const MEMORY_INDEX_TIMEOUT_MS = 1500;

/** How long a scope whose read failed is left alone: turn starts in that window take the last good index without a request. */
export const MEMORY_RETRY_AFTER_MS = 30_000;

const lastGood = new Map<string, Map<string, MemoryNoteSummary[]>>();
/** When each scope's last read failed, by data folder and target key. */
const failedAt = new Map<string, Map<string, number>>();

function failuresOf(dataDir: string): Map<string, number> {
    let failures = failedAt.get(dataDir);
    if (!failures) {
        failures = new Map();
        failedAt.set(dataDir, failures);
    }
    return failures;
}

function cacheOf(dataDir: string): Map<string, MemoryNoteSummary[]> {
    let cache = lastGood.get(dataDir);
    if (!cache) {
        cache = new Map();
        lastGood.set(dataDir, cache);
    }
    return cache;
}

/** Keeps `notes` as the last good index of a scope, so a later turn whose read fails still lists them. */
export function rememberMemoryIndex(dataDir: string, target: MemoryTarget, notes: MemoryNoteSummary[]): void {
    cacheOf(dataDir).set(target.key, notes);
    target.client.rememberIndex?.(notes);
    failuresOf(dataDir).delete(target.key);
}

/**
 * The index of every reachable scope, read at a turn start with a short timeout. A failed read (a backend down, slow, or without the memory
 * routes) takes the last good index of that scope, or leaves the scope out: it never fails or noticeably delays the turn. A scope whose read
 * failed is not asked again for `retryAfterMs`, so a backend that is down costs one timeout, not one per turn.
 */
export async function readMemoryIndex(
    dataDir: string,
    targets: readonly MemoryTarget[],
    timeoutMs = MEMORY_INDEX_TIMEOUT_MS,
    retryAfterMs = MEMORY_RETRY_AFTER_MS
): Promise<MemoryIndex> {
    const cache = cacheOf(dataDir);
    const failures = failuresOf(dataDir);
    const entries = await Promise.all(
        targets.map(async target => {
            const failed = failures.get(target.key);
            const resting = failed !== undefined && Date.now() - failed < retryAfterMs;
            try {
                if (resting) throw new Error('The scope failed recently');
                const { notes } = await target.client.list(timeoutMs);
                if (!Array.isArray(notes)) throw new Error('No notes in the answer');
                cache.set(target.key, notes);
                failures.delete(target.key);
                return [target.scope, notes] as const;
            } catch {
                if (!resting) failures.set(target.key, Date.now());
                const cached = target.client.cachedList?.()?.notes ?? cache.get(target.key);
                return cached ? ([target.scope, cached] as const) : undefined;
            }
        })
    );
    return Object.fromEntries(entries.filter(entry => entry !== undefined));
}

/** The last good index of every scope, without a request: for a fork, which builds its prompt without waiting for a backend. */
export function cachedMemoryIndex(dataDir: string, targets: readonly MemoryTarget[]): MemoryIndex {
    const cache = cacheOf(dataDir);
    return Object.fromEntries(
        targets.flatMap(target => {
            const cached = target.client.cachedList?.()?.notes ?? cache.get(target.key);
            return cached ? [[target.scope, cached] as const] : [];
        })
    );
}
