import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

import { formatTokens } from '../../../shared/tokens';

import type { UsageCount, UsageTotals } from '@clowdy/protocol';

/** What a tile counts and the chart shows. */
export const USAGE_METRICS = ['tokens', 'cost', 'pullRequests', 'chats', 'messages', 'runs', 'worktrees'] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

/** What the chart covers: so many calendar days, a calendar month, a month with the eleven before it, or everything collected. */
export type UsagePeriod = 7 | 30 | 'month' | 'year' | 'all';

export interface UsageChoice {
    period: UsagePeriod;
    /** How many periods before the current one. */
    back: number;
    /** A day of the bar that alone is counted. The chart keeps the bars around it. */
    picked?: string;
}

/** Calendar days, both ends included. Without `from` it starts with the first that is known. */
export interface UsageRange {
    from?: string;
    to: string;
}

/** Above so many days a bar is a week, and above so many weeks a month: more bars would be too thin to tell apart. */
const MAX_BARS = 62;
/** The rows of a ranking before the rest goes into one. */
const MAX_RANKS = 8;
const DAY_MS = 86_400_000;
const CENT = 0.01;

type Counts = Partial<UsageTotals>;

export function metricValue(metric: UsageMetric, total: Counts): number {
    switch (metric) {
        case 'tokens':
            return (total.inputTokens ?? 0) + (total.outputTokens ?? 0);
        case 'cost':
            return total.costUsd ?? 0;
        default:
            return total[metric] ?? 0;
    }
}

export function metricLabel(metric: UsageMetric): string {
    switch (metric) {
        case 'tokens':
            return m.desktop_usage_tokens();
        case 'cost':
            return m.desktop_usage_cost();
        case 'chats':
            return m.desktop_workspace_chats();
        case 'messages':
            return m.desktop_usage_messages();
        case 'runs':
            return m.desktop_usage_runs();
        case 'worktrees':
            return 'Worktrees';
        case 'pullRequests':
            return m.desktop_usage_pull_requests();
    }
}

export function formatMetric(metric: UsageMetric, value: number): string {
    if (metric === 'tokens') return formatTokens(value);
    if (metric !== 'cost') return new Intl.NumberFormat(getLocale()).format(value);
    if (value > 0 && value < CENT / 2) return `<${formatMetric(metric, CENT)}`;
    const digits = value > 0 && value < 100 && !Number.isInteger(value) ? 2 : 0;
    return new Intl.NumberFormat(getLocale(), {
        style: 'currency',
        currency: 'USD',
        currencyDisplay: 'narrowSymbol',
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
    }).format(value);
}

const TOTAL_KEYS = [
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
    'pullRequests',
    'agentPullRequests',
] as const satisfies readonly (keyof UsageTotals)[];

export function sumUsage(parts: readonly Counts[]): UsageTotals {
    return Object.fromEntries(
        TOTAL_KEYS.map(key => [key, parts.reduce((sum, part) => sum + (part[key] ?? 0), 0)])
    ) as unknown as UsageTotals;
}

function grouped<T extends Counts>(items: readonly T[], keyOf: (item: T) => string): [string, T[]][] {
    const groups = new Map<string, T[]>();
    for (const item of items) {
        const key = keyOf(item);
        const group = groups.get(key);
        if (group) group.push(item);
        else groups.set(key, [item]);
    }
    return [...groups];
}

/** What was counted in the days of the range. A month that is no longer kept by day belongs to the range that has its first day. */
export function countsIn<Count extends UsageCount>(
    counts: readonly Count[],
    { from = '', to }: UsageRange,
    now = Date.now()
): Count[] {
    const today = localDate(now);
    return counts.flatMap(count => {
        const isDay = count.period.length > 7;
        // A device can be a time zone ahead of the window.
        const period = isDay && count.period > today ? today : count.period;
        const day = firstDayOf(period);
        return day >= from && day <= to ? [{ ...count, period }] : [];
    });
}

const firstDayOf = (period: string) => (period.length > 7 ? period : `${period}-01`);

export interface UsageModel extends Counts {
    engine?: string;
    model?: string;
}

export interface CombinedUsage {
    /** Absent when no device could be read. */
    startedAt?: number;
    total: UsageTotals;
    /** By calendar day, or by the first day of a month that is no longer kept by day. */
    days: (UsageTotals & { date: string })[];
    hasMonths: boolean;
    models: UsageModel[];
}

