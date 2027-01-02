import { randomUUID } from 'node:crypto';
import {
    type ArchiveRetention,
    type AutopilotLevelProfiles,
    archiveRetentionSchema,
    autopilotLevelProfilesSchema,
    branchPrefixOf,
    branchPrefixProblem,
    DEFAULT_ARCHIVE_RETENTION,
    DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
    DEFAULT_WORKTREE_CLEANUP_DELAY,
    delegationProfiles,
    delegationSettingsSchema,
    type GitAutoUpdateInterval,
    type GitSmartModeSettings,
    gitAutoUpdateIntervalSchema,
    mergeContext,
    mergeContextPolicy,
    mergeToolDeny,
    normalizeAutopilotProfiles,
    parseArchiveRetention,
    type WorktreeCleanupDelay,
    worktreeCleanupDelaySchema,
} from '@clowdy/protocol';

import { conflict, invalid } from '../errors';

import type { Database } from 'bun:sqlite';
import type {
    ContextPolicyRecord,
    ContextRecord,
    MemorySettings,
    RunConcurrency,
    ToolDenyRecord,
} from '@clowdy/protocol';

const ATTRIBUTION_CONFLICT = 'PR attribution preferences conflict; resolve this in Source Control settings';

export function readBrowserSiteAccess(db: Database): import('@clowdy/protocol').BrowserSiteAccess {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'browserSiteAccess'")
        .get()?.value;
    if (value === undefined || value === 'ask') return 'ask';
    if (value === 'allow') return 'allow';
    throw invalid('Browser settings could not be read');
}

/** The switch of Settings → Browser: on until the user turns it off. */
export function readBrowserEnabled(db: Database): boolean {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'browserEnabled'")
        .get()?.value;
    if (value === undefined || value === 'true') return true;
    if (value === 'false') return false;
    throw invalid('Browser settings could not be read');
}

/** A read fences any older request that has not yet committed. */
export function readBrowserSettings(db: Database): import('@clowdy/protocol').BrowserSettings {
    return db.transaction(() => {
        const siteAccess = readBrowserSiteAccess(db);
        const enabled = readBrowserEnabled(db);
        const revision = randomUUID();
        db.query(
            "INSERT INTO app_settings (key, value) VALUES ('browserSiteAccessRevision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
        ).run(revision);
        return { siteAccess, enabled, revision };
    })();
}

