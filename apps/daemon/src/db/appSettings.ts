import { branchPrefixOf, branchPrefixProblem, delegationSettingsSchema } from '@clowdy/protocol';

import { invalid } from '../errors';

import type { Database } from 'bun:sqlite';

export function readBranchPrefix(db: Database): string | undefined {
    return db.query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'branchPrefix'").get()?.value;
}

export function writeBranchPrefix(db: Database, text: string): string {
    const problem = branchPrefixProblem(text);
    if (problem) throw invalid(problem);
    const prefix = branchPrefixOf(text);
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('branchPrefix', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(prefix);
    return prefix;
}

/** Global role choices; missing settings retain the historical launch behavior. */
export function readDelegation(db: Database) {
    const raw = db.query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'delegation'").get()?.value;
    if (!raw) return {};
    try {
        return delegationSettingsSchema.parse(JSON.parse(raw));
    } catch {
        throw new Error('Delegation settings could not be read');
    }
}

export function writeDelegation(db: Database, settings: import('@clowdy/protocol').DelegationSettings) {
    const value = delegationSettingsSchema.parse(settings);
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('delegation', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify(value));
    return value;
}

/** Limits are separate from role choices so changing one setting does not overwrite another. */
export type ThreadLimitKey = 'maxThreadDepth' | 'maxActiveThreads' | 'maxThreads';

export function readThreadLimits(db: Database, config: Pick<import('../config').Config, ThreadLimitKey>) {
    const limits = {
        maxThreadDepth: config.maxThreadDepth,
        maxActiveThreads: config.maxActiveThreads,
        maxThreads: config.maxThreads,
    };
    for (const key of ['maxThreadDepth', 'maxActiveThreads', 'maxThreads'] as const) {
        const raw = db
            .query<{ value: string }, [string]>('SELECT value FROM app_settings WHERE key = ?')
            .get(`threadLimit.${key}`)?.value;
        if (raw !== undefined) {
            const value = Number(raw);
            if (!Number.isSafeInteger(value) || value < 1) throw new Error('Thread limit could not be read');
            limits[key] = value;
        }
    }
    return limits;
}

export function writeThreadLimit(db: Database, key: ThreadLimitKey, value: number) {
    db.query(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(`threadLimit.${key}`, String(value));
    return value;
}
