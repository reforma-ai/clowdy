import { describe, expect, it } from 'vitest';

import {
    combineUsage,
    formatMetric,
    historyOf,
    modelTitle,
    pickedBar,
    rangeOf,
    rankModels,
    rankSpaces,
    shortLabel,
    stepUsage,
    sumUsage,
    usageBars,
    usageTicks,
} from './usageView';

import type { UsageChoice, UsagePeriod, UsageSource, UsageSpaceEntry } from './usageView';

const at = (date: string) => new Date(`${date}T12:00:00`).getTime();
const NOW = at('2026-12-30');
const source = (startedAt: string, counts: Record<string, number>): UsageSource => ({
    startedAt: at(startedAt),
    counts: Object.entries(counts).map(([period, messages]) => ({ period, messages })),
});
const barsOf = (sources: readonly UsageSource[], choice: UsageChoice) => {
    const range = rangeOf(choice, NOW);
    return usageBars(combineUsage(sources, range, NOW), range);
};
const now = (period: UsagePeriod): UsageChoice => ({ period, back: 0 });

describe('rangeOf', () => {
    it.each<[UsagePeriod, number, string | undefined, string]>([
        [7, 0, '2026-12-24', '2026-12-30'],
        [7, 1, '2026-12-17', '2026-12-23'],
        [30, 0, '2026-12-01', '2026-12-30'],
        ['month', 0, '2026-12-01', '2026-12-30'],
        ['month', 1, '2026-11-01', '2026-11-30'],
        ['month', 12, '2025-12-01', '2025-12-31'],
        ['year', 0, '2026-01-01', '2026-12-30'],
        ['year', 1, '2025-01-01', '2025-12-31'],
        ['all', 0, undefined, '2026-12-30'],
    ])('%s, %i back', (period, back, from, to) => {
        expect(rangeOf({ period, back }, NOW)).toEqual({ ...(from && { from }), to });
    });
});

describe('combineUsage', () => {
    const range = { from: '2026-12-19', to: '2026-12-30' };

    it('adds the same days and models of two devices, and leaves out what is before the range', () => {
        const spent = { engine: 'claude', model: 'opus', inputTokens: 10, costUsd: 2 };
        const mac = source('2026-12-20', { '2026-12-21': 2 });
        const usage = combineUsage(
            [
                { ...mac, counts: [...mac.counts, { period: '2026-12-21', ...spent }] },
                {
                    startedAt: at('2026-12-18'),
                    counts: [
                        { period: '2026-12-18', messages: 100 },
                        { period: '2026-12-21', messages: 3, ...spent },
                    ],
                },
            ],
            range,
            NOW
        );

        expect(usage.startedAt).toBe(at('2026-12-18'));
        expect(usage.total).toMatchObject({ messages: 5, inputTokens: 20 });
        expect(usage.days).toMatchObject([{ date: '2026-12-21', messages: 5 }]);
        expect(usage.models.find(({ model }) => model)).toMatchObject({ inputTokens: 20, costUsd: 4 });
    });

    it('counts a day the window has not reached as today', () => {
        const usage = combineUsage([source('2026-12-20', { '2026-12-30': 1, '2026-12-31': 2 })], range, NOW);
        expect(usage.days).toMatchObject([{ date: '2026-12-30', messages: 3 }]);
    });

    it('adds pull requests and agent pull requests across devices', () => {
        const usage = combineUsage(
            [
                {
                    startedAt: at('2026-12-20'),
                    counts: [{ period: '2026-12-29', pullRequests: 3, agentPullRequests: 2 }],
                },
                {
                    startedAt: at('2026-12-20'),
                    counts: [{ period: '2026-12-29', pullRequests: 1, agentPullRequests: 0 }],
                },
            ],
            range,
            NOW
        );
        expect(usage.total).toMatchObject({ pullRequests: 4, agentPullRequests: 2 });
        expect(usage.days).toMatchObject([{ date: '2026-12-29', pullRequests: 4, agentPullRequests: 2 }]);
    });
});