export interface UsageSource {
    startedAt: number;
    counts: readonly UsageCount[];
}

/** The totals of several devices as one. Spaces are combined apart, since only the window knows which of them are the same (`rankSpaces`). */
export function combineUsage(sources: readonly UsageSource[], range: UsageRange, now = Date.now()): CombinedUsage {
    const counts = countsIn(
        sources.flatMap(source => source.counts),
        range,
        now
    );
    return {
        startedAt: sources.length > 0 ? Math.min(...sources.map(source => source.startedAt)) : undefined,
        total: sumUsage(counts),
        days: grouped(counts, ({ period }) => firstDayOf(period)).map(([date, same]) => ({ date, ...sumUsage(same) })),
        hasMonths: counts.some(({ period }) => period.length === 7),
        models: grouped(counts, ({ engine, model }) => `${engine ?? ''}\0${model ?? ''}`).map(([, same]) => {
            const { engine, model } = same[0]!;
            return { engine, model, ...sumUsage(same) };
        }),
    };
}

/** The totals of each of the keys, a Space for one. */
export function totalsBy<Count extends UsageCount>(
    counts: readonly Count[],
    keyOf: (count: Count) => string
): [string, UsageTotals][] {
    return grouped(counts, keyOf).map(([key, same]) => [key, sumUsage(same)]);
}

/** The calendar day of a moment in the time zone of the window, `2026-12-30`. */
export function localDate(at: number): string {
    const date = new Date(at);
    const two = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

const addDays = (date: string, days: number) => new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

/** The first day of the month that is so many months after the month of the date. */
const monthStart = (date: string, months: number) =>
    new Date(Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1 + months, 1)).toISOString().slice(0, 10);

/** The days of the chart. The current period ends today. */
export function rangeOf({ period, back }: UsageChoice, now = Date.now()): UsageRange {
    const today = localDate(now);
    if (period === 'all') return { to: today };
    if (typeof period === 'number') {
        const to = addDays(today, -back * period);
        return { from: addDays(to, 1 - period), to };
    }
    const months = period === 'year' ? 12 : 1;
    const end = addDays(monthStart(today, 1 - back * months), -1);
    return { from: monthStart(today, 1 - months - back * months), to: end < today ? end : today };
}

/** How far back the page can go. */
export interface UsageHistory {
    /** The first day anything is known of. Absent when no device could be read. */
    first?: string;
    /** Set when older days are only kept as months: the first day after them. */
    byDaySince?: string;
}

export function historyOf(sources: readonly UsageSource[]): UsageHistory {
    const periods = sources.flatMap(({ counts }) => counts.map(({ period }) => period));
    const [first] = [...sources.map(({ startedAt }) => localDate(startedAt)), ...periods.map(firstDayOf)].sort();
    const lastMonth = periods
        .filter(period => period.length === 7)
        .sort()
        .at(-1);
    return { first, ...(lastMonth && { byDaySince: monthStart(lastMonth, 1) }) };
}

/** Whether anything can be told of the period. One of so many days cannot be cut out of whole months. */
export function isKnown(choice: UsageChoice, { first, byDaySince = '' }: UsageHistory, now = Date.now()): boolean {
    const { from = '', to } = rangeOf(choice, now);
    if (first === undefined || to < first) return false;
    return typeof choice.period !== 'number' || from >= byDaySince;
}

/** The bar that is picked. More devices can answer after it was, and the bars then start on other days. */
export const pickedBar = (bars: readonly UsageBar[], { picked }: UsageChoice): UsageBar | undefined =>
    picked === undefined ? undefined : bars.find(({ from, to }) => from <= picked && picked <= to);

/**
 * The choice before (-1) or after (1) this one: the next bar while one is picked, which can be in the next period, else the next period. Nothing at the
 * end of what is known.
 */
export function stepUsage(
    choice: UsageChoice,
    direction: -1 | 1,
    history: UsageHistory,
    barsOf: (choice: UsageChoice) => readonly UsageBar[],
    now = Date.now()
): UsageChoice | undefined {
    const bars = choice.picked === undefined ? [] : barsOf(choice);
    const current = pickedBar(bars, choice);
    const index = current ? bars.indexOf(current) : -1;
    const bar = index < 0 ? undefined : bars[index + direction];
    if (bar) return { ...choice, picked: bar.from };

    const next: UsageChoice = { period: choice.period, back: choice.back - direction };
    if (choice.period === 'all' || next.back < 0 || (direction < 0 && !isKnown(next, history, now))) return undefined;
    return index < 0 ? next : { ...next, picked: barsOf(next).at(direction < 0 ? -1 : 0)?.from };
}

