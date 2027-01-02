import * as m from '@clowdy/i18n/messages';

import type { AutomationDocument } from '@clowdy/protocol';

/** A ready automation a person can start from. More of them go in this list. */
export interface AutomationTemplate {
    id: string;
    name: () => string;
    description: () => string;
    document: () => AutomationDocument;
}

const timezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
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

export const templateOf = (id: string): AutomationTemplate =>
    AUTOMATION_TEMPLATES.find(template => template.id === id) ?? AUTOMATION_TEMPLATES.at(-1)!;
