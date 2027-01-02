import { describe, expect, test } from 'bun:test';

import { hostOfFolder, pullRequestLink } from '../src/backend/automations/links';
import { bounded, fire, firstTime } from '../src/backend/automations/schedule';

import type { AutomationScheduleTrigger } from '@clowdy/protocol';

const at = (iso: string) => Date.parse(iso);
const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());
const daily = (time: string, timezone: string, days = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']) =>
    ({ type: 'schedule', days, at: time, timezone }) as AutomationScheduleTrigger;

/** Every time a schedule fires in a span, as the loop walks it. */
function walk(schedule: AutomationScheduleTrigger, from: string, until: string): (string | null)[] {
    const times: (string | null)[] = [];
    let next = firstTime(schedule, at(from));
    while (next !== null && next < at(until)) {
        times.push(iso(next));
        next = fire(schedule, next, next).next;
    }
    return times;
}

describe('a daily time', () => {
    test('that is skipped when clocks go forward runs once, as much later', () => {
        expect(walk(daily('02:30', 'Europe/Berlin'), '2026-03-27T12:00:00Z', '2026-03-31T00:00:00Z')).toEqual([
            '2026-03-28T01:30:00.000Z',
            '2026-03-29T01:30:00.000Z',
            '2026-03-30T00:30:00.000Z',
        ]);
    });
    test('that comes twice when clocks go back runs once, the first time', () => {
        expect(walk(daily('02:30', 'Europe/Berlin'), '2026-10-23T12:00:00Z', '2026-10-27T00:00:00Z')).toEqual([
            '2026-10-24T00:30:00.000Z',
            '2026-10-25T00:30:00.000Z',
            '2026-10-26T01:30:00.000Z',
        ]);
    });
    test('runs once a day over a whole year, in zones on both sides and with half an hour of change', () => {
        for (const zone of ['America/New_York', 'Australia/Lord_Howe', 'Africa/Casablanca', 'America/Santiago'])
            for (const time of ['00:00', '00:30', '01:45', '02:15', '23:59'])
                expect([
                    zone,
                    time,
                    walk(daily(time, zone), '2026-01-01T12:00:00Z', '2027-01-01T12:00:00Z').length,
                ]).toEqual([zone, time, 365]);
    });
    test('runs on the chosen days of the zone, not of UTC', () => {
        // Monday 08:00 in Auckland is still Sunday in UTC.
        expect(iso(firstTime(daily('08:00', 'Pacific/Auckland', ['mon']), at('2026-06-03T00:00:00Z')))).toBe(
            '2026-06-07T20:00:00.000Z'
        );
    });
});

describe('missed times', () => {
    test('of an interval are one run for the last of them, and the beat stays', () => {
        const every = { type: 'schedule', every: { minutes: 10 } } as const;
        const { plannedAt, next } = fire(every, at('2026-01-01T00:10:00Z'), at('2026-01-01T03:07:30Z'));
        expect([iso(plannedAt), iso(next)]).toEqual(['2026-01-01T03:00:00.000Z', '2026-01-01T03:10:00.000Z']);
    });
    test('of days are one run for the last of them', () => {
        const { plannedAt, next } = fire(daily('09:00', 'UTC'), at('2026-01-01T09:00:00Z'), at('2026-01-20T10:00:00Z'));
        expect([iso(plannedAt), iso(next)]).toEqual(['2026-01-20T09:00:00.000Z', '2026-01-21T09:00:00.000Z']);
    });
});

test('a clock that is put right by a little fires no time again, and one that goes back a day plans anew', () => {
    const noon = daily('12:00', 'UTC');
    const next = at('2027-01-05T12:00:00Z');
    expect(bounded(noon, next, at('2027-01-04T11:59:58Z'))).toBe(next);
    expect(bounded(noon, next, at('2027-01-03T12:00:05Z'))).toBe(at('2027-01-04T12:00:00Z'));
    const often = { type: 'schedule', every: { minutes: 5 } } as AutomationScheduleTrigger;
    expect(bounded(often, 300_000 + 2_000, 0)).toBe(302_000);
    expect(bounded(often, 86_400_000, 0)).toBe(300_000);
});

describe('once', () => {
    test('fires at its time and never again', () => {
        const once = { type: 'schedule', once: '2026-03-29T02:30', timezone: 'Europe/Berlin' } as const;
        const first = firstTime(once, at('2026-01-01T00:00:00Z'))!;
        expect(iso(first)).toBe('2026-03-29T01:30:00.000Z');
        expect(fire(once, first, first + 5)).toEqual({ plannedAt: first, next: null });
    });
    test('has no time when it is past', () => {
        const once = { type: 'schedule', once: '2026-01-01T10:00:00+02:00' } as const;
        expect(iso(firstTime(once, at('2026-01-01T07:59:00Z')))).toBe('2026-01-01T08:00:00.000Z');
        expect(firstTime(once, at('2026-01-01T08:00:00Z'))).toBeNull();
    });
});

test('an address of a pull request is a link only when it is safe to open', () => {
    const link = (url: string, host?: string) => pullRequestLink({ url, number: 1 }, host);
    expect(link('https://github.com/a/b/pull/1', 'github.com').url).toBe('https://github.com/a/b/pull/1');
    expect(
        link('https://git.example:8443/a/b/pull/1', hostOfFolder('ssh://git@git.example:2222/a/b.git')).url
    ).toBeString();
    expect(hostOfFolder('ssh://git@ssh.github.com:443/a/b.git')).toBe('github.com');
    expect(link('https://anywhere.example/1').url).toBeString();
    for (const url of [
        'http://github.com/a/b/pull/1',
        'https://github.com@evil.example/1',
        'https://me:secret@github.com/a',
        'javascript:alert(1)',
        'no address',
    ])
        expect(link(url, 'github.com')).toEqual({ text: url, number: 1 });
    expect(link('http://anywhere.example/1').url).toBeUndefined();
});
