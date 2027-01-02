import { AUTOMATION_DAYS, type AutomationScheduleTrigger } from '@clowdy/protocol';

/** When a schedule fires. Every time is an instant in epoch milliseconds, and only `days` and `once` read a clock on a wall. */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

interface WallTime {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function wallTimeAt(instant: number, timezone: string): WallTime {
    let format = formats.get(timezone);
    if (!format) {
        format = new Intl.DateTimeFormat('en-US', {
            timeZone: timezone,
            calendar: 'iso8601',
            numberingSystem: 'latn',
            hourCycle: 'h23',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
        });
        formats.set(timezone, format);
    }
    const parts = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return {
        year: parts.year!,
        month: parts.month!,
        day: parts.day!,
        hour: parts.hour!,
        minute: parts.minute!,
        second: parts.second!,
    };
}

const asUtc = ({ year, month, day, hour, minute, second }: WallTime) =>
    Date.UTC(year, month - 1, day, hour, minute, second);

/** How far the clocks of the zone are ahead of UTC at an instant. */
const offsetAt = (instant: number, timezone: string) =>
    asUtc(wallTimeAt(instant, timezone)) - Math.floor(instant / 1000) * 1000;

/**
 * The one instant a time on the wall stands for. A time that comes twice, when clocks go back, is its first. A time that never comes, when they go forward, is as much
 * later on the new clock: 02:30 is then 03:30. So each day has exactly one.
 */
export function instantOf(wall: WallTime, timezone: string): number {
    const utc = asUtc(wall);
    const before = offsetAt(utc - DAY, timezone);
    const after = offsetAt(utc + DAY, timezone);
    const fits = [before, after].map(offset => utc - offset).filter(at => at + offsetAt(at, timezone) === utc);
    return fits.length > 0 ? Math.min(...fits) : utc - before;
}

/** The times of a `days` schedule around an instant, from nine days before it to nine days after: its weekday comes at least once on either side. */
function timesAround(schedule: Extract<AutomationScheduleTrigger, { days: unknown }>, instant: number): number[] {
    const [hour, minute] = schedule.at.split(':').map(Number);
    const today = wallTimeAt(instant, schedule.timezone);
    const times: number[] = [];
    for (let shift = -9; shift <= 9; shift++) {
        const date = new Date(Date.UTC(today.year, today.month - 1, today.day + shift));
        // Sunday is the first day of a JavaScript week and the last of ours.
        if (!schedule.days.includes(AUTOMATION_DAYS[(date.getUTCDay() + 6) % 7]!)) continue;
        times.push(
            instantOf(
                {
                    year: date.getUTCFullYear(),
                    month: date.getUTCMonth() + 1,
                    day: date.getUTCDate(),
                    hour: hour!,
                    minute: minute!,
                    second: 0,
                },
                schedule.timezone
            )
        );
    }
    return times;
}

const stepOf = (every: { minutes: number } | { hours: number }) =>
    'minutes' in every ? every.minutes * MINUTE : every.hours * 60 * MINUTE;

function onceAt({ once, timezone }: Extract<AutomationScheduleTrigger, { once: string }>): number {
    if (/(?:Z|[+-]\d{2}:\d{2})$/.test(once)) return Date.parse(once);
    const [date, time] = once.split('T') as [string, string];
    const [year, month, day] = date.split('-').map(Number);
    const [hour, minute, second = 0] = time.split(':').map(Number);
    return instantOf({ year: year!, month: month!, day: day!, hour: hour!, minute: minute!, second }, timezone!);
}

/** The first time of a schedule that begins now, or null when it has none left. */
export function firstTime(schedule: AutomationScheduleTrigger, now: number): number | null {
    if ('every' in schedule) return now + stepOf(schedule.every);
    if ('once' in schedule) {
        const at = onceAt(schedule);
        return at > now ? at : null;
    }
    const later = timesAround(schedule, now).filter(at => at > now);
    return later.length > 0 ? Math.min(...later) : null;
}

/**
 * What a schedule whose time has come does: `plannedAt` is the last time it has missed or has now, so any number of them is one run, and `next` is the first one after now.
 * `every` keeps its own beat, whatever a late start was.
 */
export function fire(
    schedule: AutomationScheduleTrigger,
    nextAt: number,
    now: number
): { plannedAt: number; next: number | null } {
    if ('once' in schedule) return { plannedAt: nextAt, next: null };
    if ('every' in schedule) {
        const step = stepOf(schedule.every);
        const plannedAt = nextAt + Math.floor((now - nextAt) / step) * step;
        return { plannedAt, next: plannedAt + step };
    }
    const past = timesAround(schedule, now).filter(at => at <= now);
    return { plannedAt: Math.max(nextAt, ...past), next: firstTime(schedule, now) };
}

/** A clock that is put right by less than this never fires a time again that it has fired already. */
const SMALL_CHANGE = 10 * MINUTE;

/**
 * The next time of a schedule, no later than it can be from now. After the clock of Cloud went back a time can lie further away than the schedule ever waits, by as much as
 * the clock had been ahead.
 */
export function bounded(schedule: AutomationScheduleTrigger, nextAt: number, now: number): number {
    if ('once' in schedule) return nextAt;
    if ('every' in schedule) {
        const last = now + stepOf(schedule.every);
        return nextAt > last + MINUTE ? last : nextAt;
    }
    return Math.min(nextAt, firstTime(schedule, now + SMALL_CHANGE) ?? nextAt);
}
