import type { Database } from 'bun:sqlite';

/** A run that a collaboration backend started on this device, or took back before it began. */
export interface CloudAutomationRun {
    runId: string;
    backendId: string;
    /** Absent for one that was only ever taken back. */
    spaceId?: string;
    stoppedAt?: number;
}

interface CloudRunRow {
    run_id: string;
    backend_id: string;
    space_id: string | null;
    stopped_at: number | null;
}

export function cloudAutomationRun(db: Database, runId: string): CloudAutomationRun | undefined {
    const row = db.query('SELECT * FROM automation_cloud_runs WHERE run_id = ?').get(runId) as CloudRunRow | null;
    if (!row) return undefined;
    return {
        runId: row.run_id,
        backendId: row.backend_id,
        ...(row.space_id !== null && { spaceId: row.space_id }),
        ...(row.stopped_at !== null && { stoppedAt: row.stopped_at }),
    };
}

export function insertCloudAutomationRun(
    db: Database,
    { runId, backendId, spaceId }: Required<Pick<CloudAutomationRun, 'runId' | 'backendId' | 'spaceId'>>,
    now: number
): void {
    db.query('INSERT INTO automation_cloud_runs (run_id, backend_id, space_id, created_at) VALUES (?, ?, ?, ?)').run(
        runId,
        backendId,
        spaceId,
        now
    );
}

/** From now on a start with this ID is refused. */
export function markCloudAutomationRunStopped(
    db: Database,
    { runId, backendId }: Pick<CloudAutomationRun, 'runId' | 'backendId'>,
    now: number
): void {
    db.query(`
        INSERT INTO automation_cloud_runs (run_id, backend_id, stopped_at, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (run_id) DO UPDATE SET stopped_at = coalesce(automation_cloud_runs.stopped_at, excluded.stopped_at)
    `).run(runId, backendId, now, now);
}