export interface UsageBar extends UsageTotals {
    /** The first and the last calendar day the bar stands for. */
    from: string;
    to: string;
}

export interface UsageBars {
    unit: 'day' | 'week' | 'month';
    bars: UsageBar[];
}

/** The bars of a range, oldest first and with no gap for a quiet day. Days before anything was collected get no bar: nothing is known of them. */
export function usageBars({ startedAt, days, hasMonths }: CombinedUsage, range: UsageRange): UsageBars {
    // With nothing read the chart is empty, and still as long as the period.
    const known = startedAt === undefined ? addDays(range.to, -29) : localDate(startedAt);
    const isWhole = range.from !== undefined && (startedAt === undefined || known < range.from || known > range.to);
    // The clock of a device can be ahead.
    const first = [isWhole ? range.from! : known, range.to, ...days.map(({ date }) => date)].sort()[0]!;
    const byDate = new Map(days.map(day => [day.date, day]));
    const all: (Counts & { date: string })[] = [];
    for (let date = first; date <= range.to; date = addDays(date, 1)) all.push({ date, ...byDate.get(date) });

    const unit = hasMonths || all.length > MAX_BARS * 7 ? 'month' : all.length > MAX_BARS ? 'week' : 'day';
    // Weeks start on Monday.
    const bucketOf = (date: string) =>
        unit === 'day'
            ? date
            : unit === 'month'
              ? date.slice(0, 7)
              : addDays(date, -((new Date(date).getUTCDay() + 6) % 7));

    return {
        unit,
        bars: grouped(all, day => bucketOf(day.date)).map(([, same]) => ({
            from: same[0]!.date,
            to: same.at(-1)!.date,
            ...sumUsage(same),
        })),
    };
}

/** The lines of the scale, from 0 to the first round number that is not below the highest bar. No line stands for less than one of what is counted, or than a cent. */
export function usageTicks(highest: number, metric: UsageMetric): number[] {
    if (highest <= 0) return [0];
    const rough = highest / 4;
    const power = 10 ** Math.floor(Math.log10(rough));
    const round = [1, 2, 2.5, 5, 10].map(factor => factor * power).find(step => step >= rough)!;
    const least = metric === 'cost' ? CENT : 1;
    const step = Math.ceil(round / least - 1e-9) * least;
    const count = Math.ceil(highest / step - 1e-9);
    return Array.from({ length: count + 1 }, (_, index) => index * step);
}

function dayFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
    const locale = getLocale();
    return new Intl.DateTimeFormat(locale === 'en' ? 'en-GB' : locale, { ...options, timeZone: 'UTC' });
}

/** The label of a bar on the axis: `19 Dec`, or `Dec` for a month, with the year once a month can come twice. */
export function axisLabel({ from }: UsageBar, { unit, bars }: UsageBars): string {
    return dayFormat({
        month: 'short',
        ...(unit === 'month' ? bars.length > 12 && { year: 'numeric' } : { day: 'numeric' }),
    }).format(Date.parse(from));
}

/** What a bar stands for, in full: `Sat, 19 December`, `14–20 December`. */
export function barLabel({ from, to }: UsageBar, unit: UsageBars['unit']): string {
    if (unit === 'month') return dayFormat({ month: 'long', year: 'numeric' }).format(Date.parse(from));
    if (from === to) return dayFormat({ weekday: 'short', day: 'numeric', month: 'long' }).format(Date.parse(from));
    return dayFormat({ day: 'numeric', month: 'long' }).formatRange(Date.parse(from), Date.parse(to));
}

/** A bar or a period in few words: `27 Dec`, `17–23 Dec`, `Oct 2026`, with the year where it is not this one. */
export function shortLabel({ from, to }: { from: string; to: string }, isMonths: boolean, now = Date.now()): string {
    const isThisYear = from.slice(0, 4) === localDate(now).slice(0, 4);
    return dayFormat({
        month: 'short',
        ...(!isMonths && { day: 'numeric' }),
        ...((isMonths || !isThisYear) && { year: 'numeric' }),
    }).formatRange(Date.parse(from), Date.parse(to));
}

