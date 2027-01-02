import { describe, expect, it } from 'vitest';

import {
    formatAutomationYaml,
    isValidAutomationRunId,
    isValidAutomationStepId,
    MAX_AUTOMATION_NESTING_DEPTH,
    MAX_AUTOMATION_STEPS,
    MAX_AUTOMATION_YAML_BYTES,
    validateAutomationDocument,
    validateAutomationYaml,
} from './automations';

import type { AutomationDocument, AutomationResolvers } from './automations';
import type { IntegrationDescription } from './integrations';

const validDoc = (): AutomationDocument => ({
    name: 'Fix a bug',
    description: 'Diagnose, test, review and open a PR',
    triggers: [
        { type: 'manual' },
        { type: 'schedule', every: { minutes: 30 } },
        { type: 'schedule', days: ['mon', 'wed', 'fri'], at: '09:30', timezone: 'Europe/Moscow' },
        { type: 'schedule', once: '2027-03-15T10:00', timezone: 'UTC' },
    ],
    where: {
        device: 'build-server',
        folder: 'clowdy',
        checkout: 'new worktree',
        chat: 'same',
    },
    work: {
        ask: true,
        tests: true,
        review: { code: true, visual: false },
        result: 'pull request',
    },
    limits: {
        run_minutes: 360,
        script_minutes: 30,
    },
    flow: [
        {
            agent: 'lead',
            name: 'Orchestrator',
            do: 'Find the cause and fix it.\nVerify locally.',
        },
        {
            script: 'tests',
            run: 'bun run test --affected',
            if_fails: { tell: 'lead' },
        },
        {
            parallel: [
                {
                    agent: 'code-review',
                    role: 'Review',
                    thread_of: 'lead',
                    do: 'Check the changes.',
                },
                [
                    {
                        agent: 'security',
                        role: 'Security',
                        thread_of: 'lead',
                        folder: 'own copy',
                        do: 'Audit security.',
                    },
                    {
                        script: 'audit-check',
                        run: 'echo ok',
                        if_fails: 'stop',
                    },
                ],
            ],
        },
        {
            agent: 'close',
            continue: 'lead',
            do: 'Close the findings and open a PR.',
        },
    ],
});

