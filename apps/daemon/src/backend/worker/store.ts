import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { BackendId, BackendMachineId, BackendRequestEnvelope, BackendWorkerMessage } from '@clowdy/protocol';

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
        const path = join(dataDir, FILE);
        this.db = new Database(path, { create: true });
        chmodSync(path, 0o600);
        this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
            CREATE TABLE IF NOT EXISTS machine (id INTEGER PRIMARY KEY CHECK(id=1), machineKey TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS memberships (backendId TEXT PRIMARY KEY, url TEXT NOT NULL, machineId TEXT NOT NULL, token TEXT NOT NULL, ca TEXT, createdAt INTEGER NOT NULL);
            CREATE TABLE IF NOT EXISTS project_links (projectId TEXT PRIMARY KEY, backendId TEXT NOT NULL REFERENCES memberships(backendId) ON DELETE CASCADE, spaceId TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS receipts (backendId TEXT NOT NULL, id TEXT NOT NULL, op TEXT NOT NULL,
                state TEXT NOT NULL CHECK(state IN ('accepted','completed','failed')), result TEXT, resultAcked INTEGER NOT NULL DEFAULT 0,
                createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(backendId, id));
        `);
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
