import { getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

const stamp = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;

function makeDateFormats(locale: string) {
    // The day and clock are joined here because the word ICU puts between them differs by version.
    return {
        clock: new Intl.DateTimeFormat(locale, stamp),
        sameYearDay: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }),
        otherYearDay: new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }),
        fullStamp: new Intl.DateTimeFormat(locale, {
            weekday: 'long',
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            ...stamp,
        }),
    };
}

const formats = new Map<string, ReturnType<typeof makeDateFormats>>();

function dateFormats() {
    const active = getLocale();
    const locale = active === 'en' ? 'en-GB' : active;
    let current = formats.get(locale);
    if (!current) {
        current = makeDateFormats(locale);
        formats.set(locale, current);
    }
    return current;
}

/** The time of day, `14:21`, in the person's time zone. */
export function formatTime(at: number): string {
    return dateFormats().clock.format(at);
}

/**
 * When a message was written, in the fewest words: the time alone for today (`22:54`), the day too for an earlier day of
 * this year (`19 Nov, 22:54`), and the year as well for another year (`19 Nov 2025, 22:54`). `now` is for tests.
 */
export function formatMessageTime(at: number, now = Date.now()): string {
    const written = new Date(at);
    const today = new Date(now);

    if (written.toDateString() === today.toDateString()) return formatTime(at);

    const { sameYearDay, otherYearDay, clock } = dateFormats();
    const day = written.getFullYear() === today.getFullYear() ? sameYearDay : otherYearDay;

    return `${day.format(written)}, ${clock.format(at)}`;
}

/** The whole date and time of a moment, for a tooltip: `Wednesday, 19 November 2025 at 22:54`. */
export function formatFullTime(at: number): string {
    return dateFormats().fullStamp.format(at);
}

function short(value: number, unit: string): string {
    return new Intl.NumberFormat(getLocale(), { style: 'unit', unit, unitDisplay: 'narrow' }).format(value);
}

/** How long something took: `45s`, `2m 14s`, `1h 05m`. */
export function formatDuration(milliseconds: number): string {
    const seconds = Math.max(0, Math.round(milliseconds / 1000));
    if (getLocale() !== 'en') {
        if (seconds < 60) return short(seconds, 'second');
        const minutes = Math.floor(seconds / 60);
        return minutes < 60
            ? `${short(minutes, 'minute')} ${short(seconds % 60, 'second')}`
            : `${short(Math.floor(minutes / 60), 'hour')} ${short(minutes % 60, 'minute')}`;
    }

    if (seconds < 60) return `${seconds}s`;

    const minutes = Math.floor(seconds / 60);

    if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;

    return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/**
 * How long until something: `now` under a minute, then `28m`, `4h 45m`, `6d`, `17d 5h`. The smaller unit is left out when
 * it is zero, and the time is rounded down, so a reset never shows later than it is.
 */
export function formatRemaining(milliseconds: number): string {
    const minutes = Math.floor(milliseconds / 60_000);

    if (minutes < 1) return m.desktop_time_now();

    if (getLocale() !== 'en') {
        if (minutes < 60) return short(minutes, 'minute');
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return short(hours, 'hour') + (minutes % 60 ? ` ${short(minutes % 60, 'minute')}` : '');
        return short(Math.floor(hours / 24), 'day') + (hours % 24 ? ` ${short(hours % 24, 'hour')}` : '');
    }

    if (minutes < 60) return `${minutes}m`;

    const hours = Math.floor(minutes / 60);

    if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;

    const days = Math.floor(hours / 24);

    return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`;
}

/** How long ago, in the fewest characters: `now` under a minute, then `28m`, `3h`, `2d`, `5w`, `4mo`, `2y`. Rounded down. */
export function formatElapsed(milliseconds: number): string {
    if (getLocale() !== 'en') {
        for (const [size, unit] of [
            [525600, 'year'],
            [43200, 'month'],
            [10080, 'week'],
            [1440, 'day'],
            [60, 'hour'],
            [1, 'minute'],
        ] as const) {
            const count = Math.floor(milliseconds / 60000 / size);
            if (count >= 1) return short(count, unit);
        }
        return m.desktop_time_now();
    }
    const minutes = Math.floor(milliseconds / 60_000);

    if (minutes < 1) return m.desktop_time_now();

    if (minutes < 60) return `${minutes}m`;

    const hours = Math.floor(minutes / 60);

    if (hours < 24) return `${hours}h`;

    const days = Math.floor(hours / 24);

    if (days < 7) return `${days}d`;

    if (days < 30) return `${Math.floor(days / 7)}w`;

    if (days < 365) return `${Math.floor(days / 30)}mo`;

    return `${Math.floor(days / 365)}y`;
}

const plural = (count: number, unit: string) =>
    new Intl.NumberFormat(getLocale(), { style: 'unit', unit, unitDisplay: 'long' }).format(count);

/** What `formatRemaining` says, in words for a screen reader: `less than a minute`, `28 minutes`, `1 hour 32 minutes`, `6 days 2 hours`. */
export function describeRemaining(milliseconds: number): string {
    const minutes = Math.floor(milliseconds / 60_000);

    if (minutes < 1) return m.desktop_time_less_minute();

    if (minutes < 60) return plural(minutes, 'minute');

    const hours = Math.floor(minutes / 60);

    if (hours < 24)
        return minutes % 60 === 0
            ? plural(hours, 'hour')
            : `${plural(hours, 'hour')} ${plural(minutes % 60, 'minute')}`;

    const days = Math.floor(hours / 24);

    return hours % 24 === 0 ? plural(days, 'day') : `${plural(days, 'day')} ${plural(hours % 24, 'hour')}`;
}