describe('automation document validator and YAML serialization', () => {
    it('accepts a full valid document and round-trips multiline instructions via YAML block scalars', () => {
        const doc = validDoc();
        const yaml = formatAutomationYaml(doc);

        expect(yaml).toContain('do: |');
        expect(yaml).not.toContain('\\n');

        const resolvers: AutomationResolvers = {
            device: name => (name === 'build-server' ? { status: 'ok', id: 'dev_1' } : { status: 'missing' }),
            folder: name => (name === 'clowdy' ? { status: 'ok', id: 'fld_1' } : { status: 'missing' }),
            role: name => {
                if (name === 'Review') return { status: 'ok', id: 'review' };
                if (name === 'Security') return { status: 'ok', id: 'security' };
                return { status: 'missing' };
            },
        };

        const result = validateAutomationYaml(yaml, { resolvers, requireDevice: true, requireFolder: true });
        expect(result).toMatchObject({
            ok: true,
            errors: [],
            warnings: [],
            resolved: {
                deviceId: 'dev_1',
                folderId: 'fld_1',
                roles: {
                    'code-review': 'review',
                    security: 'security',
                },
            },
        });
        expect(result.document).toEqual(doc);
    });

    it('returns every validation error at once with paths and YAML line numbers, and separates warnings', () => {
        const yaml = `
name: ""
extra_root: 1
triggers:
  - type: unknown_trigger
  - type: schedule
    days: [mon, funday, mon]
    at: "25:99"
    timezone: Mars/Olympus
where:
  chat: same
  overlap: alongside
work:
  result: merge
flow:
  - agent: lead
    do: Work
  - parallel:
      - agent: r1
        thread_of: led
        do: Review
`;
        const result = validateAutomationYaml(yaml);
        expect(result.ok).toBe(false);

        const paths = result.errors.map(e => e.path);
        expect(paths).toContain('extra_root');
        expect(paths).toContain('name');
        expect(paths).toContain('triggers[0].type');
        expect(paths).toContain('triggers[1].days[1]');
        expect(paths).toContain('triggers[1].days[2]');
        expect(paths).toContain('triggers[1].at');
        expect(paths).toContain('triggers[1].timezone');
        expect(paths).toContain('where.overlap');
        expect(paths).toContain('flow[1].parallel');
        expect(paths).toContain('flow[1].parallel[0].thread_of');

        const threadErr = result.errors.find(e => e.path === 'flow[1].parallel[0].thread_of');
        expect(threadErr?.message).toContain('no agent called "led" before this step');
        expect(threadErr?.line).toBeGreaterThan(15);

        expect(result.warnings).toEqual([expect.objectContaining({ path: 'work.result', code: 'merge_instruction' })]);
    });

    it('checks schedule trigger variants including once calendar dates, offsets, and every bounds', () => {
        const validOnceWithOffset = validateAutomationDocument({
            name: 'One shot',
            triggers: [
                { type: 'schedule', once: '2027-02-28T14:30:00Z' },
                { type: 'schedule', every: { hours: 24 } },
            ],
            flow: [{ script: 's1', run: 'echo hi' }],
        });
        expect(validOnceWithOffset.ok).toBe(true);

        const badSchedules = validateAutomationDocument({
            name: 'Bad schedules',
            triggers: [
                { type: 'schedule' },
                { type: 'schedule', every: { minutes: 10 }, once: '2027-01-01T00:00Z' },
                { type: 'schedule', every: { minutes: 0, hours: 1 } },
                { type: 'schedule', every: { hours: 200 } },
                { type: 'schedule', once: '2027-02-30T10:00', timezone: 'UTC' },
                { type: 'schedule', once: '2027-03-01T10:00' },
            ],
            flow: [{ script: 's1', run: 'echo hi' }],
        });
        expect(badSchedules.ok).toBe(false);
        expect(badSchedules.errors.map(e => `${e.path}:${e.code}`)).toEqual(
            expect.arrayContaining([
                'triggers[0]:incomplete_schedule',
                'triggers[1]:conflicting_schedule',
                'triggers[2].every:invalid_value',
                'triggers[3].every.hours:invalid_value',
                'triggers[4].once:invalid_date',
                'triggers[5].timezone:required',
            ])
        );
    });

    it('enforces step count (30 max), lane count (2 to 5), duplicate IDs, and lexical scope across lanes', () => {
        const thirty = Array.from({ length: MAX_AUTOMATION_STEPS }, (_, i) => ({
            script: `s${i}`,
            run: 'true',
        }));
        expect(validateAutomationDocument({ name: 'Exact 30', triggers: [{ type: 'manual' }], flow: thirty }).ok).toBe(
            true
        );

        const thirtyOne = [...thirty, { script: 's30', run: 'true' }];
        const overSteps = validateAutomationDocument({
            name: 'Over 30',
            triggers: [{ type: 'manual' }],
            flow: thirtyOne,
        });
        expect(overSteps.ok).toBe(false);
        expect(overSteps.errors).toContainEqual(expect.objectContaining({ path: 'flow', code: 'too_many_steps' }));

        const sixLanes = validateAutomationDocument({
            name: 'Too many lanes',
            triggers: [{ type: 'manual' }],
            flow: [
                {
                    parallel: Array.from({ length: 6 }, (_, i) => ({ script: `l${i}`, run: 'true' })),
                },
            ],
        });
        expect(sixLanes.ok).toBe(false);
        expect(sixLanes.errors).toContainEqual(
            expect.objectContaining({ path: 'flow[0].parallel', code: 'lane_count' })
        );

        const crossLane = validateAutomationDocument({
            name: 'Cross-lane reference and duplicate',
            triggers: [{ type: 'manual' }],
            flow: [
                { agent: 'lead', do: 'Start' },
                {
                    parallel: [
                        { agent: 'a', do: 'Lane A' },
                        { agent: 'b', thread_of: 'a', do: 'Cannot see sibling lane agent' },
                        { agent: 'lead', do: 'Duplicate id' },
                    ],
                },
                {
                    parallel: [
                        { agent: 'c1', continue: 'lead', do: 'Continue lead lane 1' },
                        { agent: 'c2', continue: 'lead', do: 'Continue lead lane 2' },
                    ],
                },
            ],
        });
        expect(crossLane.ok).toBe(false);
        expect(crossLane.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ path: 'flow[1].parallel[1].thread_of', code: 'unknown_agent' }),
                expect.objectContaining({ path: 'flow[1].parallel[2].agent', code: 'duplicate_id' }),
                expect.objectContaining({ path: 'flow[2].parallel[1].continue', code: 'concurrent_continue' }),
            ])
        );
    });

    it('enforces thread depth limits, continue/thread_of/own-copy conflicts, and resolver ambiguity', () => {
        const deep = validateAutomationDocument({
            name: 'Too deep',
            triggers: [{ type: 'manual' }],
            flow: [
                { agent: 'a1', do: 'L1' },
                { agent: 'a2', thread_of: 'a1', do: 'L2' },
                { agent: 'a3', thread_of: 'a2', do: 'L3' },
                { agent: 'a4', thread_of: 'a3', do: 'L4 exceeds default depth 3' },
                { agent: 'bad1', thread_of: 'a1', continue: 'a1', do: 'Both' },
                { agent: 'bad2', continue: 'a1', folder: 'own copy', do: 'Continue with own copy' },
            ],
        });
        expect(deep.ok).toBe(false);
        expect(deep.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ path: 'flow[3].thread_of', code: 'thread_depth' }),
                expect.objectContaining({ path: 'flow[4]', code: 'conflict' }),
                expect.objectContaining({ path: 'flow[5].folder', code: 'conflict' }),
            ])
        );

        const resolved = validateAutomationDocument(
            {
                name: 'Resolvers',
                triggers: [{ type: 'manual' }],
                where: { device: 'mac', folder: 'app' },
                flow: [{ agent: 'a1', role: 'Review', do: 'Check' }],
            },
            {
                resolvers: {
                    device: () => ({ status: 'ambiguous', choices: ['mac-mini', 'mac-pro'] }),
                    folder: () => ({ status: 'ok', id: 'f1', warning: 'Repository has no branch protection' }),
                    role: () => ({ status: 'missing' }),
                },
            }
        );
        expect(resolved.ok).toBe(false);
        expect(resolved.errors).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    path: 'where.device',
                    code: 'ambiguous_device',
                    message: expect.stringContaining('mac-mini, mac-pro'),
                }),
                expect.objectContaining({ path: 'flow[0].role', code: 'unknown_role' }),
            ])
        );
        expect(resolved.warnings).toContainEqual(
            expect.objectContaining({ path: 'where.folder', message: 'Repository has no branch protection' })
        );
    });

    it('reports YAML syntax errors with line numbers', () => {
        const broken = 'name: Broken\nflow:\n  - agent: [unclosed\n';
        const res = validateAutomationYaml(broken);
        expect(res.ok).toBe(false);
        expect(res.errors[0]).toMatchObject({ code: 'yaml_syntax', line: expect.any(Number) });
    });

    it('rejects cyclic YAML aliases, deep nesting, oversized YAML, alias bombs, and cyclic JS objects without throwing', () => {
        // Cyclic YAML alias in flow (regression for RangeError stack overflow).
        const cyclicFlowYaml = `name: Cyclic Flow
triggers:
  - type: manual
flow: &self
  - parallel:
      - *self
      - script: ok
        run: echo hi
`;
        const cyclicFlow = validateAutomationYaml(cyclicFlowYaml);
        expect(cyclicFlow.ok).toBe(false);
        expect(cyclicFlow.errors).toContainEqual(expect.objectContaining({ code: 'yaml_cycle' }));

        // Deeply nested parallel blocks exceeding MAX_AUTOMATION_NESTING_DEPTH.
        let nested: Record<string, unknown> = { script: 'leaf', run: 'true' };
        for (let i = 0; i <= MAX_AUTOMATION_NESTING_DEPTH + 2; i++) {
            nested = { parallel: [nested, { script: `s${i}`, run: 'true' }] };
        }
        const deepDoc = validateAutomationDocument({
            name: 'Deep',
            triggers: [{ type: 'manual' }],
            flow: [nested],
        });
        expect(deepDoc.ok).toBe(false);
        expect(deepDoc.errors).toContainEqual(expect.objectContaining({ code: 'nesting_too_deep' }));

        // Cyclic JS object passed directly to validateAutomationDocument.
        const cyclicObj: Record<string, unknown> = {
            name: 'Cyclic JS',
            triggers: [{ type: 'manual' }],
            flow: [],
        };
        (cyclicObj.flow as unknown[]).push({ parallel: [cyclicObj.flow, { script: 'a', run: 'true' }] });
        const cyclicJs = validateAutomationDocument(cyclicObj);
        expect(cyclicJs.ok).toBe(false);
        expect(cyclicJs.errors).toContainEqual(expect.objectContaining({ code: 'cyclic_reference' }));

        // Oversized YAML text.
        const huge = `name: Huge\ntriggers:\n  - type: manual\nflow:\n  - script: s\n    run: "${'a'.repeat(MAX_AUTOMATION_YAML_BYTES + 128)}"\n`;
        const oversized = validateAutomationYaml(huge);
        expect(oversized.ok).toBe(false);
        expect(oversized.errors).toContainEqual(expect.objectContaining({ code: 'too_large' }));

        // YAML alias expansion bomb (billion-laughs style).
        const bomb = `name: Bomb
triggers:
  - type: manual
description:
  a: &a [x, x, x, x]
  b: &b [*a, *a, *a, *a]
  c: &c [*b, *b, *b, *b]
  d: &d [*c, *c, *c, *c]
  e: &e [*d, *d, *d, *d]
flow:
  - script: s
    run: echo hi
`;
        const bombRes = validateAutomationYaml(bomb);
        expect(bombRes.ok).toBe(false);
        expect(['yaml_alias_limit', 'too_complex']).toContain(bombRes.errors[0]?.code);
    });

    it('validates automation run IDs and step IDs strictly against path escapes', () => {
        expect(isValidAutomationRunId('atr_01MBA70TBDJDPP4N0E19E7EP33')).toBe(true);
        expect(isValidAutomationRunId('run-1_ok')).toBe(true);
        for (const bad of ['', '../../escape', '../x', 'a/b', 'a\\b', '.hidden', 'has space', 'id.dot']) {
            expect(isValidAutomationRunId(bad)).toBe(false);
        }
        expect(isValidAutomationStepId('step_1-ok')).toBe(true);
        for (const bad of ['', '../step', 'a/b', 'Upper', '_leading']) {
            expect(isValidAutomationStepId(bad)).toBe(false);
        }
    });
});

