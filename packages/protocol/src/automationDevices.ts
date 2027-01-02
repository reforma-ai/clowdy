import { z } from 'zod';

import {
    AUTOMATION_RUN_ANSWER_OPERATION,
    AUTOMATION_RUN_MESSAGE_OPERATION,
    AUTOMATION_RUN_RETRY_OPERATION,
    AUTOMATION_RUN_START_OPERATION,
    AUTOMATION_RUNS_PROGRESS_OPERATION,
    AUTOMATION_RUNS_STOP_OPERATION,
} from './automationDelivery';

/**
 * Work that Cloud starts on a device for an Organization, and who may open it. Such a chat belongs to the Automations account of the
 * Organization, so no person sees it with their ordinary access to the device. A person opens it through a connection of its own that
 * acts as the account inside one Space (`/v1/machines/:machine/spaces/:space/automations/daemon`) and can do only what is listed here.
 */

/** Who stands behind a request made as the account: a person with access to the Space, or Cloud itself. */
export type AutomationCaller = 'member' | 'cloud';

/** From this contract revision a device knows requests made as the account. An older one would give them the access of an ordinary member. */
export const AUTOMATION_ACCESS_REVISION = 13;

export const AUTOMATION_READINESS_OPERATION = 'automation-readiness';

/** What Cloud does with the runs of a device. No person and no other connection may ask for these. */
export const AUTOMATION_CLOUD_RUN_OPERATIONS: readonly string[] = [
    AUTOMATION_RUN_START_OPERATION,
    AUTOMATION_RUN_RETRY_OPERATION,
    AUTOMATION_RUN_ANSWER_OPERATION,
    AUTOMATION_RUN_MESSAGE_OPERATION,
    AUTOMATION_RUNS_PROGRESS_OPERATION,
    AUTOMATION_RUNS_STOP_OPERATION,
];
/** Everything a device does for Cloud alone. */
export const isAutomationCloudOperation = (operation: string): boolean =>
    operation === AUTOMATION_READINESS_OPERATION || AUTOMATION_CLOUD_RUN_OPERATIONS.includes(operation);

/** Everything else is refused, at both ends of the tunnel. */
const OPERATIONS: Record<AutomationCaller, ReadonlySet<string>> = {
    member: new Set([
        'health',
        'snapshot',
        'events',
        'project-snapshot',
        'chat-items',
        'run-items',
        'run-item-image',
        'run-child-results',
        'project-attachments-upload',
        'project-attachment-read',
        'project-attachment-delete',
        'chat-outputs-list',
        'chat-output-file',
        'chat-pull-requests-list',
        'chat-ci-list',
        'git-changes',
        'git-file',
        'automation-run-log',
        'workspace-command',
    ]),
    cloud: new Set(['workspace-command', AUTOMATION_READINESS_OPERATION, ...AUTOMATION_CLOUD_RUN_OPERATIONS]),
};

const SEND = ['chatId', 'text', 'attachmentIds', 'mode'];
const ANSWER = ['runId', 'questionId', 'answer', 'attachmentIds', 'answers'];
const MEMBER_COMMANDS: Record<string, readonly string[]> = {
    'chat.send': SEND,
    'chat.removeQueued': ['chatId', 'itemId', 'keepFiles'],
    'chat.sendQueued': ['chatId', 'itemId'],
    'run.answer': ANSWER,
    'run.answerWithNote': [...ANSWER, 'note'],
    'run.decide': ['runId', 'approvalId', 'decision'],
    'run.cancelQuestion': ['runId', 'questionId'],
    'run.cancelQuestionTimeout': ['runId', 'questionId'],
    'run.cancel': ['runId'],
};
/** The commands a request may carry, with the fields it may fill. A field that names another chat, a file or a setting is not among them. */
const COMMANDS: Record<AutomationCaller, Record<string, readonly string[]>> = {
    member: MEMBER_COMMANDS,
    cloud: {
        'chat.create': [
            'projectId',
            'title',
            'mode',
            'autopilotPolicy',
            'engine',
            'model',
            'effort',
            'fast',
            'folderId',
            'workspace',
        ],
        'chat.send': SEND,
    },
};