/** Stores the given fields and leaves the others as they are; the revision must be the one the caller read last. */
export function writeBrowserSettings(
    db: Database,
    update: Pick<import('@clowdy/protocol').BrowserSettingsUpdate, 'siteAccess' | 'enabled'>,
    revision: string
): import('@clowdy/protocol').BrowserSettings {
    return db.transaction(() => {
        const current = db
            .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'browserSiteAccessRevision'")
            .get()?.value;
        if (current !== revision) throw conflict('Browser settings changed, reload and try again');
        if (update.siteAccess !== undefined)
            db.query(
                "INSERT INTO app_settings (key, value) VALUES ('browserSiteAccess', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            ).run(update.siteAccess);
        if (update.enabled !== undefined)
            db.query(
                "INSERT INTO app_settings (key, value) VALUES ('browserEnabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
            ).run(String(update.enabled));
        const next = randomUUID();
        db.query("UPDATE app_settings SET value = ? WHERE key = 'browserSiteAccessRevision'").run(next);
        return { siteAccess: readBrowserSiteAccess(db), enabled: readBrowserEnabled(db), revision: next };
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
    if (value !== 'true' && value !== 'false') throw invalid('PR attribution could not be read');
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

/** Whether commits and branch actions sync with origin automatically by default (`true` until changed). */
export function readGitAutoSync(db: Database): boolean {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'gitAutoSync'")
        .get()?.value;
    if (value === undefined) return true;
    if (value !== 'true' && value !== 'false') throw invalid('Git auto-sync setting could not be read');
    return value === 'true';
}

export function writeGitAutoSync(db: Database, enabled: boolean, migrate = false): boolean {
    db.query(
        migrate
            ? "INSERT INTO app_settings (key, value) VALUES ('gitAutoSync', ?) ON CONFLICT(key) DO NOTHING"
            : "INSERT INTO app_settings (key, value) VALUES ('gitAutoSync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(enabled));
    return readGitAutoSync(db);
}

/** Whether Smart mode is enabled by default (`true` until changed). */
export function readGitSmartMode(db: Database): boolean {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'gitSmartMode'")
        .get()?.value;
    if (value === undefined) return true;
    if (value !== 'true' && value !== 'false') throw invalid('Git smart mode setting could not be read');
    return value === 'true';
}

export function writeGitSmartMode(db: Database, enabled: boolean, migrate = false): boolean {
    db.query(
        migrate
            ? "INSERT INTO app_settings (key, value) VALUES ('gitSmartMode', ?) ON CONFLICT(key) DO NOTHING"
            : "INSERT INTO app_settings (key, value) VALUES ('gitSmartMode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(enabled));
    return readGitSmartMode(db);
}

/** How often background auto-updates run (`DEFAULT_GIT_AUTO_UPDATE_INTERVAL` until changed). */
export function readGitAutoUpdateInterval(db: Database): GitAutoUpdateInterval {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'gitAutoUpdateInterval'")
        .get()?.value;
    if (value === undefined) return DEFAULT_GIT_AUTO_UPDATE_INTERVAL;
    const parsed = gitAutoUpdateIntervalSchema.safeParse(value);
    if (!parsed.success) throw invalid('Git auto-update interval setting could not be read');
    return parsed.data;
}

export function writeGitAutoUpdateInterval(
    db: Database,
    interval: GitAutoUpdateInterval,
    migrate = false
): GitAutoUpdateInterval {
    const parsed = gitAutoUpdateIntervalSchema.safeParse(interval);
    if (!parsed.success) throw invalid('Git auto-update interval is not valid');
    db.query(
        migrate
            ? "INSERT INTO app_settings (key, value) VALUES ('gitAutoUpdateInterval', ?) ON CONFLICT(key) DO NOTHING"
            : "INSERT INTO app_settings (key, value) VALUES ('gitAutoUpdateInterval', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(parsed.data);
    return readGitAutoUpdateInterval(db);
}

export function readGitSmartModeSettings(db: Database): GitSmartModeSettings {
    return {
        enabled: readGitSmartMode(db),
        autoUpdateInterval: readGitAutoUpdateInterval(db),
    };
}

export function readWorktreeStart(db: Database): import('@clowdy/protocol').WorktreeStart {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'worktreeStart'")
        .get()?.value;
    return value === 'base' ? 'base' : 'checkout';
}

export function writeWorktreeStart(db: Database, value: import('@clowdy/protocol').WorktreeStart) {
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('worktreeStart', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(value);
    return value;
}

/** How long an idle integrated worktree waits before automatic background cleanup reclaims it (`DEFAULT_WORKTREE_CLEANUP_DELAY` until changed). */
export function readWorktreeCleanupDelay(db: Database): WorktreeCleanupDelay {
    const value = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'worktreeCleanupDelay'")
        .get()?.value;
    if (value === undefined) return DEFAULT_WORKTREE_CLEANUP_DELAY;
    const parsed = worktreeCleanupDelaySchema.safeParse(value);
    if (!parsed.success) throw invalid('Worktree cleanup delay setting could not be read');
    return parsed.data;
}

export function writeWorktreeCleanupDelay(db: Database, delay: WorktreeCleanupDelay): WorktreeCleanupDelay {
    const parsed = worktreeCleanupDelaySchema.safeParse(delay);
    if (!parsed.success) throw invalid('Worktree cleanup delay is not valid');
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('worktreeCleanupDelay', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(parsed.data);
    return readWorktreeCleanupDelay(db);
}

/** Whether agents may work on this computer: on until the app switches it off (`settings.setLocalWork`). */
export function readLocalWork(db: Database): boolean {
    return (
        db.query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'localWork'").get()?.value !==
        'false'
    );
}

export function writeLocalWork(db: Database, enabled: boolean): boolean {
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('localWork', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(enabled));
    return enabled;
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

/**
 * Agent memory on this daemon (`app_settings` key `memory`, JSON): on until the app turns it off, and no personal home until the app names
 * the backend membership that holds the user's personal notes. A damaged value reads as the default, so memory never fails a turn.
 */
export function readMemorySettings(db: Database): MemorySettings {
    const value = db.query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'memory'").get()?.value;
    let parsed: unknown;
    try {
        parsed = value === undefined ? undefined : JSON.parse(value);
    } catch {
        parsed = undefined;
    }
    const record = parsed && typeof parsed === 'object' ? (parsed as Partial<MemorySettings>) : {};
    return {
        enabled: typeof record.enabled === 'boolean' ? record.enabled : true,
        personalBackendId:
            typeof record.personalBackendId === 'string' && record.personalBackendId ? record.personalBackendId : null,
    };
}

/** Stores the given fields and keeps the others; answers the whole setting. */
export function writeMemorySettings(db: Database, update: Partial<MemorySettings>): MemorySettings {
    const current = readMemorySettings(db);
    const next: MemorySettings = {
        enabled: update.enabled ?? current.enabled,
        personalBackendId:
            update.personalBackendId === undefined ? current.personalBackendId : update.personalBackendId,
    };
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('memory', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify(next));
    return next;
}

/** Per-level Autopilot profiles (`off`, `safe`, `full`) shared across clients and daemon-started chats. */
export function readAutopilotProfiles(db: Database): Partial<AutopilotLevelProfiles> {
    const raw = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'autopilotProfiles'")
        .get()?.value;
    if (!raw) return {};
    try {
        const parsed = autopilotLevelProfilesSchema.safeParse(JSON.parse(raw));
        return parsed.success ? normalizeAutopilotProfiles(parsed.data) : {};
    } catch {
        return {};
    }
}

export function writeAutopilotProfiles(
    db: Database,
    profiles: Partial<AutopilotLevelProfiles>
): Partial<AutopilotLevelProfiles> {
    const parsed = autopilotLevelProfilesSchema.parse(profiles);
    const normalized = normalizeAutopilotProfiles(parsed);
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('autopilotProfiles', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(JSON.stringify(normalized));
    return normalized;
}

/** Global role choices; missing settings retain the historical launch behavior. */
export function readDelegation(db: Database) {
    const raw = db.query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'delegation'").get()?.value;
    if (!raw) return {};
    try {
        const settings = JSON.parse(raw);
        for (const role of ['default', 'research', 'code', 'review']) {
            const choice = settings[role];
            if (choice && !Array.isArray(choice)) {
                if (choice.kind === 'model') settings[role] = [choice];
                else if (choice.kind === 'inherit' || choice.kind === 'default') settings[role] = [];
            }
        }
        return delegationSettingsSchema.parse(settings);
    } catch {
        throw new Error('Delegation settings could not be read');
    }
}

/** Whether agents may start Clowdy workflows: on unless the person turned it off. Unreadable settings leave it on, so a bad row never stops a run. */
export function readClowdyWorkflowsEnabled(db: Database): boolean {
    try {
        return readDelegation(db).clowdyWorkflows !== false;
    } catch {
        return true;
    }
}

/** The role catalog shown to agents: names and descriptions only. Unreadable settings leave the built-in roles, so a bad row never stops a run. */
export function readRoleCatalog(db: Database) {
    let settings: import('@clowdy/protocol').DelegationSettings = {};
    try {
        settings = readDelegation(db);
    } catch {}
    return delegationProfiles(settings).map(({ id, label, description }) => ({ id, label, description }));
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

/** Settings stored on this device take precedence over its startup configuration. */
export function readRunConcurrency(db: Database): Partial<RunConcurrency> {
    const limits: Partial<RunConcurrency> = {};
    for (const key of ['maxRuns', 'maxRunsPerProvider'] as const) {
        const value = Number(
            db
                .query<{ value: string }, [string]>('SELECT value FROM app_settings WHERE key = ?')
                .get(`runConcurrency.${key}`)?.value
        );
        if (Number.isSafeInteger(value) && value > 0) limits[key] = value;
    }
    return limits;
}

export function writeRunConcurrency(db: Database, key: keyof RunConcurrency, value: number): void {
    db.query(
        'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    ).run(`runConcurrency.${key}`, String(value));
}

/**
 * Without a saved choice, archived chats are deleted after `DEFAULT_ARCHIVE_RETENTION` days. `never` is a separate choice stored as text.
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

/* ------------------------- Archived chats being emptied ------------------------ */

const EMPTYING_KEY = 'archiveRetentionEmptying';

/** An archived chat with the threads below it, whose deletion the sweep has begun: `rootId` first, then every chat of the tree. */
export interface EmptyingTree {
    rootId: string;
    chatIds: string[];
}

function readEmptying(db: Database): Record<string, string[]> {
    const raw = db
        .query<{ value: string }, [string]>('SELECT value FROM app_settings WHERE key = ?')
        .get(EMPTYING_KEY)?.value;
    if (raw === undefined) return {};

    try {
        const parsed: unknown = JSON.parse(raw);
        const trees: Record<string, string[]> = {};

        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
            for (const [rootId, chatIds] of Object.entries(parsed)) {
                if (Array.isArray(chatIds) && chatIds.every(id => typeof id === 'string')) trees[rootId] = chatIds;
            }
        }

        return trees;
    } catch {
        return {};
    }
}

function writeEmptying(db: Database, trees: Record<string, string[]>): void {
    if (Object.keys(trees).length === 0) {
        db.query('DELETE FROM app_settings WHERE key = ?').run(EMPTYING_KEY);
    } else {
        db.query(
            'INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        ).run(EMPTYING_KEY, JSON.stringify(trees));
    }
}

/**
 * The trees whose deletion the sweep has begun and not ended. A tree with a very large stream is emptied in pieces, and a restart or a crash between two pieces would leave
 * the chat archived, half empty and open to a restore: the mark, stored before the first piece, says it is being deleted. It is no migration, one row of `app_settings`.
 */
export function emptyingTrees(db: Database): EmptyingTree[] {
    return Object.entries(readEmptying(db)).map(([rootId, chatIds]) => ({ rootId, chatIds }));
}

/** Whether the chat is in a tree whose deletion has begun. The common answer, none, is one read of one row. */
export function chatIsBeingEmptied(db: Database, chatId: string): boolean {
    return Object.values(readEmptying(db)).some(chatIds => chatIds.includes(chatId));
}

export function markEmptying(db: Database, rootId: string, chatIds: readonly string[]): void {
    writeEmptying(db, { ...readEmptying(db), [rootId]: [...chatIds] });
}

export function clearEmptying(db: Database, rootId: string): void {
    const { [rootId]: _gone, ...rest } = readEmptying(db);

    writeEmptying(db, rest);
}

/** When the last sweep that was allowed to delete ended (`archiveRetentionSweptAt`, milliseconds): what the clock is compared with besides the newest event. */
export function readSweptAt(db: Database): number | undefined {
    const raw = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'archiveRetentionSweptAt'")
        .get()?.value;
    const at = raw === undefined ? Number.NaN : Number(raw);

    return Number.isFinite(at) ? at : undefined;
}

export function writeSweptAt(db: Database, at: number): void {
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('archiveRetentionSweptAt', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(at));
}

/**
 * Private profile snapshot belongs to a chat, not to a mutable settings row. `deny` is every Clowdy tool the chat may not use: its role's and those of
 * the chats above it (`delegatedSnapshot`), so it holds across turns, restarts and settings edits. `contextPolicy` is what the chat's sessions leave
 * out on any agent (`DelegationContextPolicy`) and `context` the legacy choices by agent (`DelegationContext`), both narrowed the same way.
 */
export type DelegationSnapshot = {
    id: string;
    instructions?: string;
    deny?: ToolDenyRecord;
    context?: ContextRecord;
    contextPolicy?: ContextPolicyRecord;
};

/**
 * The snapshot a new delegated chat below `parentChatId` gets: its role's profile with the parent's denial and context choices added, since a role
 * only narrows what the chat that started it may use. Absent when there is neither a profile nor anything denied or chosen.
 */
export function delegatedSnapshot(
    db: Database,
    parentChatId: string,
    role: string | undefined,
    profile: DelegationSnapshot | undefined
): DelegationSnapshot | undefined {
    const parent = getDelegationSnapshot(db, parentChatId);
    const deny = mergeToolDeny(parent?.deny, profile?.deny);
    const context = mergeContext(parent?.context, profile?.context);
    const contextPolicy = mergeContextPolicy(parent?.contextPolicy, profile?.contextPolicy);
    if (!profile && !deny && !context && !contextPolicy) return undefined;
    const {
        deny: _own,
        context: _ownContext,
        contextPolicy: _ownPolicy,
        ...rest
    } = profile ?? { id: role ?? 'default' };
    return { ...rest, ...(deny && { deny }), ...(context && { context }), ...(contextPolicy && { contextPolicy }) };
}

export function setDelegationSnapshot(db: Database, chatId: string, profile: DelegationSnapshot) {
    db.query(
        'INSERT INTO delegation_snapshots (chat_id, profile) VALUES (?, ?) ON CONFLICT(chat_id) DO UPDATE SET profile = excluded.profile'
    ).run(chatId, JSON.stringify(profile));
}

export function deleteDelegationSnapshot(db: Database, chatId: string): void {
    db.query('DELETE FROM delegation_snapshots WHERE chat_id = ?').run(chatId);
}

export function getDelegationSnapshot(db: Database, chatId: string): DelegationSnapshot | undefined {
    const row = db
        .query<{ profile: string }, [string]>('SELECT profile FROM delegation_snapshots WHERE chat_id = ?')
        .get(chatId);
    return row ? JSON.parse(row.profile) : undefined;
}
