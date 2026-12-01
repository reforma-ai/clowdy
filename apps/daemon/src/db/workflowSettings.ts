import type { Database } from 'bun:sqlite';

/** The configured default is used until a user sets a value. */
export function readWorkflowConcurrency(db: Database, fallback: number): number {
    const raw = db
        .query<{ value: string }, []>("SELECT value FROM app_settings WHERE key = 'workflowMaxConcurrentAgents'")
        .get()?.value;
    if (raw === undefined) return fallback;
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value < 1 || value > 64)
        throw new Error('Workflow concurrency could not be read');
    return value;
}

export function writeWorkflowConcurrency(db: Database, value: number): number {
    db.query(
        "INSERT INTO app_settings (key, value) VALUES ('workflowMaxConcurrentAgents', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).run(String(value));
    return value;
}