describe('a task trigger', () => {
    const codes = (trigger: Record<string, unknown>, resolvers?: AutomationResolvers) =>
        validateAutomationDocument(
            { name: 'Fix', triggers: [{ type: 'task', ...trigger }], flow: [{ agent: 'fix', do: 'Fix it' }] },
            { resolvers }
        )
            .errors.filter(({ path }) => path.startsWith('triggers'))
            .map(({ path, code }) => `${path} ${code}`);

    it('takes lists of values, and an empty field does not matter', () => {
        expect(codes({ when: { status: ['To do'], labels: [], priority: ['urgent', 'low'] } })).toEqual([]);
    });

    it.each([{}, { when: {} }, { when: { status: [], labels: [] } }])('is refused without a condition: %j', trigger => {
        expect(codes(trigger)).toEqual(['triggers[0].when no_conditions']);
    });

    it('is refused with fields and values that are none', () => {
        expect(codes({ when: { status: 'To do' } })).toEqual(['triggers[0].when.status invalid_type']);
        expect(codes({ when: { status: ['To do'], owner: ['Ann'] }, at: 1 })).toEqual([
            'triggers[0].at unknown_field',
            'triggers[0].when.owner unknown_field',
        ]);
        expect(codes({ when: { priority: ['top'], labels: [''] } })).toEqual([
            'triggers[0].when.priority[0] invalid_value',
            'triggers[0].when.labels[0] invalid_value',
        ]);
        expect(codes({ when: { labels: Array.from({ length: 51 }, (_, n) => `l${n}`) } })).toEqual([
            'triggers[0].when.labels too_many',
        ]);
    });

    it('knows one thing by two names', () => {
        const label = () => ({ status: 'ok' as const, id: 'lbl_1', label: 'Bug' });
        expect(codes({ when: { labels: ['bug', 'lbl_1'] } }, { label })).toEqual([
            'triggers[0].when.labels[1] duplicate_value',
        ]);
    });
});