export const allowsAutomationOperation = (caller: AutomationCaller, operation: string): boolean =>
    OPERATIONS[caller].has(operation);

export function allowsAutomationCommand(caller: AutomationCaller, command: unknown): boolean {
    if (!command || typeof command !== 'object') return false;
    const { type, requestId: _id, ...fields } = command as Record<string, unknown>;
    if (typeof type !== 'string' || !Object.hasOwn(COMMANDS[caller], type)) return false;
    if (type === 'chat.send' && fields.mode !== undefined && fields.mode !== 'steer' && fields.mode !== 'queue')
        return false;
    const allowed = COMMANDS[caller][type]!;
    return Object.entries(fields).every(([name, value]) => value === undefined || allowed.includes(name));
}

/** The `details` of a refusal to show the changes of an automation chat: why there are none to show. */
export interface AutomationChangesRefusal {
    /** The chat works in a folder, or a worktree, where somebody else may work too, so what changed there is not only its own. */
    reason: 'shared_folder';
}

// --- Whether a device is ready ---

export const AUTOMATION_CHECKS = ['organization', 'online', 'agents', 'project', 'git'] as const;
export type AutomationCheckId = (typeof AUTOMATION_CHECKS)[number];
export type AutomationCheckAnswer = 'yes' | 'no' | 'unknown';
/** Who can put it right. `nobody`: it is done by itself, or there is nothing to do. */
export type AutomationFixer = 'admin' | 'owner' | 'nobody';

/** Why a check answers what it does. Each has its words in the app and in `AUTOMATION_REASON_TEXT`. */
export const AUTOMATION_REASONS = [
    'ready',
    'not_in_organization',
    'not_open',
    'no_space_access',
    'offline',
    'remote_off',
    'old_version',
    'no_answer',
    'not_checked',
    'no_agents',
    'agent_missing',
    'agent_signed_out',
    'agent_unknown',
    'will_clone',
    'clone_denied',
    'clone_unknown',
    'no_repository',
    'git_missing',
    'push_denied',
    'push_unknown',
    'pull_requests_signed_out',
    'pull_requests_unknown',
    'pull_requests_unsupported',
    'organization_git',
    'connection_broken',
    'connection_no_pull_requests',
] as const;
export type AutomationReason = (typeof AUTOMATION_REASONS)[number];

const answer$ = z.enum(['yes', 'no', 'unknown']);
const reason$ = z.enum(AUTOMATION_REASONS);
const fixer$ = z.enum(['admin', 'owner', 'nobody']);
/** Names shown to people: an agent, a folder, a login. Anything longer or with a control character is not one. */
const name$ = z
    .string()
    .min(1)
    .max(200)
    .regex(/^[^\p{Cc}]+$/u);

const check$ = z.object({
    answer: answer$,
    reason: reason$,
    fixedBy: fixer$,
    /** The agent or the folder the reason is about. */
    subject: name$.optional(),
});
export type AutomationCheck = z.infer<typeof check$>;

const agent$ = z.object({
    id: name$,
    name: name$,
    answer: answer$,
    reason: reason$,
    /** What pays for the agent. Never whose account it is. */
    account: z.enum(['subscription', 'api-key', 'other']).optional(),
});
export type AutomationAgentReadiness = z.infer<typeof agent$>;

const account$ = z.object({ host: name$, login: name$ });

