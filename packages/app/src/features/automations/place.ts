/** What the Automations section shows. It is a place of the window like an open chat, so Back and Forward go through it. */
export type AutomationsPlace =
    | { page: 'runs'; automationId?: string }
    | { page: 'list' }
    | { page: 'automation'; automationId: string }
    /** A new one that is not saved yet, from a ready automation. */
    | { page: 'new'; template: string }
    | { page: 'run'; runId: string };
