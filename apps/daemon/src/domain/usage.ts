import type { UsageModel, UsageSums, UsageTotals } from '@clowdy/protocol';

const DAY_MS = 86_400_000;

export const USAGE_COUNTS = [
    'inputTokens',
    'cacheInputTokens',
    'cacheReadTokens',
    'outputTokens',
    'costUsd',
    'chats',
    'threads',
    'messages',
    'runs',
    'worktrees',
] as const satisfies readonly (keyof UsageTotals)[];

/** What was counted in a period (`2026-12-30`, or `2026-08` once its days are folded) for one Space, agent and model. */
export interface UsagePart extends Partial<UsageTotals> {
    period: string;
    engine?: string;
    model?: string;
}

const noUsage = () => Object.fromEntries(USAGE_COUNTS.map(count => [count, 0])) as unknown as UsageTotals;

export function addUsage(total: Partial<UsageTotals>, part: Partial<UsageTotals>): void {
    for (const count of USAGE_COUNTS) total[count] = (total[count] ?? 0) + (part[count] ?? 0);
}

/** Today in the time zone, `2026-12-30`. Nothing for a time zone this computer does not know. */
export function todayIn(timeZone: string, now = Date.now()): string | undefined {
    try {
        const format = new Intl.DateTimeFormat('en-US', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        });
        const parts = Object.fromEntries(format.formatToParts(now).map(({ type, value }) => [type, value]));
        return `${parts.year}-${parts.month}-${parts.day}`;
    } catch {
        return undefined;
    }
}

/** Adds the parts up by day, month, model and Space, for the last `days` until `today` or for all time. `spaceOf` names the Space of a part. */
export function sumUsage<Part extends UsagePart>(
    parts: readonly Part[],
    { today, days }: { today: string; days?: number },
    spaceOf: (part: Part) => string
): Pick<UsageSums<unknown>, 'days' | 'months' | 'models'> & { spaces: Map<string, UsageTotals> } {
    const firstDay =
        days === undefined ? '' : new Date(Date.parse(today) - (days - 1) * DAY_MS).toISOString().slice(0, 10);
    const byDay = new Map<string, UsageTotals>();
    const byMonth = new Map<string, UsageTotals>();
    const byModel = new Map<string, UsageTotals & Pick<UsageModel, 'engine' | 'model'>>();
    const spaces = new Map<string, UsageTotals>();
    const count = <T extends UsageTotals>(totals: Map<string, T>, key: string, part: Part, empty: () => T) => {
        const total = totals.get(key) ?? empty();
        totals.set(key, total);
        addUsage(total, part);
    };

    for (const part of parts) {
        const isMonth = part.period.length === 7;
        if ((isMonth ? `${part.period}-01` : part.period) < firstDay) continue;

        if (isMonth) count(byMonth, part.period, part, noUsage);
        // The device can be a time zone ahead of the reader.
        else count(byDay, part.period > today ? today : part.period, part, noUsage);
        count(spaces, spaceOf(part), part, noUsage);
        if (part.inputTokens || part.outputTokens || part.costUsd) {
            const { engine, model } = part;
            count(byModel, `${engine ?? ''}\0${model ?? ''}`, part, () => ({
                ...noUsage(),
                ...(engine && { engine }),
                ...(model && { model }),
            }));
        }
    }

    const sorted = (totals: Map<string, UsageTotals>) => [...totals].sort(([a], [b]) => (a < b ? -1 : 1));
    return {
        days: sorted(byDay).map(([date, total]) => ({ date, ...total })),
        months: sorted(byMonth).map(([month, total]) => ({ month, ...total })),
        models: [...byModel.values()].map(
            ({ chats: _chats, threads: _threads, messages: _messages, runs: _runs, worktrees: _worktrees, ...model }) =>
                model
        ),
        spaces,
    };
}