describe('an event trigger', () => {
    const words = (text: string) => ({ en: text, es: text, ru: text });
    const service: IntegrationDescription = {
        id: 'tickets',
        name: 'Tickets',
        fields: [],
        triggers: [
            {
                id: 'opened',
                label: words('Opened'),
                conditions: [
                    { id: 'kind', label: words('Kind'), values: [{ id: 'bug', label: words('Bug') }] },
                    { id: 'queue', label: words('Queue'), values: 'text' },
                    { id: 'room', label: words('Room'), values: 'find', required: true },
                ],
            },
        ],
    };
    const room = { id: 'R1', name: 'Support' };
    const checked = (trigger: Record<string, unknown>, isKnown = true) => {
        const { errors, warnings } = validateAutomationDocument(
            {
                name: 'Answer',
                triggers: [{ type: 'event', connection: 'Ours', on: 'opened', when: { room: [room] }, ...trigger }],
                flow: [{ agent: 'fix', do: 'Fix it' }],
            },
            isKnown
                ? {
                      resolvers: {
                          connection: name => (name === 'Ours' ? { status: 'ok', id: 'con_1' } : { status: 'missing' }),
                      },
                      integrationOf: () => service,
                  }
                : {}
        );
        const said = (issues: typeof errors) => issues.map(({ path, code }) => `${path.slice(12)} ${code}`);
        return { errors: said(errors), warnings: said(warnings) };
    };

    it('takes what its service describes', () => {
        const when = { kind: ['bug'], queue: ['a', 'b'], room: [room] };
        for (const who_can_start of [undefined, 'team', { people: [{ id: '7', name: 'ann' }] }])
            expect(checked({ when, who_can_start })).toEqual({ errors: [], warnings: [] });
    });

    it('warns when anyone can start it', () => {
        expect(checked({ who_can_start: 'anyone' })).toEqual({
            errors: [],
            warnings: ['who_can_start anyone_can_start'],
        });
    });

    it.each([
        [{ connection: 'Theirs' }, ['connection unknown_connection']],
        [{ connection: undefined }, ['connection required']],
        [{ on: 'closed' }, ['on unknown_event']],
        [{ when: { room: [room], owner: ['ann'] } }, ['when.owner unknown_field']],
        [{ when: {} }, ['when.room required']],
        [{ when: { room: [] } }, ['when.room required']],
        [{ when: { room: ['Support'] } }, ['when.room[0] invalid_value']],
        [{ when: { room: [room], kind: ['idea'] } }, ['when.kind[0] invalid_value']],
        [{ when: { room: [room], queue: [room] } }, ['when.queue[0] invalid_value']],
        [{ when: { room: [room, { ...room, name: 'Help' }] } }, ['when.room[1] duplicate_value']],
        [{ when: { room: [room], queue: 'a' } }, ['when.queue invalid_type']],
        [{ who_can_start: 'everyone' }, ['who_can_start invalid_value']],
        [{ who_can_start: { people: [] } }, ['who_can_start.people required']],
        [{ who_can_start: { people: ['ann'] } }, ['who_can_start.people[0] invalid_value']],
        [{ token: 'x' }, ['token unknown_field']],
    ])('refuses %j', (trigger, errors) => {
        expect(checked(trigger).errors).toEqual(errors);
    });

    it('is checked for its form where the service is not known', () => {
        expect(checked({ on: 'closed', when: { owner: ['ann', room] } }, false).errors).toEqual([]);
        expect(checked({ when: { owner: 'ann' }, who_can_start: 1 }, false).errors).toEqual([
            'when.owner invalid_type',
            'who_can_start invalid_value',
        ]);
    });
});
