import * as m from '@clowdy/i18n/messages';

import { valueOf } from './taskChoices';

import type { AutomationDocument, BackendFolder, DelegationRoleProfile, IntegrationConnection } from '@clowdy/protocol';
import type { TaskChoices } from './taskChoices';

/** What a ready automation is made from in this Space. */
export interface TemplatePlaces {
    choices: Pick<TaskChoices, 'statuses' | 'options'>;
    folders: readonly Pick<BackendFolder, 'name'>[];
    roles: readonly Pick<DelegationRoleProfile, 'id' | 'label'>[];
    connections: readonly Pick<IntegrationConnection, 'service' | 'name'>[];
}

/** What only a person knows, and a ready automation cannot be saved without. A device is always asked for. */
export interface TemplateAsks {
    folder: boolean;
    /** Each start from a task names a label, or every task of the Space would be work for it. */
    label: boolean;
    /** The script that waits for the test command of the project. */
    testStep?: string;
}

/** A ready automation a person can start from. More of them go in this list. */
export type AutomationTemplate = {
    id: string;
    name: () => string;
    description: () => string;
    /** It is offered where this service is connected. */
    service?: string;
} & (
    | { document: () => AutomationDocument }
    | { asks: TemplateAsks; documentFor: (places: TemplatePlaces) => AutomationDocument }
);

const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The first of the roles that is there, as a document names it. Without any the agent works in the Default role. */
function roleOf(
    roles: TemplatePlaces['roles'],
    ...wanted: ((role: TemplatePlaces['roles'][number]) => boolean)[]
): { role?: string } {
    const role = wanted.map(fits => roles.find(fits)).find(found => found !== undefined);
    if (!role) return {};
    const isShared = roles.some(other => other !== role && (same(other.label, role.label) || other.id === role.label));
    return { role: role.label && !isShared ? role.label : role.id };
}

/** The column for work that is ready to begin, whatever this Space calls it. */
function toDo({ statuses, options }: TemplatePlaces['choices']): { status?: string[] } {
    const status = statuses.find(({ category }) => category === 'todo');
    const option = options.status.find(({ id }) => id === status?.id);
    return option ? { status: [valueOf(options.status, option)] } : {};
}

const isReview = ({ id }: { id: string }) => id === 'review';
/** No such role is built in, so an Organization that has one made it for this. */
const isSecurity = ({ id, label }: { id: string; label: string }) => /security/i.test(`${id} ${label}`);

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
    {
        id: 'bug',
        name: m.automation_template_bug,
        description: m.automation_template_bug_description,
        asks: { folder: true, label: true, testStep: 'tests' },
        documentFor: ({ choices, folders, roles }) => ({
            name: m.automation_template_bug(),
            triggers: [{ type: 'task', when: toDo(choices) }],
            where: { ...(folders.length === 1 && { folder: folders[0]!.name }), chat: 'same' },
            // The reviews are steps of their own.
            work: { ask: true, tests: true, review: { code: false, visual: false }, result: 'pull request' },
            flow: [
                {
                    agent: 'lead',
                    name: m.automation_template_bug_fix(),
                    do: m.automation_template_bug_fix_instruction(),
                },
                { script: 'tests', name: m.automation_template_bug_tests(), run: '', if_fails: { tell: 'lead' } },
                {
                    id: 'reviews',
                    parallel: [
                        {
                            agent: 'code-review',
                            name: m.automation_template_bug_review(),
                            ...roleOf(roles, isReview),
                            thread_of: 'lead',
                            do: m.automation_template_bug_review_instruction(),
                        },
                        {
                            agent: 'security-review',
                            name: m.automation_template_bug_security(),
                            ...roleOf(roles, isSecurity, isReview),
                            thread_of: 'lead',
                            do: m.automation_template_bug_security_instruction(),
                        },
                    ],
                },
                {
                    agent: 'finish',
                    name: m.automation_template_bug_finish(),
                    continue: 'lead',
                    do: m.automation_template_bug_finish_instruction(),
                },
            ],
        }),
    },
    {
        id: 'review',
        name: m.automation_template_review,
        description: m.automation_template_review_description,
        service: 'github',
        asks: { folder: true, label: false },
        documentFor: ({ folders, roles, connections }) => {
            const connection = connections.find(({ service }) => service === 'github')?.name ?? '';
            return {
                name: m.automation_template_review(),
                triggers: [
                    { type: 'event', connection, on: 'opened' },
                    { type: 'event', connection, on: 'tagged' },
                ],
                where: { ...(folders.length === 1 && { folder: folders[0]!.name }), chat: 'same' },
                // Its own work is the review. What it pushes, somebody asked for.
                work: { ask: true, tests: true, review: { code: false, visual: false }, result: 'nothing' },
                flow: [
                    {
                        agent: 'review',
                        name: m.automation_template_review_step(),
                        ...roleOf(roles, isReview),
                        do: m.automation_template_review_instruction(),
                    },
                ],
            };
        },
    },
    {
        id: 'upkeep',
        name: m.automation_template_upkeep,
        description: m.automation_template_upkeep_description,
        document: () => ({
            name: m.automation_template_upkeep(),
            triggers: [
                { type: 'schedule', days: ['mon', 'tue', 'wed', 'thu', 'fri'], at: '03:00', timezone: timezone() },
            ],
            work: { ask: false, tests: true, review: { code: true, visual: false }, result: 'pull request' },
            flow: [
                {
                    agent: 'upkeep',
                    name: m.automation_template_upkeep_step(),
                    do: m.automation_template_upkeep_instruction(),
                },
            ],
        }),
    },
    {
        id: 'empty',
        name: m.automation_template_empty,
        description: m.automation_template_empty_description,
        document: () => ({
            name: '',
            triggers: [{ type: 'manual' }],
            flow: [{ agent: 'agent-1', do: '' }],
        }),
    },
];

/** Those that can work with what the Organization has connected. */
export const templatesFor = (connections: readonly Pick<IntegrationConnection, 'service'>[]) =>
    AUTOMATION_TEMPLATES.filter(
        ({ service }) => service === undefined || connections.some(each => each.service === service)
    );

export const templateOf = (id: string): AutomationTemplate =>
    AUTOMATION_TEMPLATES.find(template => template.id === id) ?? AUTOMATION_TEMPLATES.at(-1)!;