/** What a device says of itself. Cloud drops a field it does not know, so a newer device may add one and nothing nobody decided to send is kept. */
export const automationDeviceReportSchema = z.object({
    agents: check$,
    /** Absent when no Space was named. */
    project: check$.optional(),
    git: check$,
    agentList: z.array(agent$).max(50),
    /** The account whose name pull requests carry, by host. */
    pullRequestAccounts: z.array(account$).max(20),
    /** The same for each folder of the Space by itself. An automation needs only its own. */
    folders: z
        .array(
            z.object({
                id: z.string().min(1).max(200),
                project: check$,
                git: check$,
                account: account$.optional(),
                /** What went through the connection of the Organization when it was asked. Cloud's own words, whatever a device says here. */
                organization: z.object({ push: z.boolean(), pullRequests: z.boolean() }).optional(),
            })
        )
        .max(100)
        .optional(),
});
export type AutomationDeviceReport = z.infer<typeof automationDeviceReportSchema>;

const folder$ = z.strictObject({
    id: z.string().min(1).max(200),
    name: z.string().max(200),
    git: z.strictObject({ url: z.string().min(1).max(2048) }).nullable(),
    /** What goes through the GitHub connection of the Organization here, and not through the Git of the device. */
    organization: z
        .strictObject({
            clone: z.boolean(),
            push: z.boolean(),
            pullRequests: z.boolean(),
            /** What of it GitHub refuses. Nothing else is tried in its place. */
            broken: z
                .strictObject({
                    clone: z.literal(true).optional(),
                    push: z.literal(true).optional(),
                    pullRequests: z.literal(true).optional(),
                })
                .optional(),
            /** The name its pull requests carry. */
            login: name$.optional(),
        })
        .optional(),
});
export const automationReadinessRequestSchema = z.strictObject({
    /** The Space the work is for. Without it the device answers for no project. */
    space: z.strictObject({ id: z.string().min(1).max(200), folders: z.array(folder$).max(100) }).optional(),
    /** The agents to check. Without it, the ones the device itself would use. */
    agents: z.array(z.string().min(1).max(64)).min(1).max(20).optional(),
});
export type AutomationReadinessRequest = z.infer<typeof automationReadinessRequestSchema>;

export interface AutomationDeviceReadiness {
    /** `true` only when every check says yes. */
    ready: boolean;
    /** In the order of `AUTOMATION_CHECKS`. `project` is left out when no Space was named. */
    checks: (AutomationCheck & { id: AutomationCheckId })[];
    agents: AutomationAgentReadiness[];
    pullRequestAccounts: { host: string; login: string }[];
    /** When the device said it, in epoch milliseconds. Older than now for a device that is away. Absent when it never did. */
    checkedAt?: number;
}

export interface AutomationDevice {
    machineId: string;
    name: string;
    ownerName: string;
    online: boolean;
    readiness: AutomationDeviceReadiness;
}

/** The reasons in words, for an agent that reads them in a shell. */
export const AUTOMATION_REASON_TEXT: Record<AutomationReason, string> = {
    ready: 'Ready',
    not_in_organization: 'The device does not belong to the Organization',
    not_open: 'The device is not open to automations',
    no_space_access: 'The Automations account has no access to this Space',
    offline: 'The device is offline',
    remote_off: 'Remote access is off on the device',
    old_version: 'The device needs a newer version of Clowdy',
    no_answer: 'The device did not answer',
    not_checked: 'Not checked',
    no_agents: 'No agent is turned on',
    agent_missing: 'The agent is not installed',
    agent_signed_out: 'The agent is signed out',
    agent_unknown: 'The agent did not say whether it is signed in',
    will_clone: 'The repository will be cloned on the first run',
    clone_denied: 'The device has no access to the repository',
    clone_unknown: 'Access to the repository could not be checked',
    no_repository: 'No repository',
    git_missing: 'Git is not installed',
    push_denied: 'Git cannot push to the repository',
    push_unknown: 'Access to push could not be checked',
    pull_requests_signed_out: 'No GitHub or GitLab account can open pull requests',
    pull_requests_unknown: 'Access to open pull requests could not be checked',
    pull_requests_unsupported: 'Pull requests will not be opened on this Git host',
    organization_git: 'Git works through the GitHub connection of the Organization',
    connection_broken: 'The Clowdy GitHub App has no access to the repository or lacks a permission',
    connection_no_pull_requests: 'The Clowdy GitHub App may not open pull requests in the repository',
};
