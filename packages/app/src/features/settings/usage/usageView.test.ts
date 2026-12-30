import { describe, expect, it } from 'vitest';

import {
    combineUsage,
    daysOf,
    formatMetric,
    modelTitle,
    rankModels,
    rankSpaces,
    sumUsage,
    usageBars,
    usageTicks,
} from './usageView';

import type { UsageStatistics } from '@clowdy/protocol';
import type { UsagePeriod, UsageSpaceEntry } from './usageView';

const at = (date: string) => new Date(`${date}T12:00:00`).getTime();
const day = (date: string, messages: number) => ({ date, ...sumUsage([{ messages }]) });
const journal = (startedAt: string, days: UsageStatistics['days']): UsageStatistics => ({
    sourceId: startedAt,
    startedAt: at(startedAt),
    days,
    months: [],
    models: [],
    spaces: [],
});

describe('combineUsage', () => {
    it('adds the same days and models of two devices', () => {
        const model = {
            engine: 'claude',
            model: 'opus',
            inputTokens: 10,
            cacheInputTokens: 10,
            cacheReadTokens: 5,
            outputTokens: 1,
            costUsd: 2,
        };
        const usage = combineUsage([
            { ...journal('2026-12-20', [day('2026-12-21', 2)]), models: [model] },
            { ...journal('2026-12-18', [day('2026-12-19', 1), day('2026-12-21', 3)]), models: [model] },
        ]);

        expect(usage.startedAt).toBe(at('2026-12-18'));
        expect(usage.total.messages).toBe(6);
        expect(usage.days.map(({ date, messages }) => [date, messages])).toEqual([
            ['2026-12-19', 1],
            ['2026-12-21', 5],
        ]);
        expect(usage.models).toMatchObject([{ inputTokens: 20, costUsd: 4 }]);
    });
});

describe('usageBars', () => {
    const now = at('2026-12-30');
    const barsOf = (usage: UsageStatistics, period: UsagePeriod) => usageBars(combineUsage([usage]), period, now);

    it('keeps a bar for a quiet day of the period', () => {
        const { unit, bars } = barsOf(journal('2026-11-01', [day('2026-12-28', 4)]), 7);

        expect(unit).toBe('day');
        expect(bars.map(({ from }) => from)).toEqual([
            '2026-12-24',
            '2026-12-25',
            '2026-12-26',
            '2026-12-27',
            '2026-12-28',
            '2026-12-29',
            '2026-12-30',
        ]);
        expect(bars.map(({ messages }) => messages)).toEqual([0, 0, 0, 0, 4, 0, 0]);
    });

    it('is as long as the period and empty when no device could be read', () => {
        const nothing = combineUsage([]);

        expect(nothing).toMatchObject({ startedAt: undefined, total: { messages: 0 } });
        expect(usageBars(nothing, 7, now).bars).toHaveLength(7);
        expect(usageBars(nothing, 'all', now).bars).toHaveLength(30);
    });

    it('has no bars for the time before anything was collected', () => {
        expect(barsOf(journal('2026-12-28', []), 30).bars.map(({ from }) => from)).toEqual([
            '2026-12-28',
            '2026-12-29',
            '2026-12-30',
        ]);
    });

    it('counts by weeks from Monday, and by months once weeks are too many', () => {
        const weeks = barsOf(journal('2026-10-01', [day('2026-12-21', 1), day('2026-12-27', 2)]), 'all');

        expect(weeks.unit).toBe('week');
        expect(weeks.bars.at(-1)).toMatchObject({ from: '2026-12-28', to: '2026-12-30', messages: 0 });
        expect(weeks.bars.at(-2)).toMatchObject({ from: '2026-12-21', to: '2026-12-27', messages: 3 });

        const months = barsOf(journal('2025-01-10', [day('2026-12-01', 1), day('2026-12-29', 2)]), 'all');

        expect(months.unit).toBe('month');
        expect(months.bars).toHaveLength(24);
        expect(months.bars.at(-1)).toMatchObject({ from: '2026-12-01', messages: 3 });
    });

    it('covers this month and the eleven before it in a year', () => {
        expect(daysOf('year', now)).toBe(364);
        expect(daysOf('year', at('2026-03-31'))).toBe(365);
        expect(daysOf('all', now)).toBeUndefined();
    });

    it('has a bar for each month once a device keeps older ones as a whole', () => {
        const months = [
            { month: '2026-07', ...sumUsage([{ messages: 5 }]) },
            { month: '2026-08', ...sumUsage([{ messages: 6 }]) },
        ];
        const usage = combineUsage([
            { ...journal('2026-07-20', [day('2026-09-02', 1), day('2026-12-30', 2)]), months },
            // Another device has not folded its August yet.
            journal('2026-08-01', [day('2026-08-01', 10), day('2026-08-31', 20)]),
        ]);
        const { unit, bars } = usageBars(usage, 'year', now);

        expect(usage.total.messages).toBe(44);
        expect(unit).toBe('month');
        expect(bars.map(({ from, messages }) => [from, messages])).toEqual([
            ['2026-07-01', 5],
            ['2026-08-01', 36],
            ['2026-09-01', 1],
            ['2026-10-01', 0],
            ['2026-11-01', 0],
            ['2026-12-01', 2],
        ]);
    });
});