/** The choices of the menu, in groups. */
export function usagePresets(now = Date.now()): { id: string; label: string; choice: UsageChoice }[][] {
    const today = localDate(now);
    return [
        [
            { id: 'today', label: m.common_today(), choice: { period: 7, back: 0, picked: today } },
            {
                id: 'yesterday',
                label: m.desktop_usage_yesterday(),
                choice: { period: 7, back: 0, picked: addDays(today, -1) },
            },
        ],
        [
            { id: '7', label: m.desktop_usage_days({ count: 7 }), choice: { period: 7, back: 0 } },
            { id: '30', label: m.desktop_usage_days({ count: 30 }), choice: { period: 30, back: 0 } },
        ],
        [
            { id: 'month', label: m.desktop_usage_this_month(), choice: { period: 'month', back: 0 } },
            { id: 'last-month', label: m.desktop_usage_last_month(), choice: { period: 'month', back: 1 } },
        ],
        [
            { id: 'year', label: m.desktop_usage_year(), choice: { period: 'year', back: 0 } },
            { id: 'all', label: m.desktop_usage_all_time(), choice: { period: 'all', back: 0 } },
        ],
    ];
}

export const isSameChoice = (a: UsageChoice, b: UsageChoice): boolean =>
    a.period === b.period && a.back === b.back && a.picked === b.picked;

export function fullDate(at: number): string {
    return dayFormat({ day: 'numeric', month: 'long', year: 'numeric' }).format(Date.parse(localDate(at)));
}

/** A model's ID as a person reads it: `claude-opus-5-6` is `Opus 5.6`, `gpt-6.2-sol` is `GPT-6.2 Sol`. An ID of another make stays as it is. */
export function modelTitle(id: string): string {
    if (!/^[a-z]+(?:-(?:[a-z]+|\d+(?:\.\d+)*))*$/.test(id)) return id;
    const title = id
        .replace(/^claude-/, '')
        .replace(/(\d)-(?=\d)/g, '$1.')
        .split('-')
        .map(word => (word === 'gpt' ? 'GPT' : word.charAt(0).toUpperCase() + word.slice(1)))
        .join(' ');
    return title.replace(/^GPT (?=\d)/, 'GPT-');
}

export interface UsageRank {
    id: string;
    name: string;
    value: number;
    engine?: string;
    projectId?: string;
}

/** The largest first, without those that have none of it, and the tail as one row named `rest`. */
function ranked(rows: UsageRank[], rest?: string): UsageRank[] {
    const sorted = rows.filter(({ value }) => value > 0).sort((a, b) => b.value - a.value);
    if (!rest || sorted.length <= MAX_RANKS + 1) return sorted;
    const tail = sorted.slice(MAX_RANKS);
    return [
        ...sorted.slice(0, MAX_RANKS),
        { id: 'rest', name: rest, value: tail.reduce((sum, { value }) => sum + value, 0) },
    ];
}

export function rankModels(models: readonly UsageModel[], metric: UsageMetric): UsageRank[] {
    return ranked(
        models.map(({ engine, model, ...total }) => ({
            id: `${engine ?? ''}\0${model ?? ''}`,
            name: model ? modelTitle(model) : m.desktop_usage_unknown_model(),
            value: metricValue(metric, total),
            engine,
        })),
        m.desktop_usage_other_models()
    );
}

/** A Space of a device's journal, as the window knows it: `projectId` is the project in the window. */
export interface UsageSpaceEntry extends UsageTotals {
    projectId: string;
    /** Absent once the Space was removed. */
    name?: string;
    /** The same for the devices that share the Space, and only for them. */
    id: string;
    device: string;
}

export function rankSpaces(spaces: readonly UsageSpaceEntry[], metric: UsageMetric): UsageRank[] {
    const rows = grouped(spaces, ({ id, name }) => (name === undefined ? '' : id)).map(([id, same]) => ({
        id: id || 'removed',
        name: same[0]!.name ?? m.desktop_usage_removed_spaces(),
        device: same[0]!.device,
        value: metricValue(metric, sumUsage(same)),
        ...(id && { projectId: same[0]!.projectId }),
    }));
    // Every device has a Space of its own named Personal.
    const isShared = (name: string) => rows.filter(row => row.name === name).length > 1;
    return ranked(
        rows.map(({ device, ...row }) => (isShared(row.name) ? { ...row, name: `${row.name} (${device})` } : row))
    );
}
