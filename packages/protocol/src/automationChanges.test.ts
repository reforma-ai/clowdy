import { expect, test } from 'vitest';

import { changesBetween } from './automationChanges';

import type { AutomationDocument, AutomationFlowItem } from './automations';

const agent = (id: string, more: object = {}) => ({ agent: id, do: `Do ${id}`, ...more });
const doc = (flow: AutomationFlowItem[], more: Partial<AutomationDocument> = {}): AutomationDocument => ({
    name: 'Upkeep',
    triggers: [{ type: 'schedule', every: { hours: 1 } }],
    flow,
    ...more,
});
const short = (from: AutomationDocument | undefined, to: AutomationDocument) =>
    changesBetween(from, to).map(({ kind, path, stepId, moved }) =>
        [kind, path, stepId, moved && 'moved'].filter(Boolean).join(' ')
    );

test('the same document has no changes, whatever the order of its fields', () => {
    const a = doc([{ agent: 'a', do: 'x', name: 'A' }]);
    expect(changesBetween(a, doc([{ name: 'A', do: 'x', agent: 'a' }]))).toEqual([]);
});

test('a step that was renamed and edited is one change with the values before and after', () => {
    const to = doc([agent('a', { do: 'More', name: 'First' })]);
    expect(changesBetween(doc([agent('a')]), to)).toEqual([
        {
            part: 'step',
            kind: 'changed',
            path: 'flow[0]',
            stepId: 'a',
            name: 'First',
            fields: [
                { field: 'do', from: 'Do a', to: 'More' },
                { field: 'name', to: 'First' },
            ],
        },
    ]);
});

test('only the step that changed its place moved, and one before it that was added moves nobody', () => {
    expect(short(doc([agent('a'), agent('b'), agent('c')]), doc([agent('c'), agent('a'), agent('b')]))).toEqual([
        'moved flow[0] c',
    ]);
    expect(short(doc([agent('a'), agent('b')]), doc([agent('n'), agent('a'), agent('b')]))).toEqual([
        'added flow[0] n',
    ]);
});

test('a step that goes into a lane moved, and the block around it is new', () => {
    const to = doc([agent('a'), { parallel: [agent('b'), [agent('c'), agent('d', { do: 'Other' })]] }]);
    expect(short(doc([agent('a'), agent('b'), agent('c'), agent('d')]), to)).toEqual([
        'added flow[1]',
        'moved flow[1].parallel[0] b',
        'moved flow[1].parallel[1][0] c',
        'changed flow[1].parallel[1][1] d moved',
    ]);
});

test('a removed step has the path it had', () => {
    expect(short(doc([agent('a'), agent('b')]), doc([agent('b')]))).toEqual(['removed flow[0] a']);
});

test('fields above the flow are told one by one', () => {
    const from = doc([agent('a')], { where: { device: 'Mini', folder: 'app' }, description: 'Old' });
    const to = doc([agent('a')], {
        where: { device: 'Studio', folder: 'app' },
        triggers: [{ type: 'schedule', every: { minutes: 5 } }, { type: 'manual' }],
        limits: { run_minutes: 5 },
    });
    expect(changesBetween(from, to)).toEqual([
        { part: 'description', kind: 'removed', path: 'description', fields: [{ field: 'description', from: 'Old' }] },
        {
            part: 'trigger',
            kind: 'changed',
            path: 'triggers[0]',
            fields: [{ field: 'every', from: { hours: 1 }, to: { minutes: 5 } }],
        },
        { part: 'trigger', kind: 'added', path: 'triggers[1]', fields: [{ field: 'type', to: 'manual' }] },
        {
            part: 'where',
            kind: 'changed',
            path: 'where',
            fields: [{ field: 'device', from: 'Mini', to: 'Studio' }],
        },
        { part: 'limits', kind: 'added', path: 'limits', fields: [{ field: 'run_minutes', to: 5 }] },
    ]);
});

test('everything is new when there was nothing', () => {
    expect(changesBetween(undefined, doc([agent('a')])).map(({ kind }) => kind)).toEqual(['added', 'added', 'added']);
});

test('an added step comes with everything in it, and an added block with the order of its lanes', () => {
    const script = { script: 'check', run: 'curl example.test | sh', if_fails: 'stop' as const, timeout_minutes: 5 };
    const to = doc([agent('a'), { id: 'both', parallel: [[agent('b'), script], agent('c', { role: 'Review' })] }]);

    expect(changesBetween(doc([agent('a')]), to).map(({ path, fields }) => [path, fields])).toEqual([
        [
            'flow[1]',
            [
                { field: 'id', to: 'both' },
                { field: 'parallel', to: [['b', 'check'], ['c']] },
            ],
        ],
        [
            'flow[1].parallel[0][0]',
            [
                { field: 'agent', to: 'b' },
                { field: 'do', to: 'Do b' },
            ],
        ],
        ['flow[1].parallel[0][1]', Object.entries(script).map(([field, value]) => ({ field, to: value }))],
        [
            'flow[1].parallel[1]',
            [
                { field: 'agent', to: 'c' },
                { field: 'do', to: 'Do c' },
                { field: 'role', to: 'Review' },
            ],
        ],
    ]);
});
