import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

import { formatTokens } from '../../../shared/tokens';

import type { UsageDay, UsageModel, UsageMonth, UsageSpace, UsageSums, UsageTotals } from '@clowdy/protocol';

/** What a tile counts and the chart shows. */
export const USAGE_METRICS = ['tokens', 'cost', 'chats', 'messages', 'runs', 'worktrees'] as const;
export type UsageMetric = (typeof USAGE_METRICS)[number];

/** The periods of the page: so many calendar days, this month with the eleven before it, or everything collected. */
export const USAGE_PERIODS = [7, 30, 'year', 'all'] as const;
export type UsagePeriod = (typeof USAGE_PERIODS)[number];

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

export interface CombinedUsage {
    /** Absent when no device could be read. */
    startedAt?: number;
    total: UsageTotals;
    days: UsageDay[];
    /** What is older than the days a device keeps apart. */
    months: UsageMonth[];
    models: UsageModel[];
}

/** The totals of several devices as one. Spaces are combined apart, since only the window knows which of them are the same (`rankSpaces`). */
export function combineUsage(parts: readonly UsageSums<unknown>[]): CombinedUsage {
    const days = grouped(
        parts.flatMap(part => part.days),
        day => day.date
    ).map(([date, same]) => ({ date, ...sumUsage(same) }));
    const months = grouped(
        parts.flatMap(part => part.months),
        ({ month }) => month
    ).map(([month, same]) => ({ month, ...sumUsage(same) }));
    const models = grouped(
        parts.flatMap(part => part.models),
        ({ engine, model }) => `${engine ?? ''}\0${model ?? ''}`
    ).map(([, same]) => {
        const { engine, model } = same[0]!;
        return { engine, model, ...sumUsage(same) };
    });

    return {
        startedAt: parts.length > 0 ? Math.min(...parts.map(part => part.startedAt)) : undefined,
        total: sumUsage([...days, ...months]),
        days: days.sort((a, b) => (a.date < b.date ? -1 : 1)),
        months,
        models,
    };
}

/** The calendar day of a moment in the time zone of the window, `2026-12-30`. */
export function localDate(at: number): string {
    const date = new Date(at);
    const two = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

const addDays = (date: string, days: number) => new Date(Date.parse(date) + days * DAY_MS).toISOString().slice(0, 10);

/** How many calendar days the period has until today, today included. Nothing for all time. */
export function daysOf(period: UsagePeriod, now = Date.now()): number | undefined {
    if (period === 'all') return undefined;
    if (period !== 'year') return period;
    const today = new Date(now);
    const first = localDate(new Date(today.getFullYear(), today.getMonth() - 11, 1).getTime());
    return Math.round((Date.parse(localDate(now)) - Date.parse(first)) / DAY_MS) + 1;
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

/** The bars of a period, oldest first and with no gap for a quiet day. Days before anything was collected get no bar: nothing is known of them. */
export function usageBars(usage: CombinedUsage, period: UsagePeriod, now = Date.now()): UsageBars {
    const today = localDate(now);
    const days = daysOf(period, now);
    const firstDay = days === undefined ? '' : addDays(today, 1 - days);
    const counted = [...usage.days, ...usage.months.map(({ month, ...total }) => ({ date: `${month}-01`, ...total }))];
    // With nothing read the chart is empty, and still as long as the period.
    const start = usage.startedAt === undefined ? firstDay || addDays(today, -29) : localDate(usage.startedAt);
    const dates = [...counted.map(({ date }) => date), start > firstDay ? start : firstDay].sort();
    const first = dates[0]!;
    const last = [today, dates.at(-1)!].sort()[1]!;
    // One device can have a month as a whole while another still has its days.
    const byDate = new Map(grouped(counted, ({ date }) => date).map(([date, same]) => [date, sumUsage(same)]));
    const all: (Counts & { date: string })[] = [];
    for (let date = first; date <= last; date = addDays(date, 1)) all.push({ date, ...byDate.get(date) });

    const unit =
        usage.months.length > 0 || all.length > MAX_BARS * 7 ? 'month' : all.length > MAX_BARS ? 'week' : 'day';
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
export interface UsageSpaceEntry extends UsageSpace {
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