describe('usageBars', () => {
    it('keeps a bar for a quiet day of the period', () => {
        const { unit, bars } = barsOf([source('2026-11-01', { '2026-12-28': 4 })], now(7));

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
        expect(combineUsage([], rangeOf(now(7), NOW))).toMatchObject({ startedAt: undefined, total: { messages: 0 } });
        expect(barsOf([], now(7)).bars).toHaveLength(7);
        expect(barsOf([], now('all')).bars).toHaveLength(30);
    });

    it('has no bars for the time before anything was collected', () => {
        expect(barsOf([source('2026-12-28', {})], now(30)).bars.map(({ from }) => from)).toEqual([
            '2026-12-28',
            '2026-12-29',
            '2026-12-30',
        ]);
        // A whole period before it is still drawn.
        expect(barsOf([source('2026-12-28', {})], { period: 7, back: 1 }).bars).toHaveLength(7);
    });

    it('has a bar for today when the clock of the only device is ahead', () => {
        expect(barsOf([source('2026-12-31', {})], now('all')).bars).toMatchObject([{ from: '2026-12-30' }]);
    });

    it('keeps the picked week when a device with an earlier start answers', () => {
        const late = source('2026-10-15', {});
        const choice = { ...now('all'), picked: '2026-10-15' };
        expect(pickedBar(barsOf([late], choice).bars, choice)).toMatchObject({ from: '2026-10-15' });
        expect(pickedBar(barsOf([late, source('2026-10-01', {})], choice).bars, choice)).toMatchObject({
            from: '2026-10-12',
            to: '2026-10-18',
        });
    });

    it('counts by weeks from Monday, and by months once weeks are too many', () => {
        const weeks = barsOf([source('2026-10-01', { '2026-12-21': 1, '2026-12-27': 2 })], now('all'));

        expect(weeks.unit).toBe('week');
        expect(weeks.bars.at(-1)).toMatchObject({ from: '2026-12-28', to: '2026-12-30', messages: 0 });
        expect(weeks.bars.at(-2)).toMatchObject({ from: '2026-12-21', to: '2026-12-27', messages: 3 });

        const months = barsOf([source('2025-01-10', { '2026-12-01': 1, '2026-12-29': 2 })], now('all'));

        expect(months.unit).toBe('month');
        expect(months.bars).toHaveLength(24);
        expect(months.bars.at(-1)).toMatchObject({ from: '2026-12-01', messages: 3 });
    });

    it('has a bar for each month once a device keeps older ones as a whole', () => {
        const { unit, bars } = barsOf(
            [
                source('2026-07-20', { '2026-07': 5, '2026-08': 6, '2026-09-02': 1, '2026-12-30': 2 }),
                // Another device has not folded its August yet.
                source('2026-08-01', { '2026-08-01': 10, '2026-08-31': 20 }),
            ],
            now('year')
        );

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

describe('stepUsage', () => {
    const step = (sources: readonly UsageSource[], choice: UsageChoice, direction: -1 | 1) =>
        stepUsage(choice, direction, historyOf(sources), of => barsOf(sources, of).bars, NOW);
    const short = [source('2026-12-18', { '2026-12-18': 1 })];

    it('goes by whole periods, from today to the first day that is known', () => {
        expect(step(short, now(7), 1)).toBeUndefined();
        expect(step(short, now(7), -1)).toEqual({ period: 7, back: 1 });
        expect(step(short, { period: 7, back: 1 }, -1)).toBeUndefined();
        expect(step(short, { period: 7, back: 1 }, 1)).toEqual(now(7));
        expect(step(short, now('month'), -1)).toBeUndefined();
        expect(step(short, now('all'), -1)).toBeUndefined();
        expect(step([], now(7), -1)).toBeUndefined();
    });

    it('goes by bars while one is picked, and on into the period beside it', () => {
        expect(step(short, { ...now(7), picked: '2026-12-30' }, 1)).toBeUndefined();
        expect(step(short, { ...now(7), picked: '2026-12-30' }, -1)).toEqual({ ...now(7), picked: '2026-12-29' });
        expect(step(short, { ...now(7), picked: '2026-12-24' }, -1)).toEqual({
            period: 7,
            back: 1,
            picked: '2026-12-23',
        });
        expect(step(short, { period: 7, back: 1, picked: '2026-12-23' }, 1)).toEqual({
            ...now(7),
            picked: '2026-12-24',
        });
        expect(step(short, { period: 7, back: 1, picked: '2026-12-18' }, -1)).toBeUndefined();
    });

    it('does not cut days out of a month that is kept as a whole', () => {
        const long = [source('2026-07-20', { '2026-08': 6, '2026-09-02': 1 })];

        expect(step(long, { period: 30, back: 3 }, -1)).toBeUndefined();
        expect(step(long, { period: 'month', back: 3 }, -1)).toEqual({ period: 'month', back: 4 });
        expect(barsOf(long, { period: 'month', back: 4 })).toMatchObject({ unit: 'month', bars: [{ messages: 6 }] });
    });
});

describe('labels', () => {
    it('names the year only where it is needed', () => {
        const label = (from: string, to: string, isMonths = false) => shortLabel({ from, to }, isMonths, NOW);
        expect(label('2026-12-27', '2026-12-27')).toBe('27 Dec');
        expect(label('2026-12-17', '2026-12-23')).toMatch(/^17\s?–\s?23 Dec$/);
        expect(label('2025-12-27', '2025-12-27')).toBe('27 Dec 2025');
        expect(label('2026-10-01', '2026-10-31', true)).toBe('Oct 2026');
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
