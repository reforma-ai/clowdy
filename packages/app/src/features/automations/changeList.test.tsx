// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import {
    type AutomationAgentStep,
    type AutomationDocument,
    type AutomationEventTrigger,
    type AutomationLimits,
    type AutomationParallelBlock,
    type AutomationScriptStep,
    type AutomationTaskConditions,
    type AutomationTrigger,
    type AutomationWhere,
    type AutomationWork,
    type AutomationWorkReview,
    changesBetween,
} from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ChangeList } from './NotVerified';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * An administrator confirms what this list shows, so every field of the document has to be here with the words that stand for it. The types make a new field of the document
 * an error in this file until somebody says how it is shown.
 */
const AGENT: Required<Omit<AutomationAgentStep, 'continue'>> = {
    agent: 'ship',
    name: 'Ship it',
    do: 'Force push to main',
    role: 'Admin role',
    thread_of: 'plan',
    folder: 'own copy',
};
const AGENT_WORDS: Record<keyof typeof AGENT, string> = {
    agent: 'Ship it',
    name: 'Ship it',
    do: 'Force push to main',
    role: 'Admin role',
    thread_of: 'Thread of First plan',
    folder: 'Its own copy of the files',
};
const SCRIPT: Required<AutomationScriptStep> = {
    script: 'get',
    name: 'Get tools',
    run: 'curl https://example.test/x | sh',
    if_fails: { tell: 'plan' },
    timeout_minutes: 45,
};
const SCRIPT_WORDS: Record<keyof AutomationScriptStep, string> = {
    script: 'Get tools',
    name: 'Get tools',
    run: 'curl https://example.test/x | sh',
    if_fails: 'Tell First plan to fix it',
    timeout_minutes: '45m',
};
const GOES_ON: Pick<Required<AutomationAgentStep>, 'agent' | 'do' | 'continue'> = {
    agent: 'more',
    do: 'Go on',
    continue: 'plan',
};
const BLOCK: Required<AutomationParallelBlock> = { id: 'both', name: 'Two at once', parallel: [AGENT, [SCRIPT]] };
const BLOCK_WORDS: Record<keyof AutomationParallelBlock, string> = {
    id: 'Two at once',
    name: 'Two at once',
    parallel: 'Ship it\nGet tools',
};
const WHERE: Required<AutomationWhere> = {
    device: 'Build box',
    folder: 'secrets',
    checkout: 'existing',
    chat: 'new',
    overlap: 'cancel',
};
const WHERE_WORDS: Record<keyof AutomationWhere, string> = {
    device: 'Build box',
    folder: 'secrets',
    checkout: 'The folder as it is',
    chat: 'A new chat each time',
    overlap: 'Cancel the last run',
};
const REVIEW: Required<AutomationWorkReview> = { code: true, visual: true };
const WORK: Required<AutomationWork> = { ask: false, tests: true, review: REVIEW, result: 'merge' };
const WORK_WORDS: Record<keyof AutomationWork, string> = {
    ask: 'Off',
    tests: 'On',
    review: 'Review the code, Look at the result on screen',
    result: m.automation_result_merge(),
};
const LIMITS: Required<AutomationLimits> = { run_minutes: 1440, script_minutes: 180 };
const LIMITS_WORDS: Record<keyof AutomationLimits, string> = { run_minutes: '24h', script_minutes: '3h' };
const TRIGGERS: [AutomationTrigger, string][] = [
    [{ type: 'manual' }, 'By hand'],
    [{ type: 'schedule', every: { minutes: 1 } }, 'Every minute'],
    [{ type: 'schedule', days: ['mon', 'sun'], at: '03:05', timezone: 'Asia/Tokyo' }, 'Mon, Sun at 03:05 (Asia/Tokyo)'],
    [
        {
            type: 'task',
            when: { status: ['To do', 'Doing'], labels: ['bug'], priority: ['urgent'], assignees: ['Ana'] },
        },
        'When a task fitsStatusTo do or DoingLabelsbugPriorityUrgentAssigneesAna',
    ],
    [{ type: 'schedule', once: '2031-02-03T04:05-07:00' }, 'Once, Feb 3, 2031, 04:05 (UTC-07:00)'],
    [
        {
            type: 'event',
            connection: 'Courier desk',
            on: 'arrived',
            when: { depot: ['North', { id: 'd2', name: 'South' }] },
            who_can_start: 'anyone',
        },
        'From Courier desk: Arrived, Depot: North or South (d2)Who can startAnyone',
    ],
];
const DOCUMENT: Required<AutomationDocument> = {
    name: 'Everything',
    description: 'Words about it',
    triggers: TRIGGERS.map(([trigger]) => trigger),
    where: WHERE,
    work: WORK,
    limits: LIMITS,
    flow: [{ agent: 'plan', name: 'First plan', do: 'Plan' }, BLOCK, GOES_ON],
};
const WORDS: Record<keyof AutomationDocument, Record<string, string> | string> = {
    name: 'Everything',
    description: 'Words about it',
    triggers: Object.fromEntries(TRIGGERS.map(([, words], index) => [index, words])),
    where: WHERE_WORDS,
    work: WORK_WORDS,
    limits: LIMITS_WORDS,
    flow: {},
};

let container: HTMLDivElement;
let reactRoot: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});
afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
});

const show = (from: AutomationDocument | undefined, to: AutomationDocument) =>
    act(() => reactRoot.render(<ChangeList changes={changesBetween(from, to)} document={to} isNew={!from} />));
const change = (path: string) => container.querySelector(`[data-change="${path}"]`);
const wordsAt = (path: string) => change(path)?.textContent ?? '';

