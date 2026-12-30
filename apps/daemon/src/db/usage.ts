import { sumUsage, todayIn, USAGE_COUNTS } from '../domain/usage';
import { invalid } from '../errors';

import type { Database } from 'bun:sqlite';
import type { UsageQuery, UsageStatistics, UsageTotals } from '@clowdy/protocol';
import type { UsagePart } from '../domain/usage';

/** The full months before the current one that are kept by day. */
const MONTHS_BY_DAY = 3;

const columnOf = (count: string) => count.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
const COLUMNS = USAGE_COUNTS.map(columnOf);
const ADD = `
    ON CONFLICT(period, project_id, engine, model) DO UPDATE SET
    ${COLUMNS.map(column => `${column} = usage_totals.${column} + excluded.${column}`).join(', ')}
`;

/** The calendar day on this device, `2026-12-30`. */
const localDay = (date: Date) =>
    [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');

/**
 * Counts something that happened, in the same transaction as the change itself. It keeps no event, only the totals of the calendar day on this device, and
 * nothing is taken away when a chat, a run or a Space is deleted.
 */
export function recordUsage(
    db: Database,
    {
        projectId,
        at,
        engine,
        model,
        ...counts
    }: Partial<UsageTotals> & { projectId: string; at: number; engine?: string; model?: string }
): void {
    db.query(`
        INSERT INTO usage_totals (period, project_id, engine, model, ${COLUMNS.join(', ')})
        VALUES (?, ?, ?, ?, ${COLUMNS.map(() => '?').join(', ')})
        ${ADD}
    `).run(
        localDay(new Date(at)),
        projectId,
        engine ?? '',
        model ?? '',
        ...USAGE_COUNTS.map(count => counts[count] ?? 0)
    );
}

/** Folds the days of the months before the last `MONTHS_BY_DAY` into totals of the month. */
export function foldUsage(db: Database, now = Date.now()): void {
    const today = new Date(now);
    const month = localDay(new Date(today.getFullYear(), today.getMonth() - MONTHS_BY_DAY, 1)).slice(0, 7);
    db.transaction(() => {
        const folded = db
            .query(`
                INSERT INTO usage_totals (period, project_id, engine, model, ${COLUMNS.join(', ')})
                SELECT substr(period, 1, 7), project_id, engine, model, ${COLUMNS.map(column => `SUM(${column})`).join(', ')}
                FROM usage_totals WHERE length(period) = 10 AND period < ?
                GROUP BY 1, 2, 3, 4
                ${ADD}
            `)
            .run(month).changes;
        if (folded > 0) db.query('DELETE FROM usage_totals WHERE length(period) = 10 AND period < ?').run(month);
    }).immediate();
}

export type UsageRow = UsagePart & UsageTotals & { projectId: string };

export function usageRows(db: Database): UsageRow[] {
    return db
        .query<Omit<UsageRow, 'engine' | 'model'> & { engine: string; model: string }, []>(`
            SELECT period, project_id AS projectId, engine, model,
                ${USAGE_COUNTS.map(count => `${columnOf(count)} AS ${count}`).join(', ')}
            FROM usage_totals ORDER BY period, project_id, engine, model
        `)
        .all()
        .map(({ engine, model, ...row }) => ({ ...row, ...(engine && { engine }), ...(model && { model }) }));
}

export function usageSource(db: Database): Pick<UsageStatistics, 'sourceId' | 'startedAt'> {
    return db
        .query<{ sourceId: string; startedAt: number }, []>(
            'SELECT source_id AS sourceId, started_at AS startedAt FROM usage_source WHERE id = 1'
        )
        .get()!;
}

/** The usage of this device by calendar day, month, model and Space. */
export function usageStatistics(db: Database, { days, timeZone }: UsageQuery, now = Date.now()): UsageStatistics {
    const today = todayIn(timeZone, now);
    if (!today) throw invalid(`Unknown time zone: ${timeZone}`);
    const { spaces, ...sums } = sumUsage(usageRows(db), { today, days }, ({ projectId }) => projectId);
    const names = new Map(
        db
            .query<{ id: string; name: string }, []>('SELECT id, name FROM projects')
            .all()
            .map(({ id, name }) => [id, name])
    );
    return {
        ...usageSource(db),
        ...sums,
        spaces: [...spaces].map(([projectId, total]) => {
            const name = names.get(projectId);
            return { projectId, ...(name !== undefined && { name }), ...total };
        }),
    };
}
