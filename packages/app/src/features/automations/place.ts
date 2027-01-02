/** What the Automations section shows. It is a place of the window like an open chat, so Back and Forward go through it. */
export type AutomationsPlace =
    | { page: 'runs'; automationId?: string }
    | { page: 'list' }
    /** `withChat`: the chat that changes it stands beside it, as the chat or the new-chat page the window has selected. */
    | { page: 'automation'; automationId: string; withChat?: true }
    /** A new one that is not saved yet, from a ready automation. */
    | { page: 'new'; template: string }
    | { page: 'run'; runId: string };