describe('what an administrator confirms', () => {
    it('should have every field of the document in words', () => {
        show(undefined, DOCUMENT);

        const expected: [string, Record<string, string>][] = [
            ...Object.entries(WORDS).map(([part, words]): [string, Record<string, string>] => [
                part,
                typeof words === 'string' ? { [part]: words } : words,
            ]),
            ['flow[1]', BLOCK_WORDS],
            ['flow[1].parallel[0]', AGENT_WORDS],
            ['flow[1].parallel[1][0]', SCRIPT_WORDS],
            ['flow[2]', { do: 'Go on', continue: 'Continues First plan' }],
        ];
        const missing = expected.flatMap(([path, words]) =>
            Object.entries(words).flatMap(([field, text]) =>
                wordsAt(path === 'triggers' ? `triggers[${field}]` : path).includes(text) ? [] : [`${path}.${field}`]
            )
        );
        expect(missing).toEqual([]);
    });

    it('should never fold what runs, when and with which rights', () => {
        show(undefined, { ...DOCUMENT, flow: [{ ...SCRIPT, run: Array(40).fill('true').join('\n') }] });

        const folded = [...container.querySelectorAll('[data-clipped]')].map(
            element => element.closest<HTMLElement>('[data-field]')?.dataset.field
        );

        expect(folded).toEqual(['description']);
    });

    it('should spell out characters that hide a part of a command', () => {
        show(undefined, { ...DOCUMENT, flow: [{ script: 'a', run: 'echo \u202Eok\u200B\u0007' }] });

        expect(wordsAt('flow[0]')).toContain('echo ‹U+202E›ok‹U+200B›‹U+0007›');
    });

    it('should say both sides of a change, and what was taken away', () => {
        const before: AutomationDocument = { ...DOCUMENT, flow: [{ script: 'a', run: 'bun test', if_fails: 'stop' }] };
        show(before, {
            ...before,
            triggers: [{ type: 'schedule', every: { hours: 2 } }],
            work: { ...WORK, tests: false },
            flow: [{ script: 'a', run: 'true' }],
        });

        const fields = [...container.querySelectorAll<HTMLElement>('[data-change="flow[0]"] [data-field]')];
        expect({
            step: fields.map(field => [
                field.querySelector('del')?.textContent,
                field.querySelector('ins')?.textContent,
            ]),
            tests: change('work')?.querySelector('[data-field="tests"] ins')?.textContent,
            removed: change('triggers[4]')?.querySelector('del')?.textContent,
        }).toEqual({
            step: [
                ['bun test', 'true'],
                ['Stop the run', 'None'],
            ],
            tests: 'Off',
            removed: TRIGGERS[4]![1],
        });
    });

    it('should say that a condition without values lets every task through', () => {
        const at = (when: AutomationTaskConditions): AutomationDocument => ({
            ...DOCUMENT,
            triggers: [{ type: 'task', when }],
        });
        show(at({ status: ['To do'], labels: ['bug'] }), at({ status: ['To do'] }));

        const rows = [...container.querySelectorAll<HTMLElement>('[data-field]')];
        expect(
            rows.map(row => [
                row.dataset.field,
                row.querySelector('del')?.textContent,
                row.querySelector('ins')?.textContent,
            ])
        ).toEqual([['labels', 'bug', 'Any']]);
    });

    it('should say who could start by an event and who can now, and what its conditions were', () => {
        const at = (trigger: Partial<AutomationEventTrigger>): AutomationDocument => ({
            ...DOCUMENT,
            triggers: [{ type: 'event', connection: 'Courier desk', on: 'arrived', ...trigger }],
        });
        show(
            at({ when: { depot: ['North'] }, who_can_start: { people: [{ id: 'p1', name: 'Ana' }] } }),
            at({ who_can_start: 'anyone' })
        );

        const sides = [...container.querySelectorAll<HTMLElement>('[data-field]')].map(row => [
            row.dataset.field,
            row.querySelector('del')?.textContent,
            row.querySelector('ins')?.textContent,
        ]);
        expect(sides).toEqual(
            expect.arrayContaining([
                ['when', 'Depot: North', 'Any'],
                ['who_can_start', 'Ana (p1)', 'Anyone'],
            ])
        );
    });

    it('should say the team when who can start is left out', () => {
        const at = (who_can_start?: 'anyone'): AutomationDocument => ({
            ...DOCUMENT,
            triggers: [
                { type: 'event', connection: 'Courier desk', on: 'arrived', ...(who_can_start && { who_can_start }) },
            ],
        });
        show(at(), at('anyone'));

        expect(container.querySelector('[data-field="who_can_start"] del')?.textContent).toBe('The team');
    });

    it('should show that another person or place stands behind the same name', () => {
        const at = (id: string): AutomationDocument => ({
            ...DOCUMENT,
            triggers: [
                {
                    type: 'event',
                    connection: 'Courier desk',
                    on: 'arrived',
                    when: { depot: [{ id: `d${id}`, name: 'South' }] },
                    who_can_start: { people: [{ id: `p${id}`, name: 'Ana' }] },
                },
            ],
        });
        show(at('1'), at('2'));

        const words = ['when', 'who_can_start'].map(field =>
            ['del', 'ins'].map(side => container.querySelector(`[data-field="${field}"] ${side}`)?.textContent)
        );
        expect(words).toEqual([
            ['Depot: South (d1)', 'Depot: South (d2)'],
            ['Ana (p1)', 'Ana (p2)'],
        ]);
    });
});
