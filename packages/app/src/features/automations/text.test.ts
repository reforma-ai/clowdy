import { describe, expect, it } from 'vitest';

import { costText, failureText, issueText, offsetOf, runTriggerText, triggersText } from './text';

import type { AutomationRunListItem, AutomationScheduleEvery, AutomationValidationIssue } from '@clowdy/protocol';

describe('an interval in words', () => {
    it.each<[AutomationScheduleEvery, string]>([
        [{ minutes: 1 }, 'Every minute'],
        [{ minutes: 90 }, 'Every 90 minutes'],
        [{ hours: 1 }, 'Every hour'],
        [{ hours: 6 }, 'Every 6 hours'],
        [{ hours: 24 }, 'Once a day'],
        [{ hours: 36 }, 'Every 36 hours'],
        [{ hours: 72 }, 'Every 3 days'],
        [{ hours: 168 }, 'Once a week'],
    ])('should say %o as %s', (every, text) => {
        expect(triggersText([{ type: 'schedule', every }])).toBe(text);
    });
});

describe('a one-time start', () => {
    const own = -new Date('2031-02-03T04:05Z').getTimezoneOffset() / 60;
    const ownOffset = `${own < 0 ? '-' : '+'}${String(Math.abs(Math.trunc(own))).padStart(2, '0')}:00`;

    it.each([
        ['2031-02-03T04:05+13:00', 'Once, Feb 3, 2031, 04:05 (UTC+13:00)'],
        [`2031-02-03T04:05${ownOffset}`, 'Once, Feb 3, 2031, 04:05'],
    ])('should name the offset of %s when it is not the own one', (once, text) => {
        expect(triggersText([{ type: 'schedule', once }])).toBe(text);
    });

    it('should know every way an offset is written', () => {
        const ends = ['Z', '+0530', '-07:00', ''];
        expect(ends.map(end => offsetOf(`2031-02-03T04:05${end}`))).toEqual(['+00:00', '+05:30', '-07:00', undefined]);
    });
});

describe('who started a run', () => {
    it.each([
        ['task', 'agent', 'An agent of Bob changed the task'],
        ['task', 'person', 'Bob changed the task'],
        ['manual', 'agent', 'Started by an agent of Bob'],
    ])('should tell an agent from its person: %s by %s', (type, kind, text) => {
        const trigger = { type, at: 0, by: { kind, userId: 'bob', name: 'Bob' } };
        expect(runTriggerText({ trigger } as AutomationRunListItem)).toBe(text);
    });

    it.each([
        ['Ana', 'Ana in Courier desk'],
        [undefined, 'An event from Courier desk'],
    ])('should name the service of an event, by %s', (by, text) => {
        const trigger = { type: 'event', at: 0, event: { connection: 'Courier desk', title: 'Parcel 7', by } };
        expect(runTriggerText({ trigger } as unknown as AutomationRunListItem)).toBe(text);
    });
});

describe('why a run did not start', () => {
    it('should say the own reasons of Cloud once, and what a device adds beside its own', () => {
        const device = { machineId: 'm', name: 'Studio', online: true };
        const text = (failure: AutomationRunListItem['failure']) =>
            failureText({ failure, error: 'Told in English', device } as AutomationRunListItem);

        expect([text('limited_agent'), text('switched_off'), text('start_refused')]).toEqual([
            'An agent with limited permissions changed the task, so a person has to start this run',
            'The automation was switched off before the run began',
            expect.stringContaining('Told in English'),
        ]);
    });
});

describe('a problem of an automation', () => {
    it('should warn that strangers reach the agent when anyone can start it', () => {
        const issue = { code: 'anyone_can_start', path: 'triggers[0].who_can_start', message: 'In English' };
        expect(issueText(issue as AutomationValidationIssue)).toContain('the code of strangers');
    });
});

describe('the cost of a run', () => {
    it.each([
        [0.002, undefined, 'Less than $0.01 at API prices'],
        [0.01, undefined, '$0.01 at API prices'],
        [0, undefined, '$0.00 at API prices'],
        [0.5, true, 'At least $0.50 at API prices'],
        // Codex reports no cost: nothing is known, so nothing is said.
        [0, true, undefined],
        [0.002, true, undefined],
    ] as const)('should say %d, incomplete: %s, as %s', (costUsd, incomplete, text) => {
        const usage = { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1, costUsd };
        expect(costText({ ...usage, ...(incomplete && { incomplete }) })).toBe(text);
    });
});
