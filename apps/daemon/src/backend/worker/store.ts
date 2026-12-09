import { Database } from 'bun:sqlite';
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';

import type { BackendId, BackendMachineId, BackendRequestEnvelope, BackendWorkerMessage } from '@clowdy/protocol';
import type { FolderLink } from '../../workspace-provisioning';

/** One backend this machine is paired with. `token` is its worker credential there. */
export interface WorkerMembership {
    backendId: BackendId;
    /** `http://` on loopback only, `https://` otherwise. */
    url: string;
    machineId: BackendMachineId;
    token: string;
    /** PEM to trust for a backend with its own certificate; none means the system's roots. */
    ca: string | null;
    createdAt: number;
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

/** A backend chat this machine executes, and the local chat that runs it. */
export interface WorkerChatLink {
    backendId: BackendId;
    chatId: string;
    localChatId: string;
    projectId: string;
    /** The Space folder the chat was created on (portable id); null for links made before it was kept. */
    folderId: string | null;
    /** The GitHub identity chosen for that folder when the chat was created; null when none was chosen or it is not a repository. */
    gitIdentity: 'team' | 'personal' | null;
}
export interface TranscriptRow {
    seq: number;
    backendId: BackendId;
    chatId: string;
    key: string | null;
    entry: string;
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
            CREATE TABLE IF NOT EXISTS project_links (projectId TEXT PRIMARY KEY, backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, spaceId TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS receipts (backendId TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('accepted','completed','failed')), result TEXT, resultAcked INTEGER NOT NULL DEFAULT 0,
                createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(backendId, id));
            CREATE TABLE IF NOT EXISTS folder_links (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, spaceId TEXT NOT NULL,
                folderId TEXT NOT NULL, rootPath TEXT NOT NULL, PRIMARY KEY(backendId, spaceId, folderId));
            CREATE TABLE IF NOT EXISTS chat_links (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, chatId TEXT NOT NULL,
                localChatId TEXT NOT NULL UNIQUE, projectId TEXT NOT NULL, folderId TEXT, gitIdentity TEXT, PRIMARY KEY(backendId, chatId));
            CREATE TABLE IF NOT EXISTS transcript_outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, backendId TEXT NOT NULL, chatId TEXT NOT NULL,
                key TEXT, entry TEXT NOT NULL);
            CREATE INDEX IF NOT EXISTS transcript_outbox_key ON transcript_outbox(backendId, chatId, key);
            CREATE TABLE IF NOT EXISTS pending_authors (seq INTEGER PRIMARY KEY AUTOINCREMENT, localChatId TEXT NOT NULL, userId TEXT NOT NULL, text TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS local_task_chats (backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, spaceId TEXT NOT NULL,
                localChatId TEXT NOT NULL, taskId TEXT NOT NULL, PRIMARY KEY(backendId, localChatId, taskId));
        `);
        for (const file of [path, `${path}-wal`, `${path}-shm`]) if (existsSync(file)) chmodSync(file, 0o600);
        // Databases made before the chat's folder and creation identity were kept get the columns, empty for the old links.
        const chatColumns = new Set(
            (this.db.query('PRAGMA table_info(chat_links)').all() as { name: string }[]).map(column => column.name)
        );
        if (!chatColumns.has('folderId')) this.db.run('ALTER TABLE chat_links ADD COLUMN folderId TEXT');
        if (!chatColumns.has('gitIdentity')) this.db.run('ALTER TABLE chat_links ADD COLUMN gitIdentity TEXT');
        // Made once, kept for good: the same worker pairing again is the same machine to a backend.
        this.db.run('INSERT OR IGNORE INTO machine VALUES (1, ?)', [crypto.randomUUID()]);
    }

    static exists(dataDir: string): boolean {
        return existsSync(join(dataDir, FILE));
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

    /** Pairing again with the same backend replaces the credential; project links stay. */
    saveMembership(membership: Omit<WorkerMembership, 'createdAt'>): void {
        if (!validBackendUrl(membership.url)) throw new Error('A backend URL is https, or http on this machine only');
        this.db.run(
            `INSERT INTO memberships VALUES (?,?,?,?,?,?) ON CONFLICT(backendId) DO UPDATE SET url=excluded.url,
            machineId=excluded.machineId, token=excluded.token, ca=excluded.ca`,
            [membership.backendId, membership.url, membership.machineId, membership.token, membership.ca, Date.now()]
        );
    }

    removeMembership(backendId: string): void {
        this.db.transaction(() => {
            this.db.run('DELETE FROM transcript_outbox WHERE backendId=?', [backendId]);
            this.db.run('DELETE FROM folder_links WHERE backendId=?', [backendId]);
            this.db.run('DELETE FROM chat_links WHERE backendId=?', [backendId]);
            this.db.run('DELETE FROM project_links WHERE backendId=?', [backendId]);
            this.db.run('DELETE FROM receipts WHERE backendId=?', [backendId]);
            this.db.run('DELETE FROM memberships WHERE backendId=?', [backendId]);
        })();
    }

    link(projectId: string, backendId: string, spaceId: string): void {
        if (!this.membership(backendId)) throw new Error('This machine is not paired with that backend');
        this.db.run(
            'INSERT INTO project_links VALUES (?,?,?) ON CONFLICT(projectId) DO UPDATE SET backendId=excluded.backendId, spaceId=excluded.spaceId',
            [projectId, backendId, spaceId]
        );
    }

    links(): { projectId: string; backendId: string; spaceId: string }[] {
        return this.db.query('SELECT projectId, backendId, spaceId FROM project_links ORDER BY projectId').all() as {
            projectId: string;
            backendId: string;
            spaceId: string;
        }[];
    }

    unlink(projectId: string): void {
        this.db.run('DELETE FROM project_links WHERE projectId=?', [projectId]);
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
    mapFolder(backendId: string, spaceId: string, folderId: string, rootPath: string): void {
        if (!this.membership(backendId)) throw new Error('This machine is not paired with that backend');
        this.db.run(
            'INSERT INTO folder_links VALUES (?,?,?,?) ON CONFLICT(backendId, spaceId, folderId) DO UPDATE SET rootPath=excluded.rootPath',
            [backendId, spaceId, folderId, rootPath]
        );
    }

    folderLinks(backendId: string, spaceId: string): FolderLink[] {
        return this.db
            .query('SELECT * FROM folder_links WHERE backendId=? AND spaceId=?')
            .all(backendId, spaceId) as FolderLink[];
    }

    linkChat(
        link: Omit<WorkerChatLink, 'folderId' | 'gitIdentity'> &
            Partial<Pick<WorkerChatLink, 'folderId' | 'gitIdentity'>>
    ): void {
        this.db.run(
            'INSERT OR IGNORE INTO chat_links (backendId, chatId, localChatId, projectId, folderId, gitIdentity) VALUES (?,?,?,?,?,?)',
            [
                link.backendId,
                link.chatId,
                link.localChatId,
                link.projectId,
                link.folderId ?? null,
                link.gitIdentity ?? null,
            ]
        );
    }

    chatLink(backendId: string, chatId: string): WorkerChatLink | undefined {
        return (
            (this.db
                .query('SELECT * FROM chat_links WHERE backendId=? AND chatId=?')
                .get(backendId, chatId) as WorkerChatLink | null) ?? undefined
        );
    }

    /** The backend chat a local chat executes, if it is a routed one. */
    chatOfLocal(localChatId: string): WorkerChatLink | undefined {
        return (
            (this.db.query('SELECT * FROM chat_links WHERE localChatId=?').get(localChatId) as WorkerChatLink | null) ??
            undefined
        );
    }

    /** An ordinary local chat recorded its work on a backend task: only its run status follows it there. */
    recordLocalTask(backendId: string, spaceId: string, localChatId: string, taskId: string): void {
        this.db.run('INSERT OR IGNORE INTO local_task_chats VALUES (?,?,?,?)', [
            backendId,
            spaceId,
            localChatId,
            taskId,
        ]);
    }

    /** The backend tasks a local chat recorded its work on. */
    localTasks(backendId: string, localChatId: string): string[] {
        return (
            this.db
                .query('SELECT taskId FROM local_task_chats WHERE backendId=? AND localChatId=? ORDER BY taskId')
                .all(backendId, localChatId) as { taskId: string }[]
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

    hasLocalTaskChats(): boolean {
        return this.db.query('SELECT 1 FROM local_task_chats LIMIT 1').get() !== null;
    }

    chatLinks(): WorkerChatLink[] {
        return this.db.query('SELECT * FROM chat_links').all() as WorkerChatLink[];
    }

    /**
     * Queues a transcript entry. An unsent change of the same item (or status) is replaced by a newer row, so the backend gets
     * the latest version and an acknowledgment of the older row never drops the newer one.
     */
    enqueueTranscript(backendId: string, chatId: string, key: string | null, entry: unknown): TranscriptRow {
        return this.db
            .transaction(() => {
                if (key) {
                    const older = this.db
                        .query('DELETE FROM transcript_outbox WHERE backendId=? AND chatId=? AND key=? RETURNING entry')
                        .get(backendId, chatId, key) as { entry: string } | null;
                    // The sender of a message is known once, at its first version: a newer version keeps it.
                    const actorUserId = older && (JSON.parse(older.entry) as { actorUserId?: string }).actorUserId;
                    if (actorUserId && !(entry as { actorUserId?: string }).actorUserId)
                        entry = { ...(entry as object), actorUserId };
                }
                return this.db
                    .query('INSERT INTO transcript_outbox (backendId, chatId, key, entry) VALUES (?,?,?,?) RETURNING *')
                    .get(backendId, chatId, key, JSON.stringify(entry)) as TranscriptRow;
            })
            .immediate();
    }

    transcriptOutbox(backendId: string): TranscriptRow[] {
        return this.db
            .query('SELECT * FROM transcript_outbox WHERE backendId=? ORDER BY seq')
            .all(backendId) as TranscriptRow[];
    }

    transcriptAcked(backendId: string, seq: number): void {
        this.db.run('DELETE FROM transcript_outbox WHERE backendId=? AND seq=?', [backendId, seq]);
    }

    /** Who sent a routed message, until its item appears in the chat's stream. */
    expectAuthor(localChatId: string, userId: string, text: string): void {
        this.db.run('INSERT INTO pending_authors (localChatId, userId, text) VALUES (?,?,?)', [
            localChatId,
            userId,
            text,
        ]);
    }

    /** The oldest routed sender of this text in the chat, taken once. */
    takeAuthor(localChatId: string, text: string): string | undefined {
        const row = this.db
            .query('SELECT seq, userId FROM pending_authors WHERE localChatId=? AND text=? ORDER BY seq LIMIT 1')
            .get(localChatId, text) as { seq: number; userId: string } | null;
        if (!row) return undefined;
        this.db.run('DELETE FROM pending_authors WHERE seq=?', [row.seq]);
        return row.userId;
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
        this.db.close();
    }
}