describe('usageTicks', () => {
    it('ends at the first round number that is not below the highest bar', () => {
        expect(usageTicks(1.35e9, 'tokens')).toEqual([0, 5e8, 1e9, 1.5e9]);
        expect(usageTicks(7, 'chats')).toEqual([0, 2, 4, 6, 8]);
        expect(usageTicks(400, 'cost')).toEqual([0, 100, 200, 300, 400]);
        expect(usageTicks(0, 'chats')).toEqual([0]);
    });

    it('names every line apart when the cost is a few cents', () => {
        const labels = (highest: number) => usageTicks(highest, 'cost').map(tick => formatMetric('cost', tick));

        expect(labels(0.02)).toEqual(['$0', '$0.01', '$0.02']);
        expect(labels(0.004)).toEqual(['$0', '$0.01']);
        expect(labels(0.1)).toEqual(['$0', '$0.03', '$0.06', '$0.09', '$0.12']);
        expect(formatMetric('cost', 0.004)).toBe('<$0.01');
    });

    it('has no fractions of a chat', () => {
        expect(usageTicks(1, 'chats')).toEqual([0, 1]);
        expect(usageTicks(9, 'chats')).toEqual([0, 3, 6, 9]);
    });
});

describe('modelTitle', () => {
    it.each([
        ['claude-opus-5-6', 'Opus 5.6'],
        ['gpt-6.2-sol', 'GPT-6.2 Sol'],
        ['gemini-4-hydrogen', 'Gemini 4 Hydrogen'],
        ['opus', 'Opus'],
        ['anthropic/claude-opus-5-6', 'anthropic/claude-opus-5-6'],
        ['claude-opus-5-6[1m]', 'claude-opus-5-6[1m]'],
    ])('writes %s as %s', (id, title) => expect(modelTitle(id)).toBe(title));
});

describe('rankings', () => {
    it('puts the tail of the models into one row and leaves out models without the count', () => {
        const models = Array.from({ length: 12 }, (_, index) => ({
            engine: 'codex',
            model: `model-${index}`,
            inputTokens: index * 10,
            cacheInputTokens: 0,
            cacheReadTokens: 0,
            outputTokens: 0,
            costUsd: 0,
        }));
        const rows = rankModels(models, 'tokens');

        expect(rows).toHaveLength(9);
        expect(rows[0]).toMatchObject({ value: 110 });
        expect(rows.at(-1)).toMatchObject({ name: 'Other models', value: 60 });
        expect(rankModels(models, 'cost')).toEqual([]);
    });

    it('joins the Space two devices share, and tells apart two that only share a name', () => {
        const space = (id: string, name: string | undefined, device: string, chats: number): UsageSpaceEntry => ({
            id,
            projectId: id,
            name,
            device,
            ...sumUsage([{ chats }]),
        });
        const rows = rankSpaces(
            [
                space('site', 'Website', 'Mac', 5),
                space('site', 'Website', 'Server', 4),
                space('mac', 'Personal', 'Mac', 3),
                space('server', 'Personal', 'Server', 2),
                space('gone', undefined, 'Mac', 1),
            ],
            'chats'
        );

        expect(rows.map(({ name, value }) => [name, value])).toEqual([
            ['Website', 9],
            ['Personal (Mac)', 3],
            ['Personal (Server)', 2],
            ['Removed Spaces', 1],
        ]);
    });
});
