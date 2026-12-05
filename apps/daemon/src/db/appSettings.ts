import { randomUUID } from 'node:crypto';
import {
    type ArchiveRetention,
    archiveRetentionSchema,
    branchPrefixOf,
    branchPrefixProblem,
    DEFAULT_ARCHIVE_RETENTION,
    delegationSettingsSchema,
    parseArchiveRetention,
} from '@clowdy/protocol';

import { conflict, invalid } from '../errors';

import type { Database } from 'bun:sqlite';

const ATTRIBUTION_CONFLICT = 'Pull request attribution preferences conflict; resolve this in Source Control settings';

export function readBrowserSiteAccess(db: Database): import('@clowdy/protocol').BrowserSiteAccess {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'browserSiteAccess'")
        .get()?.value;
    if (value === undefined || value === 'ask') return 'ask';
    if (value === 'allow') return 'allow';
    throw invalid('Browser settings could not be read');
}

/** A read fences any older request that has not yet committed. */
export function readBrowserSettings(db: Database): import('@clowdy/protocol').BrowserSettings {
    return db.transaction(() => {
        const siteAccess = readBrowserSiteAccess(db);
        const revision = randomUUID();
        db.query(
            "INSERT INTO app_settings (key, value) VALUES ('browserSiteAccessRevision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).run(revision);
        return { siteAccess, revision };
    })();
}

export function writeBrowserSiteAccess(
    db: Database,
    value: import('@clowdy/protocol').BrowserSiteAccess,
    revision: string
): import('@clowdy/protocol').BrowserSettings {
    return db.transaction(() => {
        const current = db
            .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'browserSiteAccessRevision'")
            .get()?.value;
        if (current !== revision) throw conflict('Browser settings changed, reload and try again');
        db.query(
            "INSERT INTO app_settings (key, value) VALUES ('browserSiteAccess', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).run(value);
        const next = randomUUID();
        db.query("UPDATE app_settings SET value = ? WHERE key = 'browserSiteAccessRevision'").run(next);
        return { siteAccess: value, revision: next };
    })();
}

/** The daemon is the authority for all devices and agent sessions connected to it. */
export function readPullRequestAttribution(db: Database): boolean {
    const conflictRow = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'pullRequestAttributionConflict'")
        .get();
    if (conflictRow) throw conflict(ATTRIBUTION_CONFLICT);
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'pullRequestAttribution'")
        .get()?.value;
    if (value === undefined) return true;
    if (value !== 'true' && value !== 'false') throw invalid('Pull request attribution could not be read');
    return value === 'true';
}

export function writePullRequestAttribution(db: Database, enabled: boolean, migrate = false): boolean {
    // One transaction: a crash must not clear a conflict without storing the choice, or store the flag and then roll it back.
    const blocked = db.transaction(() => {
        if (migrate && !enabled) {
            const existing = db
                .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'pullRequestAttribution'")
                .get();
            if (existing?.value === 'true') {
                db.query(
                    "INSERT OR IGNORE INTO app_settings (key, value) VALUES ('pullRequestAttributionConflict', 'true')"
                ).run();
                return true;
            }
        }
        if (!migrate) db.query("DELETE FROM app_settings WHERE key = 'pullRequestAttributionConflict'").run();
        db.query(
            migrate
                ? "INSERT INTO app_settings (key, value) VALUES ('pullRequestAttribution', ?) ON CONFLICT(key) DO NOTHING"
                : "INSERT INTO app_settings (key, value) VALUES ('pullRequestAttribution', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).run(String(enabled));
        return false;
    })();
    if (blocked) throw conflict(ATTRIBUTION_CONFLICT);
    return readPullRequestAttribution(db);
}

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

/**
 * When archived chats are deleted for good. The key is absent until the person chooses: that is `DEFAULT_ARCHIVE_RETENTION` (30 days), so an install that never
 * opened the setting deletes. `never` is a value of its own, stored as text (`never`, `7`), which is how it differs from nothing stored.
 */
export function readArchiveRetention(db: Database): ArchiveRetention {
    const raw = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'archiveRetention'")
        .get()?.value;
    if (raw === undefined) return DEFAULT_ARCHIVE_RETENTION;
    const value = parseArchiveRetention(raw);
    if (value === undefined) throw new Error('Archive retention could not be read');
    return value;
}

export function writeArchiveRetention(db: Database, value: unknown): ArchiveRetention {
    const parsed = archiveRetentionSchema.safeParse(value);
    if (!parsed.success) throw invalid('Archive retention is none of never, 3, 7, 10, 14 and 30 days');
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('archiveRetention', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(parsed.data));
    return parsed.data;
}

/** Set when a sweep deleted chats: their events stay in the log until a pass over it has removed them (`purgeOrphanEvents`), which a restart may interrupt. */
export function eventsNeedPurge(db: Database): boolean {
    return db.query("SELECT 1 FROM app_settings WHERE key = 'archiveRetentionEventsDirty'").get() !== null;
}

export function setEventsNeedPurge(db: Database, needed: boolean): void {
    if (needed) {
        db.query("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('archiveRetentionEventsDirty', '1')").run();
    } else {
        db.query("DELETE FROM app_settings WHERE key = 'archiveRetentionEventsDirty'").run();
    }
}
