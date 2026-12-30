import { invalid } from '../errors';

import type { Database } from 'bun:sqlite';
import type { UsageQuery, UsageStatistics, UsageTotals } from '@clowdy/protocol';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** Every time zone is a whole number of quarters of an hour from UTC, so a slot is always inside one calendar day. */
const SLOT_MS = 900_000;

interface UsageRow {
    slot: number;
    project_id: string;
    engine: string | null;
    model: string | null;
    input_tokens: number;
    cache_input_tokens: number;
    cache_read_tokens: number;
    output_tokens: number;
    cost_usd: number;
    chats: number;
    threads: number;
    messages: number;
    runs: number;
    worktrees: number;
}

const noUsage = (): UsageTotals => ({
    inputTokens: 0,
    cacheInputTokens: 0,
    cacheReadTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    chats: 0,
    threads: 0,
    messages: 0,
    runs: 0,
    worktrees: 0,
});

function add(total: UsageTotals, row: UsageRow): void {
    total.inputTokens += row.input_tokens;
    total.cacheInputTokens += row.cache_input_tokens;
    total.cacheReadTokens += row.cache_read_tokens;
    total.outputTokens += row.output_tokens;
    total.costUsd += row.cost_usd;
    total.chats += row.chats;
    total.threads += row.threads;
    total.messages += row.messages;
    total.runs += row.runs;
    total.worktrees += row.worktrees;
}

/** Says the calendar day of a moment in the time zone, `2026-12-30`. */
function calendar(timeZone: string): (at: number) => string {
    let format: Intl.DateTimeFormat;
    try {
        format = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    } catch {
        throw invalid(`Unknown time zone: ${timeZone}`);
    }
    return at => {
        const parts = Object.fromEntries(format.formatToParts(at).map(({ type, value }) => [type, value]));
        return `${parts.year}-${parts.month}-${parts.day}`;
    };
}

/** Sums the activity journal by calendar day, model and Space. */
export function usageStatistics(db: Database, { days, timeZone }: UsageQuery, now = Date.now()): UsageStatistics {
    const dayOf = calendar(timeZone);
    const firstDay =
        days === undefined
            ? undefined
            : new Date(Date.parse(dayOf(now)) - (days - 1) * DAY_MS).toISOString().slice(0, 10);
    // A day of a clock change has 25 hours. What is read too much is left out by its day below.
    const since = days === undefined ? 0 : now - days * DAY_MS - HOUR_MS;
    const { started_at: startedAt } = db
        .query<{ started_at: number }, []>('SELECT started_at FROM activity_collection WHERE id = 1')
        .get()!;
    const rows = db
        .query<UsageRow, [number, number]>(`
            SELECT at / ? AS slot, project_id,
                CASE WHEN kind = 'run.usage' THEN json_extract(data, '$.engine') END AS engine,
                CASE WHEN kind = 'run.usage' THEN json_extract(data, '$.model') END AS model,
                COALESCE(SUM(json_extract(data, '$.inputTokens')), 0) AS input_tokens,
                COALESCE(SUM(json_extract(data, '$.cacheInputTokens')), 0) AS cache_input_tokens,
                COALESCE(SUM(json_extract(data, '$.cacheReadTokens')), 0) AS cache_read_tokens,
                COALESCE(SUM(json_extract(data, '$.outputTokens')), 0) AS output_tokens,
                COALESCE(SUM(json_extract(data, '$.costUsd')), 0) AS cost_usd,
                SUM(kind = 'chat.created') AS chats,
                SUM(kind = 'chat.created' AND json_extract(data, '$.chatKind') IN ('thread', 'workflow')) AS threads,
                SUM(kind = 'chat.message') AS messages,
                SUM(kind = 'run.created') AS runs,
                SUM(kind = 'workspace.ready') AS worktrees
            FROM activity_events
            WHERE at >= ? AND kind IN ('chat.created', 'chat.message', 'run.created', 'run.usage', 'workspace.ready')
            GROUP BY 1, 2, 3, 4
        `)
        .all(SLOT_MS, since);
    const names = new Map(
        db
            .query<{ id: string; name: string }, []>('SELECT id, name FROM projects')
            .all()
            .map(({ id, name }) => [id, name])
    );

    const slotDays = new Map<number, string>();
    const byDay = new Map<string, UsageTotals>();
    const byModel = new Map<string, UsageTotals & { engine?: string; model?: string }>();
    const bySpace = new Map<string, UsageTotals>();
    const totalOf = <T extends UsageTotals>(totals: Map<string, T>, key: string, make: () => T): T => {
        let total = totals.get(key);
        if (!total) {
            total = make();
            totals.set(key, total);
        }
        return total;
    };

    for (const row of rows) {
        let date = slotDays.get(row.slot);
        if (date === undefined) {
            date = dayOf(row.slot * SLOT_MS);
            slotDays.set(row.slot, date);
        }
        if (firstDay !== undefined && date < firstDay) continue;

        add(totalOf(byDay, date, noUsage), row);
        add(totalOf(bySpace, row.project_id, noUsage), row);
        if (row.input_tokens > 0 || row.output_tokens > 0 || row.cost_usd > 0) {
            const { engine, model } = row;
            const make = () => ({ ...noUsage(), ...(engine && { engine }), ...(model && { model }) });
            add(totalOf(byModel, `${engine ?? ''}\0${model ?? ''}`, make), row);
        }
    }

    return {
        startedAt,
        days: [...byDay].map(([date, total]) => ({ date, ...total })).sort((a, b) => (a.date < b.date ? -1 : 1)),
        models: [...byModel.values()].map(
            ({ engine, model, inputTokens, cacheInputTokens, cacheReadTokens, outputTokens, costUsd }) => ({
                ...(engine && { engine }),
                ...(model && { model }),
                inputTokens,
                cacheInputTokens,
                cacheReadTokens,
                outputTokens,
                costUsd,
            })
        ),
        spaces: [...bySpace].map(([projectId, total]) => {
            const name = names.get(projectId);
            return { projectId, ...(name !== undefined && { name }), ...total };
        }),
    };
}
