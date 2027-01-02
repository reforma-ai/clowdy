import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { parseArchiveRetention } from '@clowdy/protocol';

import type {
    ArchiveRetention,
    BackendId,
    BackendMachineId,
    BackendRequestEnvelope,
    BackendResolvedSettings,
    BackendTask,
    BackendTaskBoard,
    BackendTaskDetail,
    BackendWorkerMessage,
    ChatTaskLink,
    WorkerBackendLink,
} from '@clowdy/protocol';
import type { FolderLink } from '../../workspace-provisioning';

/** One backend this machine is paired with. `token` is its worker credential there. */
export interface WorkerMembership {
    backendId: BackendId;
    /** `http://` on loopback only, `https://` otherwise. */
    url: string;
    machineId: BackendMachineId;
    /** The machine's name in this Cloud, learned from pairing or `welcome`. */
    machineName?: string | null;
    token: string;
    /** PEM to trust for a backend with its own certificate; none means the system's roots. */
    ca: string | null;
    createdAt: number;
}

export interface SpaceFolderLink extends FolderLink {
    /** How the path came about, until the user chooses one: a checkout found on the disk, or an empty folder made for it. `own` is a folder this machine gave the Space, linked to be known once it is gone. */
    origin: 'found' | 'placed' | 'own' | null;
    /** The repository that belongs in the folder; none for a folder without one, and for a link older than the column. */
    gitUrl: string | null;
}

export interface WorkerReceipt {
    backendId: BackendId;
    id: string;
    op: string;
    state: 'accepted' | 'completed' | 'failed';
    /** The result message; sent until the backend acknowledges it, and again if the request is ever delivered again. */
    result: Extract<BackendWorkerMessage, { type: 'result' }> | null;
    resultAcked: boolean;
}

export type CachedTask = Pick<BackendTask, 'id' | 'key' | 'title' | 'description' | 'archivedAt' | 'revision'> & {
    canceled: number;
};
export type TaskCacheScope = [backendId: string, spaceId: string, actor: string];

export interface WorkerWrite {
    sequence: number;
    idempotencyKey: string;
    backendId: string;
    scope: string;
    actor: string;
    method: 'POST' | 'PATCH' | 'DELETE';
    path: string;
    body: unknown;
    execution: { chatId?: string; runId?: string; ownerUserId?: string; automationRunId?: string; rights?: 'full' };
    optimistic: unknown;
    state: 'pending' | 'failed';
    error: string | null;
}

