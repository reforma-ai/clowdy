import { readFileSync } from 'node:fs';
import {
    flattenAutomationSteps,
    isAgentStep,
    validateAutomationDocument,
    validateAutomationYaml,
} from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { AUTOMATION_TEMPLATES, type TemplatePlaces } from './templates';

const status = (id: string, name: string, category: 'backlog' | 'todo' | 'done') => ({ id, name, category });
const STATUSES = [status('s1', 'Later', 'backlog'), status('s2', 'Ready', 'todo'), status('s3', 'Done', 'done')];
const REVIEW = { id: 'review', label: 'Review' };

const places = (more: Partial<TemplatePlaces> & { statuses?: typeof STATUSES } = {}): TemplatePlaces => {
    const { statuses = STATUSES, ...rest } = more;
    return {
        choices: {
            statuses: statuses as unknown as TemplatePlaces['choices']['statuses'],
            options: {
                status: statuses.map(({ id, name }) => ({ id, name, label: name })),
                labels: [],
                priority: [],
                assignees: [],
            },
        },
        folders: [{ name: 'website' }],
        roles: [{ id: 'default', label: 'Default' }, REVIEW],
        ...rest,
    };
};

const fixABug = (more?: Parameters<typeof places>[0]) => {
    const template = AUTOMATION_TEMPLATES.find(({ id }) => id === 'bug')!;
    if (!('documentFor' in template)) throw new Error('It does not ask for the Space');
    return template.documentFor(places(more));
};
const rolesOf = (roles: TemplatePlaces['roles']) =>
    Object.fromEntries(
        flattenAutomationSteps(fixABug({ roles }).flow).flatMap(({ id, step }) =>
            isAgentStep(step) ? [[id, step.role]] : []
        )
    );

describe('the ready automation that fixes a bug', () => {
    it('should lack only the device, the label and the test command', () => {
        const document = fixABug();

        const { errors } = validateAutomationDocument(document, { requireDevice: true, requireFolder: true });

        expect(errors.map(({ path }) => path)).toEqual(['where.device', 'flow[1].run']);
        expect(document.triggers).toEqual([{ type: 'task', when: { status: ['Ready'] } }]);
    });

    it('should have both reviewers report to the orchestrator, which goes on after them', () => {
        const steps = flattenAutomationSteps(fixABug().flow).map(({ path, step }) => [
            path,
            isAgentStep(step) ? (step.thread_of ?? step.continue) : step.if_fails,
        ]);

        expect(steps).toEqual([
            ['flow[0]', undefined],
            ['flow[1]', { tell: 'lead' }],
            ['flow[2].parallel[0]', 'lead'],
            ['flow[2].parallel[1]', 'lead'],
            ['flow[3]', 'lead'],
        ]);
    });

    it('should tell its agents the same as the example of the automations skill', () => {
        const skill = readFileSync(
            new URL('../../../../system-skills/skills/automations/references/examples.md', import.meta.url),
            'utf8'
        );
        const yaml = /```yaml\n(name: Fix a bug\n[\s\S]*?)```/.exec(skill)![1]!;
        const told = (flow: ReturnType<typeof fixABug>['flow']) =>
            flattenAutomationSteps(flow).flatMap(({ id, step }) => (isAgentStep(step) ? [[id, step.do.trim()]] : []));

        expect(told(fixABug().flow)).toEqual(told(validateAutomationYaml(yaml).document!.flow));
    });

    it('should leave the folder to the person when there are several', () => {
        expect(fixABug({ folders: [{ name: 'website' }, { name: 'blog' }] }).where).toEqual({ chat: 'same' });
    });

    it('should start from any column when none is for work to do', () => {
        expect(fixABug({ statuses: [STATUSES[0]!] }).triggers).toEqual([{ type: 'task', when: {} }]);
    });

    it.each([
        ['a role for security', [REVIEW, { id: 'r7', label: 'Security' }], 'Review', 'Security'],
        ['no role for security', [REVIEW], 'Review', 'Review'],
        ['a renamed review', [{ id: 'review', label: 'Critic' }], 'Critic', 'Critic'],
        ['two roles of one name', [REVIEW, { id: 'r8', label: 'review' }], 'review', 'review'],
        ['neither', [{ id: 'default', label: 'Default' }], undefined, undefined],
    ])('should use the roles of the Organization with %s', (_, roles, code, security) => {
        expect(rolesOf(roles)).toEqual({
            lead: undefined,
            'code-review': code,
            'security-review': security,
            finish: undefined,
        });
    });
});
