/**
 * v47: the usage totals that the devices of an account sent. `value` is what a device counted in a period, as JSON without anything personal
 * (`usage.ts` checks every field of it).
 */
export const USAGE_SCHEMA = `
    CREATE TABLE IF NOT EXISTS usage_sources (
        userId TEXT NOT NULL REFERENCES users(id),
        sourceId TEXT NOT NULL,
        machineId TEXT NOT NULL,
        startedAt INTEGER NOT NULL,
        PRIMARY KEY(userId, sourceId)
    );
    CREATE TABLE IF NOT EXISTS usage_periods (
        userId TEXT NOT NULL REFERENCES users(id),
        sourceId TEXT NOT NULL,
        period TEXT NOT NULL,
        digest TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY(userId, sourceId, period)
    );
`;