const FILE = 'backend-worker.sqlite';
const LOOPBACK_URL = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/;
const TLS_URL = /^https:\/\/[^/\s?#]+$/;

/** An `http://` URL only to this machine's loopback; everything else must use TLS. */
export function validBackendUrl(url: string): boolean {
    return LOOPBACK_URL.test(url) || TLS_URL.test(url);
}

/**
 * The worker's own state, beside the daemon's database but apart from it: its persistent machine key, its backend memberships,
 * which local projects map to which backend Space, and a receipt for every request it accepted. Receipts make delivery
 * idempotent: a request that comes again is never executed again, and a result waits here until the backend acknowledges it.
 */
export class WorkerStore {
    readonly db: Database;
    private closed = false;
    private readonly membershipListeners = new Set<(backendId: string) => void>();
    subscribeMemberships(listener: (backendId: string) => void): () => void {
        this.membershipListeners.add(listener);
        return () => this.membershipListeners.delete(listener);
    }
    private notifyMembership(backendId: string): void {
        for (const listener of this.membershipListeners) {
            try {
                listener(backendId);
            } catch {
                /* Revocation must not interrupt enrollment updates. */
            }
        }
    }
    /** Opaque non-secret identity, rotated on actual enrollment replacement. */
    membershipGeneration(backendId: string): string | undefined {
        return (
            this.db.query('SELECT generation FROM membership_generations WHERE backendId=?').get(backendId) as {
                generation: string;
            } | null
        )?.generation;
    }
    private readonly linkListeners = new Set<(projectId: string, link: WorkerBackendLink | null) => void>();

    get isClosed(): boolean {
        return this.closed;
    }

    /** Notifies listeners whenever a project's backend Space link is added, changed, or removed. */
    subscribeLinks(listener: (projectId: string, link: WorkerBackendLink | null) => void): () => void {
        this.linkListeners.add(listener);
        return () => this.linkListeners.delete(listener);
    }

    private notifyLink(projectId: string, link: WorkerBackendLink | null): void {
        for (const listener of this.linkListeners) {
            try {
                listener(projectId, link);
            } catch (error) {
                console.error('[clowdy] space link listener failed:', error);
            }
        }
    }
    constructor(dataDir: string) {
        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
        chmodSync(dataDir, 0o700);
        const path = join(dataDir, FILE);
        closeSync(openSync(path, 'a', 0o600));
        for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
        this.db = new Database(path, { create: true });
        chmodSync(path, 0o600);
        this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS machine (id INTEGER PRIMARY KEY CHECK(id=1), machineKey TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS memberships (backendId TEXT PRIMARY KEY, url TEXT NOT NULL, machineId TEXT NOT NULL, token TEXT NOT NULL, ca TEXT, createdAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS membership_generations (backendId TEXT PRIMARY KEY REFERENCES memberships(backendId) ON DELETE CASCADE, generation TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS project_links (projectId TEXT PRIMARY KEY, backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, spaceId TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS released_projects (projectId TEXT PRIMARY KEY, archiveRetention TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS receipts (backendId TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('accepted','completed','failed')), result TEXT, resultAcked INTEGER NOT NULL DEFAULT 0,
                createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(backendId, id));
            CREATE TABLE IF NOT EXISTS folder_links (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, spaceId TEXT NOT NULL,
                folderId TEXT NOT NULL, rootPath TEXT NOT NULL, origin TEXT, gitUrl TEXT, PRIMARY KEY(backendId, spaceId, folderId));
            CREATE TABLE IF NOT EXISTS space_directory_names (backendId TEXT NOT NULL, spaceId TEXT NOT NULL, name TEXT NOT NULL UNIQUE,
                PRIMARY KEY(backendId, spaceId));
            CREATE TABLE IF NOT EXISTS local_task_chats (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, spaceId TEXT NOT NULL,
                localChatId TEXT NOT NULL, taskId TEXT NOT NULL, PRIMARY KEY(backendId, localChatId, taskId));
            CREATE TABLE IF NOT EXISTS task_cache (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE,
                spaceId TEXT NOT NULL, actor TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL,
                description TEXT NOT NULL, archivedAt INTEGER, revision INTEGER NOT NULL, canceled INTEGER NOT NULL,
                PRIMARY KEY(backendId, spaceId, actor, id));
            CREATE TABLE IF NOT EXISTS task_board_cache (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE,
                scope TEXT NOT NULL, actor TEXT NOT NULL, path TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(backendId, scope, actor, path));
            CREATE TABLE IF NOT EXISTS memory_cache (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE,
                scope TEXT NOT NULL, actor TEXT NOT NULL, path TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(backendId, scope, actor, path));
            CREATE TABLE IF NOT EXISTS settings_cache (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE,
                scope TEXT NOT NULL, actor TEXT NOT NULL, path TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(backendId, scope, actor, path));
            CREATE TABLE IF NOT EXISTS role_moves (backendId TEXT PRIMARY KEY, machineId TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS worker_id_aliases (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE,
                oldId TEXT NOT NULL, newId TEXT NOT NULL, PRIMARY KEY(backendId, oldId));
            CREATE TABLE IF NOT EXISTS worker_outbox (sequence INTEGER PRIMARY KEY AUTOINCREMENT, idempotencyKey TEXT NOT NULL,
                backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, scope TEXT NOT NULL, actor TEXT NOT NULL,
                method TEXT NOT NULL, path TEXT NOT NULL, body TEXT NOT NULL, execution TEXT NOT NULL, optimistic TEXT NOT NULL,
                state TEXT NOT NULL DEFAULT 'pending', error TEXT, UNIQUE(backendId, scope, actor, idempotencyKey));
        `);
        const membershipColumns = this.db.query('PRAGMA table_info(memberships)').all() as { name: string }[];
        if (!membershipColumns.some(({ name }) => name === 'machineName'))
            this.db.run('ALTER TABLE memberships ADD COLUMN machineName TEXT');
        const linkColumns = this.db.query('PRAGMA table_info(folder_links)').all() as { name: string }[];
        for (const column of ['origin', 'gitUrl'])
            if (!linkColumns.some(({ name }) => name === column))
                this.db.run(`ALTER TABLE folder_links ADD COLUMN ${column} TEXT`);
        for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
        for (const table of ['transcript_outbox', 'pending_authors', 'chat_links']) {
            this.db.run(`DROP TABLE IF EXISTS ${table}`);
        }
        // Made once, kept for good: the same worker pairing again is the same machine to a backend.
        for (const membership of this.memberships()) {
            this.db.run('INSERT OR IGNORE INTO membership_generations VALUES (?,?)', [
                membership.backendId,
                crypto.randomUUID(),
            ]);
        }
        this.db.run('INSERT OR IGNORE INTO machine VALUES (1, ?)', [crypto.randomUUID()]);
    }

    taskBoard(backendId: string, spaceId: string, actor = ''): BackendTaskBoard | undefined {
        return this.cachedResponse(backendId, spaceId, actor, `/v1/spaces/${encodeURIComponent(spaceId)}/tasks`);
    }

    taskDetails(backendId: string, spaceId: string, actor = ''): BackendTaskDetail[] {
        const rows = this.db
            .query('SELECT value FROM task_board_cache WHERE backendId=? AND scope=? AND actor=? AND path LIKE ?')
            .all(backendId, spaceId, actor, `/v1/spaces/${encodeURIComponent(spaceId)}/tasks/%`) as { value: string }[];
        const details = rows
            .map(row => JSON.parse(row.value) as BackendTaskDetail | null)
            .filter(detail => detail?.task);
        return [...new Map(details.map(detail => [detail!.task.id, detail!])).values()];
    }

    cachedResponse<T>(backendId: string, scope: string, actor: string, path: string): T | undefined {
        const row = this.db
            .query(`SELECT value FROM ${this.cacheTable(path)} WHERE backendId=? AND scope=? AND actor=? AND path=?`)
            .get(backendId, scope, actor, path) as { value: string } | null;
        return row ? (JSON.parse(row.value) as T) : undefined;
    }

    /** The settings of a Space as they were read last. */
    settingsOf(backendId: string, spaceId: string): BackendResolvedSettings | undefined {
        return this.cachedResponse(
            backendId,
            spaceId,
            '',
            `/v1/spaces/${encodeURIComponent(spaceId)}/settings/resolved`
        );
    }

    cacheResponse(backendId: string, scope: string, actor: string, path: string, value: unknown): void {
        this.db.run(
            `INSERT INTO ${this.cacheTable(path)} VALUES (?,?,?,?,?) ON CONFLICT(backendId, scope, actor, path) DO UPDATE SET value=excluded.value`,
            [backendId, scope, actor, path, JSON.stringify(value)]
        );
    }

    private cacheTable(path: string): string {
        return path.includes('/memory')
            ? 'memory_cache'
            : path.includes('/settings')
              ? 'settings_cache'
              : 'task_board_cache';
    }

    clearResponses(backendId: string, scope: string, actor: string, domain?: 'tasks' | 'memory'): void {
        const tables =
            domain === 'memory'
                ? ['memory_cache']
                : domain === 'tasks'
                  ? ['task_board_cache']
                  : ['task_board_cache', 'memory_cache', 'settings_cache'];
        for (const table of tables)
            this.db.run(`DELETE FROM ${table} WHERE backendId=? AND scope=? AND actor=?`, [backendId, scope, actor]);
    }

    enqueueWrite(write: Omit<WorkerWrite, 'sequence' | 'state' | 'error'>): void {
        this.db.run(
            `INSERT INTO worker_outbox (idempotencyKey, backendId, scope, actor, method, path, body, execution, optimistic) VALUES (?,?,?,?,?,?,?,?,?)`,
            [
                write.idempotencyKey,
                write.backendId,
                write.scope,
                write.actor,
                write.method,
                write.path,
                JSON.stringify(write.body ?? null),
                JSON.stringify(write.execution),
                JSON.stringify(write.optimistic),
            ]
        );
    }

    queuedWrites(backendId?: string, includeFailed = false): WorkerWrite[] {
        const rows = this.db
            .query(
                `SELECT * FROM worker_outbox WHERE (? IS NULL OR backendId=?) ${includeFailed ? '' : "AND state='pending'"} ORDER BY sequence`
            )
            .all(backendId ?? null, backendId ?? null) as (Omit<WorkerWrite, 'body' | 'execution' | 'optimistic'> & {
            body: string;
            execution: string;
            optimistic: string;
        })[];
        return rows.map(row => ({
            ...row,
            body: JSON.parse(row.body),
            execution: JSON.parse(row.execution),
            optimistic: JSON.parse(row.optimistic),
        }));
    }

    completeWrite(sequence: number): void {
        this.db.run('DELETE FROM worker_outbox WHERE sequence=?', [sequence]);
    }

    failWrite(sequence: number, message: string): void {
        this.db.run("UPDATE worker_outbox SET state='failed', error=? WHERE sequence=?", [message, sequence]);
    }

    pruneFailedWrites(maxKeep = 50): void {
        this.db.run(
            "DELETE FROM worker_outbox WHERE state='failed' AND sequence NOT IN (SELECT sequence FROM worker_outbox WHERE state='failed' ORDER BY sequence DESC LIMIT ?)",
            [maxKeep]
        );
    }

    localChatTaskLinks(backendId: string, taskId: string): { spaceId: string; chatId: string }[] {
        return this.db
            .query('SELECT spaceId, localChatId AS chatId FROM local_task_chats WHERE backendId=? AND taskId=?')
            .all(backendId, taskId) as { spaceId: string; chatId: string }[];
    }

    resolveCachedId(backendId: string, id: string): string {
        const row = this.db
            .query('SELECT newId FROM worker_id_aliases WHERE backendId=? AND oldId=?')
            .get(backendId, id) as { newId: string } | null;
        return row?.newId ?? id;
    }

    /** Resolve provisional IDs throughout durable requests and cached responses before the next write is sent. */
    remapCachedId(backendId: string, oldId: string, newId: string): void {
        if (oldId.includes('pending_'))
            this.db.run('INSERT OR REPLACE INTO worker_id_aliases VALUES (?,?,?)', [backendId, oldId, newId]);
        this.db.run('UPDATE OR REPLACE local_task_chats SET taskId=? WHERE backendId=? AND taskId=?', [
            newId,
            backendId,
            oldId,
        ]);
        this.db.run('UPDATE OR REPLACE task_cache SET id=? WHERE backendId=? AND id=?', [newId, backendId, oldId]);
        this.db.run('UPDATE task_cache SET key=? WHERE backendId=? AND key=?', [newId, backendId, oldId]);
        const replaceValue = (value: unknown): unknown => {
            if (typeof value === 'string') return value === oldId ? newId : value;
            if (Array.isArray(value)) return value.map(replaceValue);
            if (value && typeof value === 'object')
                return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceValue(item)]));
            return value;
        };
        const replaceJson = (value: string) => JSON.stringify(replaceValue(JSON.parse(value)));
        const replacePath = (value: string) =>
            value
                .split('/')
                .map(part => (decodeURIComponent(part) === oldId ? encodeURIComponent(newId) : part))
                .join('/');
        for (const table of ['task_board_cache', 'memory_cache', 'settings_cache']) {
            const rows = this.db.query(`SELECT rowid, path, value FROM ${table} WHERE backendId=?`).all(backendId) as {
                rowid: number;
                path: string;
                value: string;
            }[];
            for (const row of rows)
                this.db.run(`UPDATE OR REPLACE ${table} SET path=?, value=? WHERE rowid=?`, [
                    replacePath(row.path),
                    replaceJson(row.value),
                    row.rowid,
                ]);
        }
        const rows = this.db
            .query('SELECT sequence, path, body, optimistic FROM worker_outbox WHERE backendId=?')
            .all(backendId) as { sequence: number; path: string; body: string; optimistic: string }[];
        for (const row of rows)
            this.db.run('UPDATE worker_outbox SET path=?, body=?, optimistic=? WHERE sequence=?', [
                replacePath(row.path),
                replaceJson(row.body),
                replaceJson(row.optimistic),
                row.sequence,
            ]);
    }

    static exists(dataDir: string): boolean {
        return existsSync(join(dataDir, FILE));
    }

    /** The machine this device was when it moved its roles to the account. A device that another person pairs is another machine, and the record outlives the pairing. */
    rolesMovedAs(backendId: string): string | undefined {
        const row = this.db.query('SELECT machineId FROM role_moves WHERE backendId=?').get(backendId);
        return (row as { machineId: string } | null)?.machineId;
    }

    setRolesMovedAs(backendId: string, machineId: string | undefined): void {
        if (machineId === undefined) this.db.run('DELETE FROM role_moves WHERE backendId=?', [backendId]);
        else this.db.run('INSERT OR REPLACE INTO role_moves VALUES (?,?)', [backendId, machineId]);
    }

    get machineKey(): string {
        return (this.db.query('SELECT machineKey FROM machine').get() as { machineKey: string }).machineKey;
    }

    memberships(): WorkerMembership[] {
        return this.db.query('SELECT * FROM memberships ORDER BY createdAt').all() as WorkerMembership[];
    }

    membership(backendId: string): WorkerMembership | null {
        return this.db.query('SELECT * FROM memberships WHERE backendId=?').get(backendId) as WorkerMembership | null;
    }

    /** Pairing again with the same backend replaces the credential; project links and queued outbox writes stay. */
    saveMembership(membership: Omit<WorkerMembership, 'createdAt'>): void {
        if (!validBackendUrl(membership.url)) throw new Error('A backend URL is https, or http on this machine only');
        const changed = this.db
            .transaction(() => {
                const existing = this.membership(membership.backendId);
                const changed =
                    !existing ||
                    existing.token !== membership.token ||
                    existing.machineId !== membership.machineId ||
                    existing.url !== membership.url ||
                    existing.ca !== membership.ca;
                if (existing && changed) {
                    this.db.run('DELETE FROM task_cache WHERE backendId=?', [membership.backendId]);
                    for (const table of ['task_board_cache', 'memory_cache'])
                        this.db.run(`DELETE FROM ${table} WHERE backendId=?`, [membership.backendId]);
                    // The same device with a new credential keeps the roles and rules it received: without them it would work with fewer limits until Cloud answers.
                    if (existing.machineId !== membership.machineId)
                        this.db.run('DELETE FROM settings_cache WHERE backendId=?', [membership.backendId]);
                    // Keep pending outbox mutations when re-authenticating or re-pairing against the same server URL.
                    if (existing.url !== membership.url) {
                        for (const table of ['worker_outbox', 'worker_id_aliases'])
                            this.db.run(`DELETE FROM ${table} WHERE backendId=?`, [membership.backendId]);
                    }
                }
                this.db.run(
                    `INSERT INTO memberships (backendId, url, machineId, token, ca, createdAt, machineName) VALUES (?,?,?,?,?,?,?)
            ON CONFLICT(backendId) DO UPDATE SET url=excluded.url, machineId=excluded.machineId, token=excluded.token,
            ca=excluded.ca, machineName=COALESCE(excluded.machineName, memberships.machineName)`,
                    [
                        membership.backendId,
                        membership.url,
                        membership.machineId,
                        membership.token,
                        membership.ca,
                        Date.now(),
                        membership.machineName ?? null,
                    ]
                );
                if (changed || !this.membershipGeneration(membership.backendId))
                    this.db.run(
                        'INSERT INTO membership_generations VALUES (?,?) ON CONFLICT(backendId) DO UPDATE SET generation=excluded.generation',
                        [membership.backendId, crypto.randomUUID()]
                    );
                return changed;
            })
            .immediate();
        if (changed) this.notifyMembership(membership.backendId);
    }

    setMachineName(backendId: string, machineId: string, machineName: string | undefined): void {
        this.db.run('UPDATE memberships SET machineName=? WHERE backendId=? AND machineId=?', [
            machineName?.trim() || null,
            backendId,
            machineId,
        ]);
    }

    removeMembership(backendId: string): void {
        const affected = this.db
            .transaction(() => {
                const rows = this.db
                    .query('SELECT projectId FROM project_links WHERE backendId=? ORDER BY projectId')
                    .all(backendId) as { projectId: string }[];
                this.db.run('DELETE FROM folder_links WHERE backendId=?', [backendId]);
                this.db.run('DELETE FROM project_links WHERE backendId=?', [backendId]);
                this.db.run('DELETE FROM receipts WHERE backendId=?', [backendId]);
                this.db.run('DELETE FROM memberships WHERE backendId=?', [backendId]);
                return rows.map(row => row.projectId);
            })
            .immediate();
        this.notifyMembership(backendId);
        for (const projectId of affected) this.notifyLink(projectId, null);
    }

    link(projectId: string, backendId: string, spaceId: string): void {
        if (!this.membership(backendId)) throw new Error('This machine is not paired with that backend');
        const previous = this.db
            .query('SELECT backendId, spaceId FROM project_links WHERE projectId=?')
            .get(projectId) as { backendId: string; spaceId: string } | null;
        this.db.run(
            'INSERT INTO project_links VALUES (?,?,?) ON CONFLICT(projectId) DO UPDATE SET backendId=excluded.backendId, spaceId=excluded.spaceId',
            [projectId, backendId, spaceId]
        );
        if (previous?.backendId !== backendId || previous?.spaceId !== spaceId) {
            this.notifyLink(projectId, { projectId, backendId, spaceId });
        }
    }

    /** Claims a materialized project without replacing another Space's assignment. */
    assignProject(projectId: string, backendId: string, spaceId: string): boolean {
        if (!this.membership(backendId)) throw new Error('This machine is not paired with that backend');
        const previous = this.db
            .query('SELECT backendId, spaceId FROM project_links WHERE projectId=?')
            .get(projectId) as { backendId: string; spaceId: string } | null;
        const assigned =
            this.db
                .query(`INSERT INTO project_links VALUES (?,?,?)
            ON CONFLICT(projectId) DO UPDATE SET projectId=excluded.projectId
            WHERE project_links.backendId=excluded.backendId AND project_links.spaceId=excluded.spaceId
            RETURNING projectId`)
                .get(projectId, backendId, spaceId) !== null;
        if (assigned && (previous?.backendId !== backendId || previous?.spaceId !== spaceId)) {
            this.notifyLink(projectId, { projectId, backendId, spaceId });
        }
        return assigned;
    }

    links(): { projectId: string; backendId: string; spaceId: string }[] {
        return this.db.query('SELECT projectId, backendId, spaceId FROM project_links ORDER BY projectId').all() as {
            projectId: string;
            backendId: string;
            spaceId: string;
        }[];
    }

    unlink(projectId: string): void {
        if (this.db.run('DELETE FROM project_links WHERE projectId=?', [projectId]).changes > 0) {
            this.notifyLink(projectId, null);
        }
    }

    /**
     * Forgets a Space that its backend no longer has: the link of its project and what was cached of it. The project and its folders stay, and its archived chats are
     * kept for as long as the Space kept them, whatever this computer keeps its own for.
     */
    releaseSpace(backendId: string, spaceId: string): void {
        const affected = this.db
            .transaction(() => {
                const rows = this.db
                    .query('SELECT projectId FROM project_links WHERE backendId=? AND spaceId=? ORDER BY projectId')
                    .all(backendId, spaceId) as { projectId: string }[];
                const settings = this.settingsOf(backendId, spaceId);
                // A retention nobody chose for the Space holds nothing back: this computer's own applies, as it did while the Space was there.
                if (settings?.sources?.archiveRetention !== 'default')
                    this.db.run(
                        'INSERT OR REPLACE INTO released_projects SELECT projectId, ? FROM project_links WHERE backendId=? AND spaceId=?',
                        [String(settings?.values.archiveRetention ?? 'never'), backendId, spaceId]
                    );
                for (const table of ['project_links', 'task_cache', 'local_task_chats'])
                    this.db.run(`DELETE FROM ${table} WHERE backendId=? AND spaceId=?`, [backendId, spaceId]);
                for (const table of ['task_board_cache', 'memory_cache', 'settings_cache', 'worker_outbox'])
                    this.db.run(`DELETE FROM ${table} WHERE backendId=? AND scope=?`, [backendId, spaceId]);
                return rows.map(row => row.projectId);
            })
            .immediate();
        for (const projectId of affected) this.notifyLink(projectId, null);
    }

    /** How long the deleted Space of a project kept archived chats. */
    releasedRetention(projectId: string): ArchiveRetention | undefined {
        const row = this.db
            .query('SELECT archiveRetention FROM released_projects WHERE projectId=?')
            .get(projectId) as {
            archiveRetention: string;
        } | null;
        return row ? (parseArchiveRetention(row.archiveRetention) ?? 'never') : undefined;
    }

    /** The backend Space of a local project, with the membership to reach it. */
    linkOf(projectId: string): { projectId: string; spaceId: string; membership: WorkerMembership } | undefined {
        const row = this.db.query('SELECT * FROM project_links WHERE projectId=?').get(projectId) as {
            projectId: string;
            backendId: string;
            spaceId: string;
        } | null;
        const membership = row && this.membership(row.backendId);
        return row && membership ? { projectId, spaceId: row.spaceId, membership } : undefined;
    }

    projectLinks(): { projectId: string; backendId: string; spaceId: string }[] {
        return this.db.query('SELECT * FROM project_links').all() as {
            projectId: string;
            backendId: string;
            spaceId: string;
        }[];
    }

    /** The local project of a backend Space, if one is linked. */
    projectOf(backendId: string, spaceId: string): string | undefined {
        return (
            this.db
                .query('SELECT projectId FROM project_links WHERE backendId=? AND spaceId=? ORDER BY projectId LIMIT 1')
                .get(backendId, spaceId) as { projectId: string } | null
        )?.projectId;
    }

    /** Owner configuration: an existing checkout on this machine stands for a Space folder (never taken from a request). */
    mapFolder(
        backendId: string,
        spaceId: string,
        folderId: string,
        rootPath: string,
        { origin = null, gitUrl = null }: Partial<Pick<SpaceFolderLink, 'origin' | 'gitUrl'>> = {}
    ): void {
        if (!this.membership(backendId)) throw new Error('This machine is not paired with that backend');
        this.db.run(
            `INSERT INTO folder_links (backendId, spaceId, folderId, rootPath, origin, gitUrl) VALUES (?,?,?,?,?,?)
            ON CONFLICT(backendId, spaceId, folderId) DO UPDATE SET rootPath=excluded.rootPath, origin=excluded.origin, gitUrl=excluded.gitUrl`,
            [backendId, spaceId, folderId, rootPath, origin, gitUrl]
        );
    }

    /** Local discovery seeds, including links whose project was never materialized. */
    knownFolderRoots(): string[] {
        const rows = this.db.query('SELECT DISTINCT rootPath FROM folder_links ORDER BY rootPath').all() as {
            rootPath: string;
        }[];
        return rows.map(row => row.rootPath);
    }

    /** A Space keeps its default directory name while it can be used. */
    spaceDirectoryName(
        backendId: string,
        spaceId: string,
        preferred: string,
        occupied: (name: string, reserved: boolean) => boolean
    ): string {
        const lookup = this.db.query<{ name: string }, [string, string]>(
            'SELECT name FROM space_directory_names WHERE backendId=? AND spaceId=?'
        );
        const saved = lookup.get(backendId, spaceId);
        if (saved && !occupied(saved.name, true)) return saved.name;

        return this.db
            .transaction(() => {
                const current = lookup.get(backendId, spaceId);
                if (current && !occupied(current.name, true)) return current.name;
                const taken = this.db.query('SELECT 1 FROM space_directory_names WHERE name=?');
                for (let count = 1; ; count++) {
                    const name = count === 1 ? preferred : `${preferred}-${count}`;
                    if (taken.get(name) || occupied(name, false)) continue;
                    this.db.run(
                        `INSERT INTO space_directory_names VALUES (?,?,?)
                        ON CONFLICT(backendId, spaceId) DO UPDATE SET name=excluded.name`,
                        [backendId, spaceId, name]
                    );
                    return name;
                }
            })
            .immediate();
    }

    folderLinks(backendId: string, spaceId: string): SpaceFolderLink[] {
        return this.db
            .query('SELECT * FROM folder_links WHERE backendId=? AND spaceId=?')
            .all(backendId, spaceId) as SpaceFolderLink[];
    }

    /** An ordinary local chat recorded its work on a backend task: only its run status follows it there. */
    recordLocalTask(backendId: string, spaceId: string, localChatId: string, taskId: string): boolean {
        return (
            this.db.run('INSERT OR IGNORE INTO local_task_chats VALUES (?,?,?,?)', [
                backendId,
                spaceId,
                localChatId,
                taskId,
            ]).changes > 0
        );
    }

    removeLocalTask(backendId: string, spaceId: string, localChatId: string, taskId: string): void {
        this.db.run('DELETE FROM local_task_chats WHERE backendId=? AND spaceId=? AND localChatId=? AND taskId=?', [
            backendId,
            spaceId,
            localChatId,
            taskId,
        ]);
    }

    cachedTask(scope: TaskCacheScope, taskId: string): CachedTask | null {
        return this.db
            .query<CachedTask, [...TaskCacheScope, string]>(
                'SELECT id, key, title, description, archivedAt, revision, canceled FROM task_cache WHERE backendId=? AND spaceId=? AND actor=? AND id=?'
            )
            .get(...scope, taskId);
    }

    cacheTask(scope: TaskCacheScope, task: CachedTask): void {
        this.db.run(
            `INSERT INTO task_cache VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(backendId, spaceId, actor, id) DO UPDATE SET
                key=excluded.key, title=excluded.title, description=excluded.description, archivedAt=excluded.archivedAt,
                canceled=excluded.canceled, revision=excluded.revision WHERE excluded.revision >= task_cache.revision`,
            [...scope, task.id, task.key, task.title, task.description, task.archivedAt, task.revision, task.canceled]
        );
    }

    dropCachedTask(scope: TaskCacheScope, taskId: string): void {
        this.db.run('DELETE FROM task_cache WHERE backendId=? AND spaceId=? AND actor=? AND id=?', [...scope, taskId]);
    }

    /** Links recorded for the Space currently backing this project. The snapshot filters them to its visible chats. */
    projectTaskLinks(projectId: string, actorBackendId?: string): ChatTaskLink[] {
        return this.db
            .query(`SELECT recorded.localChatId AS chatId, recorded.taskId
                    FROM project_links AS project JOIN local_task_chats AS recorded
                        ON recorded.backendId = project.backendId AND recorded.spaceId = project.spaceId
                    WHERE project.projectId = ?1 AND (?2 IS NULL OR project.backendId = ?2)
                    ORDER BY recorded.rowid`)
            .all(projectId, actorBackendId ?? null) as ChatTaskLink[];
    }

    /** The backend tasks a local chat recorded its work on. */
    localTasks(backendId: string, localChatId: string, spaceId?: string): string[] {
        return (
            this.db
                .query(
                    'SELECT taskId FROM local_task_chats WHERE backendId=?1 AND localChatId=?2 AND (?3 IS NULL OR spaceId=?3) ORDER BY taskId'
                )
                .all(backendId, localChatId, spaceId ?? null) as { taskId: string }[]
        ).map(row => row.taskId);
    }

    /** The backends a local chat reports its status to. */
    localTaskBackends(localChatId: string): string[] {
        return (
            this.db.query('SELECT DISTINCT backendId FROM local_task_chats WHERE localChatId=?').all(localChatId) as {
                backendId: string;
            }[]
        ).map(row => row.backendId);
    }

    private receiptOf(row: Record<string, unknown> | null): WorkerReceipt | null {
        if (!row) return null;
        return {
            backendId: row.backendId as string,
            id: row.id as string,
            op: row.op as string,
            state: row.state as WorkerReceipt['state'],
            result: row.result ? JSON.parse(row.result as string) : null,
            resultAcked: !!row.resultAcked,
        };
    }

    receipt(backendId: string, id: string): WorkerReceipt | null {
        return this.receiptOf(
            this.db.query('SELECT * FROM receipts WHERE backendId=? AND id=?').get(backendId, id) as Record<
                string,
                unknown
            > | null
        );
    }

    /** Stores the receipt before the request runs; `fresh` is false when it was already accepted. */
    accept(backendId: string, envelope: BackendRequestEnvelope): { fresh: boolean; receipt: WorkerReceipt } {
        return this.db
            .transaction(() => {
                const existing = this.receipt(backendId, envelope.id);
                if (existing) return { fresh: false, receipt: existing };
                const now = Date.now();
                this.db.run(
                    "INSERT INTO receipts (backendId, id, op, state, createdAt, updatedAt) VALUES (?,?,?,'accepted',?,?)",
                    [backendId, envelope.id, envelope.op, now, now]
                );
                return { fresh: true, receipt: this.receipt(backendId, envelope.id) as WorkerReceipt };
            })
            .immediate();
    }

    finish(backendId: string, result: Extract<BackendWorkerMessage, { type: 'result' }>): void {
        this.db.run(
            "UPDATE receipts SET state=?, result=?, updatedAt=? WHERE backendId=? AND id=? AND state='accepted'",
            [result.ok ? 'completed' : 'failed', JSON.stringify(result), Date.now(), backendId, result.id]
        );
    }

    resultAcked(backendId: string, id: string): void {
        this.db.run('UPDATE receipts SET resultAcked=1, updatedAt=? WHERE backendId=? AND id=?', [
            Date.now(),
            backendId,
            id,
        ]);
    }

    /** Results the backend has not acknowledged yet, oldest first. */
    outbox(backendId: string): Extract<BackendWorkerMessage, { type: 'result' }>[] {
        return (
            this.db
                .query(
                    "SELECT result FROM receipts WHERE backendId=? AND state!='accepted' AND resultAcked=0 ORDER BY updatedAt"
                )
                .all(backendId) as { result: string }[]
        ).map(row => JSON.parse(row.result));
    }

    /**
     * At start: a request still `accepted` was running when the worker stopped. Its outcome is unknown, so it fails rather than
     * running again.
     */
    failInterrupted(): void {
        const rows = this.db.query("SELECT backendId, id FROM receipts WHERE state='accepted'").all() as {
            backendId: string;
            id: string;
        }[];
        for (const row of rows)
            this.finish(row.backendId, {
                type: 'result',
                id: row.id,
                ok: false,
                error: 'The worker restarted before the request finished',
            });
        // Settled and acknowledged receipts are kept a week, long after the backend could deliver the same request again.
        this.db.run('DELETE FROM receipts WHERE resultAcked=1 AND updatedAt<?', [Date.now() - 7 * 24 * 3600_000]);
    }

    close(): void {
        if (this.closed) return;
        this.closed = true;
        for (const membership of this.memberships()) this.notifyMembership(membership.backendId);
        this.membershipListeners.clear();
        this.db.close();
    }
}
