import { z } from 'zod';

import { GLOBAL_PERMISSION_PRESETS, MAX_SIGN_IN_CODE_CHARS, PERMISSION_PRESETS } from './agents';
import { MAX_ATTACHMENTS_PER_MESSAGE, MAX_PROJECT_FOLDERS, MAX_PROJECT_ICON_LENGTH } from './api';
import { AUTOMATION_RUN_ID_PATTERN } from './automations';
import { browserAnnotationSchema, MAX_BROWSER_COMMENTS } from './browserAnnotations';
import {
    isSafeTaskOutputUrl,
    LAST_USED,
    MAX_TASK_ASSIGNEES,
    MAX_TASK_LABEL_NAME,
    MAX_TASK_OUTPUT_TITLE,
    MAX_TASK_OUTPUT_URL,
    MAX_TASK_REFERENCE_PATH,
    MAX_TASK_REFERENCES,
    NO_PROJECT_ICON,
} from './domain';
import { MCP_SERVER_NAME, MCP_TRANSPORTS, RESERVED_MCP_SERVER_NAME } from './mcp';
import { quoteReferencesSchema } from './quotes';
import { RUN_CONCURRENCY_MAX } from './runConcurrency';

import type { AutopilotLevelProfiles } from './domain';
import type { MessageDescriptor } from './messages';

export { MCP_SERVER_NAME };

/**
 * Everything a client may ask the daemon to do. Each command carries a `requestId`; sending the same id again
 * returns the first result instead of acting twice, so a retry after a dropped response is safe.
 */
export const taskPriority = z.enum(['urgent', 'high', 'medium', 'low']);
export const taskEstimate = z.enum(['xs', 's', 'm', 'l', 'xl']);

const base = { requestId: z.string().min(8).max(100) };

const questionNoteSchema = z.object({
    text: z.string(),
    attachmentIds: z.array(z.string()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
});

export type QuestionNoteInput = z.infer<typeof questionNoteSchema>;

const questionAnswerEntrySchema = z.object({
    answer: z.string(),
    attachmentIds: z.array(z.string()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
    note: questionNoteSchema.optional(),
});

export type QuestionEntryAnswerInput = z.infer<typeof questionAnswerEntrySchema>;

const questionAnswerFields = {
    ...base,
    runId: z.string(),
    questionId: z.string(),
    answer: z.string().optional(),
    attachmentIds: z.array(z.string()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
    answers: z.record(z.string(), questionAnswerEntrySchema).optional(),
};

const hasQuestionAnswer = ({ answer, answers }: { answer?: string; answers?: unknown }) =>
    answer !== undefined || answers !== undefined;
const missingQuestionAnswer = { message: 'Either answer or answers is required' };

const chatMode = z.enum(['autopilot', 'default']);
export const autopilotLevelSchema = z.enum(['off', 'safe', 'full']);
export const autopilotDeliveryModeSchema = z.enum(['none', 'keep', 'merge-checkout', 'pr']);
export const autopilotTriageCommentsSchema = z.enum(['bots', 'all']);
export const autopilotCiWakeSchema = z.enum(['off', 'failures', 'all']);
export const autopilotPolicySchema = z
    .object({
        level: autopilotLevelSchema,
        lastActiveLevel: z.enum(['safe', 'full']).optional(),
        permissions: z.enum(GLOBAL_PERMISSION_PRESETS).optional(),
        grill: z.boolean().optional(),
        grillTimeoutMinutes: z.number().int().min(0).max(1440).optional(),
        continueTasks: z.boolean().optional(),
        ciWake: autopilotCiWakeSchema.optional(),
        tests: z.boolean().optional(),
        review: z
            .object({
                code: z.boolean(),
                visual: z.boolean(),
            })
            .strict(),
        delivery: z
            .object({
                mode: autopilotDeliveryModeSchema,
                triage: z
                    .object({
                        enabled: z.boolean(),
                        conflicts: z.boolean().optional(),
                        // Older clients still send it. The checks of a linked PR are followed on their own (`ChatCiRun`).
                        ci: z.boolean().optional(),
                        bots: z.boolean().optional(),
                        humans: z.boolean().optional(),
                        comments: autopilotTriageCommentsSchema.optional(),
                        autoReply: z.boolean(),
                        mergeWhenReady: z.boolean(),
                    })
                    .strict(),
            })
            .strict(),
    })
    .strict();
export const autopilotPreferencesSchema = z
    .object({
        permissions: z.enum(GLOBAL_PERMISSION_PRESETS).optional(),
        grill: z.boolean(),
        grillTimeoutMinutes: z.number().int().min(0).max(1440).optional(),
        continueTasks: z.boolean().optional(),
        ciWake: autopilotCiWakeSchema.optional(),
        tests: z.boolean().optional(),
        review: autopilotPolicySchema.shape.review,
        delivery: autopilotPolicySchema.shape.delivery,
    })
    .strict();
export const autopilotLevelProfilesSchema = z
    .object({
        off: autopilotPreferencesSchema,
        safe: autopilotPreferencesSchema,
        full: autopilotPreferencesSchema,
    })
    .partial()
    .strict();
const engine = z.string().min(1).max(64);
const model = z.string().min(1).max(200);
const chatWorkspaceChoice = z.union([
    // The prefix's own limits and rules are the daemon's to check (`branchPrefixProblem`), so a refusal says which one it is; the schema only keeps the text short.
    z
        .object({
            mode: z.literal('new'),
            base: z.string().min(1).max(300).optional(),
            branchPrefix: z.string().max(500).optional(),
            branchName: z.string().max(200).optional(),
        })
        .strict(),
    z.object({ mode: z.literal('existing'), path: z.string().min(1) }).strict(),
    // What is a branch name is git's to say (`GitSwitch`), so a refusal names the rule; the schema only keeps the text short.
    z.object({ mode: z.literal('main'), branch: z.string().max(1000) }).strict(),
]);
const effort = z.string().min(1).max(64);
const imageProvider = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/);
/** A task output: a file or folder inside a Space folder, or an HTTP(S) URL (such as a PR or external link). */
const taskFileReference = z
    .object({
        kind: z.literal('file').optional(),
        folderId: z.string().min(1),
        path: z.string().min(1).max(MAX_TASK_REFERENCE_PATH),
    })
    .strict();
const taskUrlReference = z
    .object({
        kind: z.literal('url'),
        url: z
            .string()
            .trim()
            .min(1)
            .max(MAX_TASK_OUTPUT_URL)
            .refine(isSafeTaskOutputUrl, 'URL must use http or https without credentials'),
        title: z.string().trim().min(1).max(MAX_TASK_OUTPUT_TITLE).optional(),
    })
    .strict();
const taskReference = z.union([taskFileReference, taskUrlReference]);
const taskReferences = z.array(taskReference).max(MAX_TASK_REFERENCES);
const taskAssignee = z.object({ kind: z.enum(['user', 'role']), id: z.string(), name: z.string() });
/** A label's name; the daemon trims it and refuses one that is empty or that another label of the project has ignoring case. */
const labelName = z.string().max(MAX_TASK_LABEL_NAME * 4);
/** A label's color as a hex color (`#rrggbb`, in any case; the daemon keeps it in lower case). */
const labelColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'A color is written #rrggbb');
export const delegationChoiceSchema = z
    .object({ kind: z.literal('model'), engine, model, effort: effort.optional() })
    .strict();
const delegationPoolSchema = z
    .array(delegationChoiceSchema)
    .refine(
        pool =>
            new Set(pool.map(choice => JSON.stringify([choice.engine, choice.model, choice.effort]))).size ===
            pool.length,
        'A model and effort can only appear once in a role'
    );
export const delegationRoleIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,79}$/);
/**
 * The Clowdy tools a delegated role can be denied, by category. They are the daemon's own tools (shell commands and MCP tools it serves); the agent's
 * native tools (its shell, file edits, web access) are not here. A tool not listed stays available to every role: `workflow_result` is how a worker
 * returns its answer, and `ask_user` is never given to a delegated chat.
 */
export const DELEGATION_TOOL_CATEGORIES = [
    {
        id: 'tasks',
        label: 'Tasks',
        tools: [
            'task_start',
            'task_get',
            'task_list',
            'task_comments',
            'task_location_add',
            'task_location_update',
            'task_location_remove',
            'task_link',
            'task_create',
            'task_update',
            'task_comment',
            'task_attach',
            'task_detach',
            'task_archive',
            'task_unarchive',
            'task_assignees',
            'task_claim',
            'task_release',
        ],
    },
    {
        id: 'threads',
        label: 'Threads',
        tools: [
            'thread_spawn',
            'thread_tell',
            'thread_stop',
            'thread_archive',
            'thread_wait',
            'thread_output',
            'thread_log',
            'thread_list',
        ],
    },
    {
        id: 'workflows',
        label: 'Workflows',
        tools: [
            'workflow_validate',
            'workflow_run',
            'workflow_status',
            'workflow_history',
            'workflow_list',
            'workflow_stop',
        ],
    },
    {
        id: 'automations',
        label: 'Automations',
        tools: [
            'automation_devices',
            'automation_check',
            'automation_run',
            'automation_runs',
            'automation_run_get',
            'automation_log',
            'automation_cancel',
            'automation_retry',
            'automation_list',
            'automation_get',
            'automation_new',
            'automation_save',
            'automation_history',
            'automation_on',
            'automation_off',
            'automation_delete',
            'automation_again',
            'automation_reply',
        ],
    },
    {
        id: 'chats',
        label: 'Other chats',
        tools: [
            'chat_read',
            'chat_find',
            'chat_field',
            'chat_search',
            'chat_tell',
            'chat_pr_link',
            'chat_pr_unlink',
            'chat_output_add',
            'chat_output_remove',
            'chat_output_list',
            'chat_ci_follow',
            'chat_ci_unfollow',
        ],
    },
    {
        id: 'coordination',
        label: 'Board and locks',
        tools: ['board_post', 'board_list', 'lock_acquire', 'lock_release'],
    },
    { id: 'images', label: 'Images', tools: ['image_generate'] },
    { id: 'browser', label: 'Browser and computer', tools: ['browser', 'computer_js', 'computer_cleanup'] },
    // `git_post_commit` and `git_carry` stay out: the agent's git calls them, and a role that may use git may push with it.
    {
        id: 'git',
        label: 'Worktree and Git',
        tools: [
            'worktree_name',
            'worktree_move',
            'git_pr_attribution',
            'git_pr_create',
            'git_pr_list',
            'git_pr_comment',
            'git_pr_merge',
            'git_workflow_run',
        ],
    },
] as const;
export type DelegationToolCategory = (typeof DELEGATION_TOOL_CATEGORIES)[number]['id'];
export type DelegationTool = (typeof DELEGATION_TOOL_CATEGORIES)[number]['tools'][number];
export const DELEGATION_TOOLS = DELEGATION_TOOL_CATEGORIES.flatMap(category => category.tools) as DelegationTool[];
const categoryIds = DELEGATION_TOOL_CATEGORIES.map(category => category.id) as [
    DelegationToolCategory,
    ...DelegationToolCategory[],
];
/** What a role may not use: whole categories, and single tools besides. Empty or absent leaves every Clowdy tool available. */
/**
 * Claude Code's own tools a delegated role can be denied, by group. Only Claude Code: its adapter hands `disallowedTools` to the Agent SDK, which
 * removes the named tools from the session (`AgentSpec.denyNativeTools`); no other agent has a channel Clowdy can check, so their tools stay as they
 * are. The names are those of the SDK pinned with the adapter (`sdk-tools.d.ts`), with `PowerShell` and `MultiEdit` from the Claude Code program it
 * bundles; a name a version does not have denies nothing. Denying a tool takes nothing else away: the shell, if left, can still edit files and reach
 * the network, so this is no sandbox. Denying the shell also takes away the `clowdy` command, which is how Claude Code reaches tasks and threads.
 */
export const CLAUDE_NATIVE_TOOL_CATEGORIES = [
    { id: 'shell', label: 'Shell', tools: ['Bash', 'PowerShell', 'Monitor'] },
    { id: 'edits', label: 'File edits', tools: ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'] },
    { id: 'web', label: 'Web fetch and search', tools: ['WebFetch', 'WebSearch'] },
    { id: 'subagents', label: 'Sub-agents', tools: ['Agent', 'Task', 'ListAgents'] },
] as const;
export type ClaudeNativeToolCategory = (typeof CLAUDE_NATIVE_TOOL_CATEGORIES)[number]['id'];
const claudeCategoryIds = CLAUDE_NATIVE_TOOL_CATEGORIES.map(category => category.id) as [
    ClaudeNativeToolCategory,
    ...ClaudeNativeToolCategory[],
];
export const delegationToolDenySchema = z
    .object({
        categories: z.array(z.enum(categoryIds)).max(categoryIds.length).optional(),
        tools: z
            .array(z.enum(DELEGATION_TOOLS as [DelegationTool, ...DelegationTool[]]))
            .max(DELEGATION_TOOLS.length)
            .optional(),
        /** Claude Code's own tool groups (`CLAUDE_NATIVE_TOOL_CATEGORIES`), denied only when the chat runs on Claude Code. */
        claude: z.array(z.enum(claudeCategoryIds)).max(claudeCategoryIds.length).optional(),
    })
    .strict();
export type DelegationToolDeny = z.infer<typeof delegationToolDenySchema>;
/** A name an agent's MCP server can have in a selection: the characters Codex accepts in a `mcp_servers.<name>` key, so a name is never a path. */
/**
 * Legacy: what one agent loaded into a delegated chat's session, as roles saved it per agent before `contextPolicy`. Still read and applied, so a
 * restriction saved that way stays until the person changes that part in the role; new choices go into `contextPolicy`. A part the agent cannot apply
 * refuses the turn. `skillCatalog: false` leaves the list of the agent's skills out. `mcpServers` names the person's own MCP servers that stay on; the
 * rest of them are off. Clowdy's own server is not among them and always stays.
 */
export const delegationAgentContextSchema = z
    .object({
        skillCatalog: z.literal(false).optional(),
        mcpServers: z.array(z.string().regex(MCP_SERVER_NAME)).max(100).optional(),
    })
    .strict();
/** Legacy context choices by agent id (`claude`, `codex`); an agent not named keeps its own configuration. */
export const delegationContextSchema = z
    .record(z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/), delegationAgentContextSchema)
    .refine(context => Object.keys(context).length <= 64, 'Too many agents');
export type DelegationContext = z.infer<typeof delegationContextSchema>;
/**
 * What a role leaves out of its sessions, whichever agent runs them: `skillCatalog: false` leaves out the agent's list of its own skills,
 * `mcpServers: false` the optional MCP servers the agent would load. Clowdy's own server always stays. Each part applies on every agent that declares
 * it (`AgentInfo.roleContext`) and is skipped on the others, which keep their usual context; an absent part keeps it too.
 */
export const delegationContextPolicySchema = z
    .object({
        skillCatalog: z.literal(false).optional(),
        mcpServers: z.literal(false).optional(),
    })
    .strict();
export type DelegationContextPolicy = z.infer<typeof delegationContextPolicySchema>;
export const delegationRoleProfileSchema = z
    .object({
        id: delegationRoleIdSchema,
        label: z.string().trim().min(1).max(100),
        description: z.string().max(2000),
        instructions: z.string().max(20000).optional(),
        models: delegationPoolSchema.optional(),
        deny: delegationToolDenySchema.optional(),
        context: delegationContextSchema.optional(),
        contextPolicy: delegationContextPolicySchema.optional(),
        /** The role can be put on tasks. Only in the list of an Organization, and never for Default. */
        assignable: z.boolean().optional(),
    })
    .strict();
export type DelegationRoleProfile = z.infer<typeof delegationRoleProfileSchema>;
export const BUILTIN_DELEGATION_ROLES = [
    {
        id: 'default',
        label: 'Default',
        labelMessage: { key: 'daemon_21b111cbfe6e' },
        description: 'Handle general tasks or work that does not fit a specialized role',
        descriptionMessage: { key: 'daemon_1410b5a74736' },
    },
    {
        id: 'research',
        label: 'Research',
        labelMessage: { key: 'daemon_979d6300fd98' },
        description: 'Investigate questions, explore code, and gather evidence to guide decisions',
        descriptionMessage: { key: 'daemon_dc3be9ed79d0' },
    },
    {
        id: 'code',
        label: 'Code',
        labelMessage: { key: 'daemon_340f463033e0' },
        description: 'Implement features, fix bugs, and update tests',
        descriptionMessage: { key: 'daemon_e580d6f6d726' },
    },
    {
        id: 'review',
        label: 'Review',
        labelMessage: { key: 'daemon_aff0766a5290' },
        description: 'Independently review changes, identify defects, and verify results',
        descriptionMessage: { key: 'daemon_9b183fb7bce0' },
    },
    {
        id: 'advisor',
        label: 'Advisor',
        labelMessage: { key: 'daemon_28da8c1f9ede' },
        description: 'Evaluate options, trade-offs, and risks to recommend a decision',
        descriptionMessage: { key: 'daemon_adf779108959' },
    },
    {
        id: 'qa',
        label: 'QA',
        labelMessage: { key: 'daemon_48947c06d09a' },
        description: 'Test product behavior, user flows, and edge cases',
        descriptionMessage: { key: 'daemon_398e15bb3e2b' },
    },
    {
        id: 'design',
        label: 'Design',
        labelMessage: { key: 'daemon_0072e6b93494' },
        description: 'Design interfaces, user experiences, and visual solutions',
        descriptionMessage: { key: 'daemon_3cc8dd7a27e5' },
    },
] as const;
/** Old built-in copy may have been saved when another field of the role was edited. */
const LEGACY_ROLE_DESCRIPTIONS = {
    default: 'Threads without a role and roles that inherit Default',
    research: 'Investigate questions, explore code and gather information',
    code: 'Implement changes and fix issues',
    review: 'Review changes and check results',
} as const;

export function isLegacyDelegationRole(id: string): id is keyof typeof LEGACY_ROLE_DESCRIPTIONS {
    return Object.hasOwn(LEGACY_ROLE_DESCRIPTIONS, id);
}

const removableBuiltinRoleSchema = z.enum(['research', 'code', 'review', 'advisor', 'qa', 'design']);

export const delegationSettingsSchema = z
    .object({
        clowdyWorkflows: z.boolean().optional(),
        default: delegationPoolSchema.optional(),
        research: delegationPoolSchema.optional(),
        code: delegationPoolSchema.optional(),
        review: delegationPoolSchema.optional(),
        removedBuiltinRoles: z.array(removableBuiltinRoleSchema).max(6).optional(),
        profiles: z
            .array(delegationRoleProfileSchema)
            .max(100)
            .refine(
                profiles => new Set(profiles.map(profile => profile.id)).size === profiles.length,
                'Role IDs must be unique'
            )
            .optional(),
        preferParentProvider: z.boolean().optional(),
        reduceUsageAt: z.number().int().min(0).max(100).optional(),
        stopUsageAt: z.number().int().min(0).max(100).optional(),
    })
    .strict()
    .refine(settings => (settings.reduceUsageAt ?? 80) < (settings.stopUsageAt ?? 100), {
        message: 'Reduce usage must be below stop usage',
    });
export type DelegationSettings = z.infer<typeof delegationSettingsSchema>;

/** User-edited roles keep their copy and the saved settings stay compatible with older daemons. */
export function delegationRoleMessages(role: Pick<DelegationRoleProfile, 'id' | 'label' | 'description'>): {
    labelMessage?: MessageDescriptor;
    descriptionMessage?: MessageDescriptor;
} {
    const builtin = BUILTIN_DELEGATION_ROLES.find(candidate => candidate.id === role.id);
    return {
        ...(builtin?.label === role.label && { labelMessage: builtin.labelMessage }),
        ...(builtin?.description === role.description && { descriptionMessage: builtin.descriptionMessage }),
    };
}

export function delegationProfiles(settings: DelegationSettings): DelegationRoleProfile[] {
    const profiles = settings.profiles ?? [];
    return [
        ...BUILTIN_DELEGATION_ROLES.filter(
            builtin => builtin.id === 'default' || !settings.removedBuiltinRoles?.includes(builtin.id)
        ).map(({ labelMessage: _labelMessage, descriptionMessage: _descriptionMessage, ...builtin }) => {
            const profile = profiles.find(profile => profile.id === builtin.id);
            const description =
                isLegacyDelegationRole(builtin.id) && profile?.description === LEGACY_ROLE_DESCRIPTIONS[builtin.id]
                    ? builtin.description
                    : (profile?.description ?? builtin.description);
            return {
                ...builtin,
                ...profile,
                description,
                models: (isLegacyDelegationRole(builtin.id) ? settings[builtin.id] : undefined) ?? profile?.models,
            };
        }),
        ...profiles.filter(profile => !BUILTIN_DELEGATION_ROLES.some(builtin => builtin.id === profile.id)),
    ];
}

/** Removing a built-in role keeps it out of the catalog until it is restored. */
export function removeDelegationRole(settings: DelegationSettings, id: string): DelegationSettings {
    if (id === 'default') return settings;
    const next = { ...settings, profiles: settings.profiles?.filter(profile => profile.id !== id) };
    if (isLegacyDelegationRole(id)) delete next[id];
    const builtin = removableBuiltinRoleSchema.safeParse(id);
    if (builtin.success)
        next.removedBuiltinRoles = [...new Set([...(settings.removedBuiltinRoles ?? []), builtin.data])];
    return next;
}

/** A denial as a delegated chat's snapshot keeps it: plain names, so a snapshot written by another version still reads. */
export type ToolDenyRecord = { categories?: string[]; tools?: string[]; claude?: string[] };

/**
 * Both denials at once, for a delegated chat below one that has its own: a role can only take tools away from what its parent may use. Unknown
 * entries (from a stored snapshot of another version) are kept, so a merge never drops a restriction. Absent when nothing is denied.
 */
export function mergeToolDeny(...denials: (ToolDenyRecord | undefined)[]): ToolDenyRecord | undefined {
    const union = (key: keyof ToolDenyRecord) => [...new Set(denials.flatMap(deny => deny?.[key] ?? []))].sort();
    const categories = union('categories');
    const tools = union('tools');
    const claude = union('claude');
    if (!categories.length && !tools.length && !claude.length) return undefined;
    return {
        ...(categories.length && { categories }),
        ...(tools.length && { tools }),
        ...(claude.length && { claude }),
    };
}

/** Context choices as a delegated chat's snapshot keeps them: plain values, so a snapshot written by another version still reads. */
export type AgentContextRecord = { skillCatalog?: boolean; mcpServers?: string[] };
export type ContextRecord = Record<string, AgentContextRecord>;

/**
 * The choices of a delegated chat below one that has its own, by agent: a role only narrows what the chat above it loads. A skill catalog left out by
 * either stays out; the MCP servers that stay on are those every selection keeps (a selection that is absent keeps all). Absent when nothing is chosen.
 */
export function mergeContext(...contexts: (ContextRecord | undefined)[]): ContextRecord | undefined {
    const agents = [...new Set(contexts.flatMap(context => Object.keys(context ?? {})))].sort();
    const merged: ContextRecord = {};
    for (const agent of agents) {
        const choices = contexts.flatMap(context => (context && Object.hasOwn(context, agent) ? [context[agent]] : []));
        const lists = choices.flatMap(choice => (Array.isArray(choice?.mcpServers) ? [choice.mcpServers] : []));
        const mcpServers = lists.length
            ? [...new Set(lists[0])].filter(name => lists.every(list => list.includes(name))).sort()
            : undefined;
        const entry: AgentContextRecord = {
            ...(choices.some(choice => choice?.skillCatalog === false) && { skillCatalog: false }),
            ...(mcpServers && { mcpServers }),
        };
        if (Object.keys(entry).length) merged[agent] = entry;
    }
    return Object.keys(merged).length ? merged : undefined;
}

/** A role's context policy as a delegated chat's snapshot keeps it: plain values, so a snapshot written by another version still reads. */
export type ContextPolicyRecord = { skillCatalog?: boolean; mcpServers?: boolean };

/** The policy of a delegated chat below one that has its own: a part any of them leaves out stays out. Absent when nothing is left out. */
export function mergeContextPolicy(
    ...policies: (ContextPolicyRecord | undefined)[]
): DelegationContextPolicy | undefined {
    const merged: DelegationContextPolicy = {
        ...(policies.some(policy => policy?.skillCatalog === false) && { skillCatalog: false }),
        ...(policies.some(policy => policy?.mcpServers === false) && { mcpServers: false }),
    };
    return Object.keys(merged).length ? merged : undefined;
}

/**
 * The Claude Code tool names a denial removes, sorted: every tool of each denied group. An unknown group (from a snapshot of a newer version) cannot
 * be told apart from a typo, so it fails the run instead of denying nothing.
 */
export function deniedClaudeTools(deny: ToolDenyRecord | undefined): string[] {
    const names = new Set<string>();
    for (const id of deny?.claude ?? []) {
        const category = CLAUDE_NATIVE_TOOL_CATEGORIES.find(item => item.id === id);
        if (!category) throw new Error(`Unknown Claude Code tool group "${id}" in the role's restrictions`);
        for (const tool of category.tools) names.add(tool);
    }
    return [...names].sort();
}

/**
 * The delegation settings of the person's account as a device takes them. What a role is denied on the device stays denied there: a choice made elsewhere can add
 * a restriction and never lifts one.
 */
export function takeDelegation(own: DelegationSettings, shared: DelegationSettings): DelegationSettings {
    const profiles = [...(shared.profiles ?? [])];
    for (const { id, deny } of own.profiles ?? []) {
        if (!deny) continue;
        const index = profiles.findIndex(profile => profile.id === id);
        const builtin = BUILTIN_DELEGATION_ROLES.find(role => role.id === id);
        // A role of the person's own that the account does not have is gone, and its restriction with it.
        const profile = profiles[index] ?? (builtin && { id, label: builtin.label, description: builtin.description });
        if (!profile) continue;
        const taken = { ...profile, deny: mergeToolDeny(deny, profile.deny) as DelegationToolDeny };
        if (index >= 0) profiles[index] = taken;
        else profiles.push(taken);
    }
    return { ...shared, ...(profiles.length > 0 && { profiles }) };
}

/** The Autopilot profiles of the person's account as a device takes them: what an agent may do without asking is the device's own, whatever comes with them. */
export function takeAutopilotProfiles(
    own: Partial<AutopilotLevelProfiles>,
    shared: Partial<AutopilotLevelProfiles>
): Partial<AutopilotLevelProfiles> {
    const taken = { ...own };
    for (const level of Object.keys(shared) as (keyof AutopilotLevelProfiles)[]) {
        const { permissions: _, ...rest } = shared[level]!;
        const permissions = own[level]?.permissions;
        taken[level] = { ...rest, ...(permissions !== undefined && { permissions }) };
    }
    return taken;
}

/** The tool names a denial removes: every tool of each denied category, and each denied tool. */
export function deniedToolNames(deny: ToolDenyRecord | undefined) {
    const names = new Set<string>(deny?.tools ?? []);
    for (const category of DELEGATION_TOOL_CATEGORIES) {
        if (deny?.categories?.includes(category.id)) for (const tool of category.tools) names.add(tool);
    }
    return names;
}

const actor = z.object({ kind: z.literal('user') });
const queuedMode = z.enum(['steer', 'queue']);
const replyReference = z.object({
    chatId: z.string().min(1).max(200),
    itemId: z.string().min(1).max(200),
    role: z.enum(['user', 'assistant']),
    text: z.string(),
});
const editorContext = z
    .object({
        path: z.string().min(1).max(8192),
        lines: z
            .object({
                kind: z.enum(['cursor', 'selection']),
                from: z.number().int().positive(),
                to: z.number().int().positive(),
            })
            .optional(),
        dirty: z.boolean(),
    })
    .strict();

/** The page the Browser tab shows beside the composer when the message is sent: its address and title, for the model to know what the person is looking at. */
const browserContext = z
    .object({
        url: z.string().min(1).max(8192),
        title: z.string().max(512),
    })
    .strict();

const mcpKeyValueRecord = z
    .record(z.string().trim().min(1).max(200), z.string().max(16000))
    .refine(record => Object.keys(record).length <= 100, 'Too many entries');

export const mcpServerInputSchema = z
    .object({
        id: z.string().min(1).max(120).optional(),
        name: z
            .string()
            .trim()
            .regex(MCP_SERVER_NAME, 'Server name may only use letters, digits, _ and -')
            .refine(
                name => name.toLowerCase() !== RESERVED_MCP_SERVER_NAME,
                `The name "${RESERVED_MCP_SERVER_NAME}" is reserved`
            ),
        transport: z.enum(MCP_TRANSPORTS),
        enabled: z.boolean().optional(),
        command: z.string().trim().max(2000).optional(),
        args: z.array(z.string().max(4000)).max(200).optional(),
        env: mcpKeyValueRecord.optional(),
        url: z.string().trim().max(4000).optional(),
        headers: mcpKeyValueRecord.optional(),
    })
    .strict()
    .superRefine((server, context) => {
        if (server.transport === 'stdio') {
            if (!server.command) {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['command'],
                    message: 'Command is required for stdio servers',
                });
            }
            return;
        }
        if (!server.url) {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['url'],
                message: 'URL is required for HTTP servers',
            });
            return;
        }
        try {
            const parsed = new URL(server.url);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
                context.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ['url'],
                    message: 'URL must use http or https',
                });
            }
        } catch {
            context.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['url'],
                message: 'Enter a valid URL',
            });
        }
    });

const expectedProjectFolders = z
    .array(z.object({ id: z.string().min(1), path: z.string().min(1) }))
    .max(MAX_PROJECT_FOLDERS)
    .optional();

/** What goes with the worktree of a chat that is deleted or archived with `removeWorkspace`. */
export const chatWorkspaceRemovalOptionsSchema = z
    .object({
        /** Throw away what is not committed in the worktree, and submodules that are checked out. */
        discard: z.boolean().optional(),
        /** Delete the local branch too, merged or not. A base branch is refused. */
        deleteBranch: z.boolean().optional(),
        /** Delete the branch on `origin` as well. Counts only together with `deleteBranch`, and a failure of it is a `warning`. */
        deleteOrigin: z.boolean().optional(),
        /** Optional confirmation pinned to the inspected branch and commit tip, refusing stale branch deletion if new commits landed. */
        expectedBranch: z
            .object({
                name: z.string().min(1).max(250),
                commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
            })
            .strict()
            .optional(),
    })
    .strict();
export type ChatWorkspaceRemovalOptions = z.infer<typeof chatWorkspaceRemovalOptionsSchema>;

export const commandSchema = z.discriminatedUnion('type', [
    /* Projects */
    /**
     * Adds a project of `folders`: absolute paths of existing folders, repositories or not, the first being the main one. Without folders a new
     * folder `<projectsDir>/<kebab-name>` is made with `git init`, and `name` is required; with them `name` defaults to the main folder's name.
     * The same set of folders as a project already has, in any order, answers that project with `existing: true` and adds nothing.
     * A folder cannot be listed twice or inside another listed folder. Answers `{ project, existing? }`.
     */
    z.object({
        ...base,
        type: z.literal('project.add'),
        backend: z
            .object({ backendId: z.string().min(1).max(200), spaceId: z.string().min(1).max(200) })
            .strict()
            .optional(),
        name: z.string().min(1).optional(),
        folders: z.array(z.string().min(1)).max(MAX_PROJECT_FOLDERS).optional(),
    }),
    /**
     * `folders` is the project's whole new list, in order: `{ id }` keeps a folder it has, `{ path }` adds one (the checks of `project.add`), and
     * `{ id, path }` moves a folder it has to another place on the disk (the same checks), for a folder that was moved or renamed outside
     * Clowdy: the folder keeps its id, so its chats stay with it, and a session that cannot be resumed from the new place starts again from
     * the record of the conversation. A new main folder, and a move of the main folder, wait until no run of the project is unfinished. `name`,
     * `folders` and an icon are refused for the personal space. A settings field set to `null` is cleared
     * (`icon: null` shows the found icon or the folder icon again; `NO_PROJECT_ICON` shows the folder icon). Legacy space-specific agent, mode, model and
     * reasoning fields are accepted for compatibility, but ignored for new chats. The stored legacy model and reasoning level are still cleared when their
     * respective agent or model changes, unless the same update explicitly names the dependent value.
     */
    z.object({
        ...base,
        type: z.literal('project.update'),
        projectId: z.string(),
        name: z.string().min(1).optional(),
        /** The ordered folders the editor started from. Refuse a replacement if another edit changed them. */
        expectedFolders: expectedProjectFolders,
        /** Identifies the folder and affected chats shown in the folder removal confirmation. */
        folderArchiveToken: z.string().min(1).max(256).optional(),
        folders: z
            .array(
                z.union([
                    z.object({ id: z.string().min(1) }).strict(),
                    z.object({ path: z.string().min(1) }).strict(),
                    z.object({ id: z.string().min(1), path: z.string().min(1) }).strict(),
                ])
            )
            .min(1)
            .max(MAX_PROJECT_FOLDERS)
            .optional(),
        settings: z
            .object({
                maxParallelRuns: z.number().int().min(1).max(1000).nullable().optional(),
                engine: engine.nullable().optional(),
                model: model.nullable().optional(),
                effort: effort.nullable().optional(),
                chatMode: z
                    .union([chatMode, z.literal(LAST_USED)])
                    .nullable()
                    .optional(),
                targetBranch: z.string().nullable().optional(),
                autopilotProfiles: autopilotLevelProfilesSchema.nullable().optional(),
                icon: z
                    .union([
                        z.literal(NO_PROJECT_ICON),
                        z
                            .string()
                            .max(MAX_PROJECT_ICON_LENGTH)
                            .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/, 'The icon must be a PNG data URL'),
                    ])
                    .nullable()
                    .optional(),
            })
            .optional(),
    }),
    /**
     * Sets what the worktrees made from one folder of the project need (`FolderSettings`): the branch they start from and a setup. The settings belong to this folder of this
     * project, so the same path in another project has its own. A field that is left out stays, one set to `null` is cleared (the folder's default branch and no setup again);
     * `setup` is replaced whole. `setup.files` are paths below the folder written with `/`, or with a `*` in the last segment (`.env*`): none absolute, with a drive, a `\`,
     * a `.` or `..` or `.git` segment or an empty one, at most `MAX_SETUP_FILES` of at most 500 characters; a setup with no files and no command is no setup. `command` is at
     * most `MAX_SETUP_COMMAND_LENGTH` characters, `baseBranch` a name of at most `MAX_BASE_BRANCH_LENGTH` that does not start with `-`. The daemon trims the text and then checks
     * these limits, so the schema holds the shapes only and the refusal (`invalid`) says which limit it is; `not_found` for a folder the project does not have and `conflict` for
     * the personal space. Answers `{ project }`.
     */
    z.object({
        ...base,
        type: z.literal('project.updateFolder'),
        projectId: z.string().max(200),
        folderId: z.string().min(1).max(200),
        settings: z.object({
            name: z.string().max(1024).nullable().optional(),
            baseBranch: z.string().max(1024).nullable().optional(),
            setup: z
                .object({
                    files: z.array(z.string().max(2048)).max(256),
                    command: z.string().max(64_000).optional(),
                })
                .nullable()
                .optional(),
        }),
    }),
    /** Removes the project with its chats, tasks, runs, streams and attachments; its folder and the files in it stay. Refused for the personal space and while any run of the project is unfinished. */
    z.object({
        ...base,
        type: z.literal('project.delete'),
        projectId: z.string(),
        expectedFolders: expectedProjectFolders,
    }),
    /** Puts the projects in this order, after the personal space. A project that is not listed keeps its place below the listed ones; an unknown id is refused. */
    z.object({ ...base, type: z.literal('project.reorder'), projectIds: z.array(z.string()).max(1000) }),

    /* Workspaces */
    /** Select the comparison branch for a worktree. */
    z.object({
        ...base,
        type: z.literal('workspace.setComparisonBase'),
        projectId: z.string(),
        workspaceId: z.string(),
        baseBranch: z.string(),
    }),
    /**
     * Answers `{ workspace }`, the row of a worktree that exists already, so a page can show its files and shells before the chat that works there is made: the one every
     * chat of that worktree shares (made if there is none; one that no chat points at is dropped after a day), so `chat.create` with the same `{ mode: 'existing', path }`
     * gets the same `workspace.id`. `folderId` is the folder of the project the worktree belongs to (the main folder when left out). The same refusals as `chat.create`
     * with that choice: a folder that is not the root of a repository, a path that is not absolute, not a worktree of the folder or the folder itself.
     */
    z.object({
        ...base,
        type: z.literal('workspace.open'),
        projectId: z.string(),
        folderId: z.string().min(1).optional(),
        path: z.string().min(1),
    }),
    /** Creates a checkout on a new, prefixed branch and applies the folder setup before answering `CreatedWorktree`. */
    z.object({
        ...base,
        type: z.literal('workspace.create'),
        projectId: z.string(),
        folderId: z.string().min(1),
        branchName: z.string(),
        branchPrefix: z.string().optional(),
    }),
    /**
     * Removes a worktree `git worktree list` names for a folder of the project, whoever made it, and answers `{ path, branchDeleted }`. Refused (`conflict`, nothing removed) for the
     * folder's own checkout, another folder of the project and the repository's primary working tree; a locked worktree; one that an unarchived chat works in (unless chatDisposition is specified); a path
     * git does not list for the folder; a tree with anything uncommitted, a new file or an initialised submodule included, unless `discard` is true, which removes it with
     * `git worktree remove --force`; and, with `deleteBranch`, a branch that is checked out in another worktree. `invalid` for a path that is not absolute and a folder the project
     * does not have, that is gone from the disk or that is not the root of a repository. The branch the worktree has checked out is deleted (`git branch -D`, merged or not) only
     * with `deleteBranch`: without it the branch stays and no commit is lost. A worktree whose folder is gone has its record removed alone, and no other stale record of the
     * repository. With `chatDisposition` all linked chats and their descendants must be stopped; they are archived or permanently deleted only after the tree goes. `expectedChatIds` optionally pins the disposition to the exact set confirmed by the person.
     * `forgetMissing` permits a confirmed chat disposition when Git no longer lists the worktree; it leaves any files and the branch untouched and requires `expectedChatIds`.
     * `expectedBranch` pins a branch deletion to the confirmed checkout and full commit; a changed checkout or tip is refused. If the branch changes after removing the tree,
     * the branch is kept and the partial result is reported. External Git processes can race the final checks. `tidy: true` requires a present, clean, merged worktree and protects the base branch. It refuses discard and chat deletion; optional chat archiving requires the exact confirmed chat IDs. The command waits for git.
     */
    z.object({
        ...base,
        type: z.literal('workspace.remove'),
        projectId: z.string(),
        folderId: z.string().min(1),
        path: z.string().min(1),
        discard: z.boolean().optional(),
        deleteBranch: z.boolean().optional(),
        expectedBranch: z
            .object({ name: z.string().min(1), commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/) })
            .optional(),
        chatDisposition: z.enum(['archive', 'delete']).optional(),
        expectedChatIds: z.array(z.string().min(1)).optional(),
        expectedContentPin: z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .optional(),
        expectedOrigin: z
            .strictObject({
                branch: z.string().min(1).max(200),
                commit: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
                url: z
                    .string()
                    .min(1)
                    .max(2048)
                    .refine(value => !/[\r\n\0]/.test(value)),
            })
            .optional(),
        tidy: z.boolean().optional(),
        /** Finish the confirmed chat disposition when Git no longer lists the worktree; leaves files and branch untouched. */
        forgetMissing: z.boolean().optional(),
    }),

    /* Chats */
    /**
     * `engine`, `model` and `effort` bind the chat to an agent, a model and a reasoning level (see `Chat`); left out, the first message takes the project's or the daemon's.
     * `folderId` is a folder of the project the chat works in; left out, the chat works in the main folder. A folder the project does not have is refused.
     * `workspace` has the chat work in a worktree of that folder (`ChatWorkspaceChoice`): a new one, which the chat's first turn makes, or one `git worktree list` names for
     * the folder; left out, in the folder itself. Refused for a folder that is not the root of a repository, a base that is not a ref of it, or a path that is not one of its worktrees.
     * A new worktree is on the branch `<branchPrefix>/<branchName>` (`branchName` is the chat's id8 when left out, and is refused when it is not a name `branchNameProblem` accepts or the repository has the branch); the prefix is the app's setting and the client sends it (`clowdy` when left out or empty), and it is refused when
     * git would not take it as the start of a branch name (`branchPrefixProblem`) or the repository has a branch of that name (a branch `max` and a branch `max/x` cannot both be).
     * `{ mode: 'main', branch }` has the chat work in the folder's own checkout on that branch: **the command waits for git**, which switches the checkout first (`GitSwitch`, the Changes sidebar's
     * switch, refused for a tree with any change, a merge or rebase under way, a chat working in the folder and a branch another worktree has: `conflict` with its short reason and `details.hint`; a
     * branch that does not exist or a name that is none is `invalid`), and the chat is made only when that is done: a refusal makes no chat and leaves the repository as it was. A branch the checkout
     * is on changes nothing. The answer is `{ chat }`, and `{ chat, warning }` when the switch was made and the person's `post-checkout` hook failed after it or a detached HEAD's commits are on no branch now.
     * For a new worktree the answer also has `workspaceOrderPath`, its canonical path even before it exists, for retaining the list position if its workspace record is later removed.
     * `taskId` makes the chat the one for that task of the project, as `task.start` does but without running anything yet: the chat is linked to the task and titled after it when `title` is left out,
     * and its first message assigns the orchestrator to the task (it waits while the task's dependencies are open, and the agent is told the chat is bound to it). Refused (`invalid`) for an
     * archived task or one of another project, `already_running` while an agent works on the task. The first `chat.send` to the chat judges the task again, since time passed: it is refused
     * the same way when an agent took the task or it was archived meanwhile, and a task that was deleted meanwhile leaves an ordinary chat.
     */
    z.object({
        ...base,
        type: z.literal('chat.create'),
        projectId: z.string(),
        sideChat: z.boolean().optional(),
        annotationDraft: z
            .object({
                draftId: z.string().min(1).max(200),
                screenshotIds: z.array(z.string().min(1).max(200)).max(MAX_BROWSER_COMMENTS),
            })
            .strict()
            .optional(),
        taskId: z.string().min(1).optional(),
        title: z.string().optional(),
        mode: chatMode.optional(),
        autopilotPolicy: autopilotPolicySchema.optional(),
        engine: engine.optional(),
        model: model.optional(),
        effort: effort.optional(),
        fast: z.boolean().optional(),
        folderId: z.string().min(1).optional(),
        workspace: chatWorkspaceChoice.optional(),
    }),
    /** Move a stopped thread and its descendants to the root list, or move a side chat into the main list. Repeating the command changes nothing. */
    z.object({ ...base, type: z.literal('chat.promote'), chatId: z.string() }),
    /** Change where the next turn of a stopped root chat works. The source binding pins the drag to the chat the person saw. */
    z.object({
        ...base,
        type: z.literal('chat.move'),
        chatId: z.string().min(1),
        folderId: z.string().min(1),
        worktreePath: z.string().min(1).optional(),
        expected: z.object({ folderId: z.string().optional(), workspaceId: z.string().optional() }).strict(),
    }),
    /** Create a worktree from the chat's current checkout, then move the stopped chat there. */
    z.object({
        ...base,
        type: z.literal('chat.moveToNewWorktree'),
        chatId: z.string().min(1),
        branchName: z.string(),
        branchPrefix: z.string().optional(),
        expected: z.object({ folderId: z.string().optional(), workspaceId: z.string().optional() }).strict(),
    }),
    z.object({ ...base, type: z.literal('chat.rename'), chatId: z.string(), title: z.string().min(1) }),
    z.object({ ...base, type: z.literal('chat.setMode'), chatId: z.string(), mode: chatMode }),
    z.object({ ...base, type: z.literal('chat.setAutopilot'), chatId: z.string(), policy: autopilotPolicySchema }),
    /**
     * Changes what a chat runs on, from its next turn. `model` and `effort` change at any time (`null` clears one, leaving the agent's own
     * choice); `engine` only while the chat has no orchestrator yet, and a new `engine` without a `model` clears both.
     */
    z.object({
        ...base,
        type: z.literal('chat.setModel'),
        chatId: z.string(),
        engine: engine.optional(),
        model: model.nullable().optional(),
        effort: effort.nullable().optional(),
        fast: z.boolean().optional(),
    }),
    /**
     * Asks the chat's agent to compact its context (its own `/compact`) as a turn of the orchestrator, which the stream shows. An orchestrator that works
     * gets it later: it joins the chat's queue as a compact item (`QueuedMessage.command`), which runs once the orchestrator has finished, and
     * asking again while one waits or runs does nothing more. Refused (`invalid`) for a chat that has not started or whose agent has no such command.
     * It is not activity: the chat keeps its place in the order.
     */
    z.object({ ...base, type: z.literal('chat.compact'), chatId: z.string() }),
    z.object({
        ...base,
        type: z.literal('chat.dismissCi'),
        chatId: z.string(),
        ciRunId: z.string().min(1).max(200),
        token: z.string().regex(/^[0-9a-f]{64}$/),
    }),
    /**
     * Hides the chat from the lists without deleting anything (refused while any of its runs is active), or brings it back. `removeWorkspace` also removes the chat's worktree,
     * as `chat.delete` does, and is `invalid` when the chat is brought back. Answers `{ chat, warning? }`.
     */
    z.object({
        ...base,
        type: z.literal('chat.setArchived'),
        chatId: z.string(),
        archived: z.boolean(),
        removeWorkspace: z.boolean().optional(),
        workspaceRemoval: chatWorkspaceRemovalOptionsSchema.optional(),
    }),
    /**
     * Removes the chat with its orchestrator's conversation and every run below it; the tasks stay. Refused while any of its runs is active. `removeWorkspace` also removes
     * the chat's worktree and its branch, which only a worktree that `GET /v1/chats/:id/workspace` calls `removable` allows (`conflict` otherwise, and nothing is deleted).
     * With `workspaceRemoval` the caller chooses what goes instead, and only a `blockedReason`, changes without `discard` and a base branch refuse it. `workspaceRemoval`
     * without `removeWorkspace` is `invalid`. Answers `{ chatId, warning? }`: the `warning` says that the branch on `origin` stayed.
     */
    z.object({
        ...base,
        type: z.literal('chat.delete'),
        chatId: z.string(),
        removeWorkspace: z.boolean().optional(),
        workspaceRemoval: chatWorkspaceRemovalOptionsSchema.optional(),
    }),
    /**
     * `text` may be empty when `attachmentIds` (files uploaded to the chat's project, not sent yet) name at least one file. A chat at rest (no orchestrator yet,
     * a finished one, or one waiting for background work) gets the message at once, whatever `mode` says. A busy orchestrator gets it later: `mode` puts it in the
     * chat's queue as a steer of the running turn or as a next turn (`queue` when left out), and it shows in the stream once the agent has it.
     * `idle` refuses a chat with an active run or a queue and returns the event cursor before the new turn starts.
     * `queueAfter` gives a queued message the person took out to edit its place back: the ids of the messages that stood before it. It goes right after the
     * last of them that waits among its own kind, or first there when none does; without it the message goes to the end.
     * `handoff` starts a fresh provider session in a finished chat and requires a destination.
     */
    z
        .object({
            ...base,
            type: z.literal('chat.send'),
            chatId: z.string(),
            text: z.string(),
            attachmentIds: z.array(z.string()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
            annotations: z.array(browserAnnotationSchema).max(MAX_BROWSER_COMMENTS).optional(),
            annotationRevision: z.number().int().nonnegative().optional(),
            quotes: quoteReferencesSchema.optional(),
            mode: queuedMode.or(z.enum(['handoff', 'idle'])).optional(),
            queueAfter: z.array(z.string()).max(1000).optional(),
            sessionHandoff: z
                .object({
                    engine,
                    model: model.optional(),
                    effort: effort.optional(),
                    fast: z.boolean().optional(),
                })
                .optional(),
            idleContextThreshold: z.number().int().positive().optional(),
            editorContext: editorContext.optional(),
            browserContext: browserContext.optional(),
            reply: replyReference.optional(),
            handoffs: z
                .array(z.object({ chatId: z.string(), through: z.string(), checkpoint: z.string() }))
                .max(20)
                .optional(),
            handoffDoc: z.unknown().optional(),
        })
        .refine(command => (command.mode === 'handoff') === (command.sessionHandoff !== undefined), {
            message: 'Provider handoff requires a handoff send mode and a destination',
            path: ['sessionHandoff'],
        }),
    /**
     * Takes a message out of the chat's queue. Its files are deleted with it, or, with `keepFiles`, go back to being uploaded and not sent, so a message box
     * can take them again (the person edits the message).
     */
    z.object({
        ...base,
        type: z.literal('chat.removeQueued'),
        chatId: z.string(),
        itemId: z.string(),
        keepFiles: z.boolean().optional(),
    }),
    /** Moves a queued message to `index` among the messages of its own kind (the steers, or the next turns); a larger index puts it last. */
    z.object({
        ...base,
        type: z.literal('chat.moveQueued'),
        chatId: z.string(),
        itemId: z.string(),
        index: z.number().int().min(0),
    }),
    /**
     * Sends a queued message now. While the orchestrator works it becomes a steer of the running turn (it stays a steer when the agent cannot take it, and goes
     * first when the turn ends); at rest it goes out at once as the next turn and lets a paused queue flow again. A compact item cannot steer: while the
     * orchestrator works it stays where it is, and at rest it is refused like `chat.compact` until the orchestrator can compact.
     */
    z.object({ ...base, type: z.literal('chat.sendQueued'), chatId: z.string(), itemId: z.string() }),
    /**
     * Forks a chat at a final answer: a new chat of the same project, agent, model, level and mode that holds the conversation through that answer (`itemId`, a
     * stream item with `canFork` in the chat's own stream) and goes on from there on its own, with the answer's session copied by the agent. The new chat is
     * titled `(n) <title>`, is no thread, has no queue and no usage, and says where it came from in `Chat.forkedFrom`. The source need not be at rest: only the
     * turn the answer ends has to be finished. The agent is asked first, and when it cannot fork nothing is created. Answers `{ chat }`. Refused (`invalid`) for
     * an item that cannot be forked or a chat that has no conversation yet, `unavailable` while the agent is switched off or when the agent's fork failed.
     */
    z.object({ ...base, type: z.literal('chat.fork'), chatId: z.string(), itemId: z.string() }),
    /**
     * Rewrites a chat from a message of the person's: the stream from `itemId` (a `user` item with `canEdit` in the chat's own stream) on is dropped, with the
     * sub-agent runs and the files under it, the agent's session goes back to the point before that message (a fresh session for the first message of the
     * chat), and `text` is sent as an ordinary new turn on it. `attachmentIds` are the files the new message carries: files uploaded to the chat's project and
     * not sent yet, and files of the messages being dropped, which survive when named here (the others go with their messages). `text` may be empty when files
     * are named. Only for a chat at rest: refused (`conflict`) while the orchestrator works, waits for the person or waits for background work, and when the chat
     * changed while the agent was asked (a message sent meanwhile, another edit). Refused (`invalid`) for an item that cannot be edited, a chat with no
     * conversation and an empty message, `unavailable` while the agent is switched off or when the agent's fork failed (nothing changes then). Queued messages,
     * threads, tasks, usage and the files the agent changed stay as they are. Answers `{ chatId, runId }` like `chat.send`.
     */
    z.object({
        ...base,
        type: z.literal('chat.edit'),
        chatId: z.string(),
        itemId: z.string(),
        text: z.string(),
        attachmentIds: z.array(z.string()).max(MAX_ATTACHMENTS_PER_MESSAGE).optional(),
        quotes: quoteReferencesSchema.optional(),
        reply: replyReference.optional(),
        handoffs: z
            .array(z.object({ chatId: z.string(), through: z.string(), checkpoint: z.string() }))
            .max(20)
            .optional(),
        handoffDoc: z.unknown().optional(),
    }),
    /**
     * Runs the turn again whose worktree could not be prepared (a `workspace` tool item that ended as an error), with the message it already has: nothing is
     * added to the stream for it, and the failed step and its error make way for the new attempt. `skipFailed` starts the agent in the worktree as it is
     * instead and tells it what did not run. Refused (`conflict`) while the orchestrator works, `invalid` when the chat's last turn did not fail in that
     * step, and for `skipFailed` without `WorkspaceSetupProgress.canContinue` or without the checkout. Answers `{ chatId, runId }` like `chat.send`.
     */
    z.object({
        ...base,
        type: z.literal('chat.retrySetup'),
        chatId: z.string(),
        skipFailed: z.literal(true).optional(),
    }),

    /* Tasks */
    z.object({
        ...base,
        type: z.literal('task.location.add'),
        taskId: z.string(),
        chatId: z.string(),
        path: z.string(),
        prUrl: z.string().optional(),
    }),
    z.object({
        ...base,
        type: z.literal('task.location.update'),
        taskId: z.string(),
        locationId: z.string(),
        chatId: z.string().optional(),
        path: z.string().optional(),
        prUrl: z.string().nullable().optional(),
    }),
    z.object({ ...base, type: z.literal('task.location.remove'), taskId: z.string(), locationId: z.string() }),
    z.object({
        ...base,
        type: z.literal('task.create'),
        priority: taskPriority.optional(),
        estimate: taskEstimate.optional(),
        projectId: z.string(),
        title: z.string().min(1),
        description: z.string().optional(),
        statusId: z.string().optional(),
        dependsOn: z.array(z.string()).optional(),
        /** The files and folders the new task points at (`TaskReference`). */
        references: taskReferences.optional(),
        /** The task the new one is part of (same project, at most `MAX_TASK_DEPTH` levels deep, not an archived task: restore it first). */
        parentId: z.string().optional(),
        /** The labels the new task carries, by id (`TaskLabel`); refused (`invalid`) for a label of another project. */
        labelIds: z.array(z.string()).optional(),
        /** The whole new list of people and AI roles: `[]` takes everybody off, absent leaves them. */
        assignees: z.array(taskAssignee).max(MAX_TASK_ASSIGNEES).optional(),
        /** Link the new task to this chat, as if the orchestrator had created it there. */
        chatId: z.string().optional(),
    }),
    z.object({
        ...base,
        type: z.literal('task.update'),
        priority: taskPriority.nullable().optional(),
        estimate: taskEstimate.nullable().optional(),
        taskId: z.string(),
        title: z.string().min(1).optional(),
        description: z.string().optional(),
        /** Refused (`invalid`) for an open status on an archived task, which stays closed until it is restored. */
        statusId: z.string().optional(),
        dependsOn: z.array(z.string()).optional(),
        /** The whole new list of the task's references (`TaskReference`), in order: `[]` takes them all off, absent leaves them. Refused (`invalid`) for a folder the space does not have and a path that climbs out of its folder. */
        references: taskReferences.optional(),
        /**
         * Moves the task, with everything inside it, under this task; `null` makes it a root. Refused (`invalid`) for a task of another project, the task
         * itself, one of its own descendants, a result deeper than `MAX_TASK_DEPTH` levels, counting the task's own subtree, and an archived parent for a task
         * that is not archived.
         */
        parentId: z.string().nullable().optional(),
        /** The whole new list of the task's labels, by id (`TaskLabel`), in order: `[]` takes them all off, absent leaves them. Refused (`invalid`) for a label of another project. */
        labelIds: z.array(z.string()).optional(),
        /** The whole new list of people and AI roles: `[]` takes everybody off, absent leaves them. */
        assignees: z.array(taskAssignee).max(MAX_TASK_ASSIGNEES).optional(),
    }),
    /** Deletes the task; the tasks inside it move up to its own parent (a root's become roots). */
    z.object({ ...base, type: z.literal('task.delete'), taskId: z.string() }),
    /**
     * Archives the task with everything inside it, all with one `archivedAt`; answers `{ task, archived, canceled }`: the task, the ids of the tasks that went
     * into the archive with this call (the task first, then those inside it; none for a task that was archived already, which changes nothing) and the
     * ids among them that `cancel` moved to Canceled. Only closed tasks (`done`, `canceled`) can be archived: a task with an open task inside it is refused
     * (`invalid`, the message names them) unless `cancel` is set, which moves the task and every open task inside it to the project's first Canceled status
     * and archives them together, one `task.upserted` each. A task with an active run, or with a task inside it that has one, is refused (`conflict`) whatever
     * `cancel` says: stop the run first. Dependencies are left as they are, and a task that waited for an archived one is already free, since a closed task
     * resolves its dependents.
     */
    z.object({ ...base, type: z.literal('task.archive'), taskId: z.string(), cancel: z.boolean().optional() }),
    /**
     * Brings an archived task back, with the tasks inside it that were archived with it (the ones with the same `archivedAt`; a task inside it that was
     * archived on its own earlier stays archived). Answers `{ task, restored }`: the task and the ids of every task that came back (none for a task that is
     * not archived, which changes nothing). Refused (`invalid`) while the task's own parent is archived: restore the parent first.
     */
    z.object({ ...base, type: z.literal('task.unarchive'), taskId: z.string() }),
    /** Opens a new chat bound to the task, with an orchestrator run that starts on it now; answers `{ runId, chatId }`. One active run per task unless `force`. Refused (`invalid`) for an archived task: restore it first. */
    z.object({
        ...base,
        type: z.literal('task.start'),
        taskId: z.string(),
        engine: engine.optional(),
        force: z.boolean().optional(),
    }),
    /** Adds a Markdown comment from the person to the task; answers `{ comment }`. Refused (`invalid`) for a body with nothing in it but whitespace. */
    z.object({ ...base, type: z.literal('task.comment.add'), taskId: z.string(), body: z.string() }),
    /**
     * Replaces the body of one of the task's comments and sets its `editedAt`; a body that is the same changes nothing. Answers `{ comment }`. Refused
     * (`invalid`) for a body with nothing in it, `not_found` for a comment the task does not have. Any comment may be edited, an agent's included.
     */
    z.object({
        ...base,
        type: z.literal('task.comment.edit'),
        taskId: z.string(),
        commentId: z.string(),
        body: z.string(),
    }),
    /** Deletes one of the task's comments (`not_found` when the task has no such one); answers `{ taskId, commentId }`. */
    z.object({ ...base, type: z.literal('task.comment.delete'), taskId: z.string(), commentId: z.string() }),
    /**
     * Puts a file on the task; answers `{ attachment }`. `attachmentId` is an unsent upload of the task's project or a file sent in one of its chats (the
     * chat keeps it too). A file the task holds already comes back unchanged; a file another task holds is copied. Refused: `not_found` for an unknown file,
     * another project's or one whose bytes are gone, `invalid` for a task that holds `MAX_TASK_ATTACHMENTS` already and for a task of a space linked to a
     * collaboration backend, `conflict` for a browser comment image. Undo of `task.attachment.remove` is this command with the same id.
     */
    z.object({ ...base, type: z.literal('task.attachment.add'), taskId: z.string(), attachmentId: z.string() }),
    /**
     * Takes a file off the task; answers `{ taskId, attachmentId }`. A file no chat holds stays a day as an unsent upload, so the command above can bring
     * it back; a chat's file stays with its chat. `not_found` when the task does not hold it.
     */
    z.object({ ...base, type: z.literal('task.attachment.remove'), taskId: z.string(), attachmentId: z.string() }),

    /**
     * Makes a label of the project; answers `{ label }`. The name is trimmed and may not be empty, longer than `MAX_TASK_LABEL_NAME` or the name of another label of the
     * project in any case (`invalid`, which names the label that has it). Without a color the label takes the next of `TASK_LABEL_COLORS`.
     */
    z.object({
        ...base,
        type: z.literal('task.label.create'),
        projectId: z.string(),
        name: labelName,
        color: labelColor.optional(),
    }),
    /**
     * Renames or recolors a label; answers `{ label }`. The rules of `task.label.create` hold for the name. `Blocked` (`BLOCKED_LABEL`) can be recolored and not renamed
     * (`invalid`): code finds it by its name. Setting what is set already changes nothing.
     */
    z.object({
        ...base,
        type: z.literal('task.label.update'),
        labelId: z.string(),
        name: labelName.optional(),
        color: labelColor.optional(),
    }),
    /**
     * Deletes a label (`not_found` for no such one); answers `{ labelId }`. Every task that carried it loses it, one `task.upserted` each. `Blocked` cannot be deleted
     * (`invalid`).
     */
    z.object({ ...base, type: z.literal('task.label.delete'), labelId: z.string() }),

    /* Runs */
    z.object({ ...base, type: z.literal('run.cancel'), runId: z.string() }),
    z.object({ ...base, type: z.literal('run.cancelQuestion'), runId: z.string(), questionId: z.string() }),
    z.object({ ...base, type: z.literal('run.cancelQuestionTimeout'), runId: z.string(), questionId: z.string() }),
    /**
     * Puts a native sub-agent away from the Agents list (`Run.archivedAt`), or brings it back, as `chat.setArchived` does for a chat: nothing is deleted, only its
     * `archivedAt` is set or cleared. Refused (`invalid`) for a run that is not a native sub-agent, and (`conflict`) while the sub-agent or any sub-agent it started is
     * active. Archiving takes the sub-agents it started along (all of them are over); bringing one back brings only that one, and the ones it started stay away.
     * Setting what is set already changes nothing. It is not activity: no chat moves in the order. Answers `{ run: Run }`, the sub-agent as it is now.
     */
    z.object({ ...base, type: z.literal('run.setArchived'), runId: z.string(), archived: z.boolean() }),
    /**
     * Stops the sub-agents of the run `runId` (a chat's orchestrator) and lets the run go on, knowing they were stopped: every sub-agent in its session that
     * can be stopped alone (`Run.canStopAlone`) is asked to stop; the run is not cancelled and its chat's queue is not held. Answers `{ stopped: RunId[] }`,
     * what it asked to stop.
     */
    z.object({ ...base, type: z.literal('run.stopAgents'), runId: z.string() }),
    /**
     * Stops one background item of the run `runId` (a chat's orchestrator) and nothing else: the item is one of `Run.background` that says
     * `canStopAlone` (a command whose terminal can be cancelled), the run and its other work go on and its chat's queue is not held, and the agent is told
     * the user stopped it, since a stopped command gives it no report of its own. Answers `{ stopped: boolean }`: whether the request was made. An item that
     * is gone, or cannot be stopped alone, or a session that is not live, answers `false`, and a repeat of the request for an item that is being stopped
     * is one request.
     */
    z.object({ ...base, type: z.literal('run.stopBackground'), runId: z.string(), itemId: z.string() }),
    /**
     * Answers a `question` stream item of a run in `waiting_user`. Single-question callers pass `answer` (and optional `attachmentIds`);
     * multi-question callers pass `answers` keyed by `QuestionEntry.id` (with `answer` and optional `attachmentIds` per question).
     */
    z
        .object({ ...questionAnswerFields, type: z.literal('run.answer') })
        .refine(hasQuestionAnswer, missingQuestionAnswer),
    /** Answers a question and adds a comment for the whole card. A separate command lets older daemons reject the request atomically. */
    z
        .object({ ...questionAnswerFields, type: z.literal('run.answerWithNote'), note: questionNoteSchema })
        .refine(hasQuestionAnswer, missingQuestionAnswer),
    /** Decides an `approval` stream item that is `open`: the run goes on when none is left. `allow_always` makes Clowdy answer the same request for the rest of the run without asking; the agent itself is told to allow it once. */
    z.object({
        ...base,
        type: z.literal('run.decide'),
        runId: z.string(),
        approvalId: z.string(),
        decision: z.enum(['allow_once', 'allow_always', 'reject']),
    }),

    /* Agents */
    /** Adds an agent the daemon can run: any command that speaks the Agent Client Protocol on stdio. */
    z.object({
        ...base,
        type: z.literal('agent.add'),
        id: z.string().min(1).max(32),
        name: z.string().min(1).max(80),
        command: z.string().min(1),
        args: z.array(z.string()).optional(),
        env: z.record(z.string(), z.string()).optional(),
    }),
    /** Changes an agent, built in or added. `path: null` goes back to looking for the program; `name`, `command` and `args` apply to added agents only. */
    z.object({
        ...base,
        type: z.literal('agent.update'),
        id: z.string().min(1),
        enabled: z.boolean().optional(),
        path: z.string().min(1).nullable().optional(),
        env: z.record(z.string(), z.string()).optional(),
        name: z.string().min(1).max(80).optional(),
        command: z.string().min(1).optional(),
        args: z.array(z.string()).optional(),
        /** Turns the agent's own settings (`AgentInfo.settings`) on or off by id; settings left out keep their value. */
        settings: z.record(z.string(), z.boolean()).optional(),
        /** One of `AgentInfo.contextLimit.options`, or `auto` for the agent's own behavior. Left out, the choice stays. */
        contextLimit: z.union([z.number().int().positive(), z.literal('auto')]).optional(),
        /** Picks one of the agent's permission presets (`AgentInfo.permissions`); `null` takes the choice back, and the agent follows the global one (`agents.setPermission`). Left out, the choice stays. */
        permission: z.enum(PERMISSION_PRESETS).nullable().optional(),
    }),
    /** Starts the agent's own login for the person (also to sign in again as someone else). Answers at once; the progress is `AgentInfo.signInSession`. Refused when one is running. */
    z.object({ ...base, type: z.literal('agent.signIn'), id: z.string().min(1) }),
    /** Installs a missing client, or updates one: a Clowdy-managed client by a newer release, a copy the person installed by its own CLI's updater (`AgentInfo.updateCommand`). */
    z
        .object({
            ...base,
            type: z.literal('agent.maintain'),
            id: z.string().min(1),
            action: z.enum(['install', 'update']),
            mode: z.literal('global').optional(),
        })
        .refine(command => !command.mode || command.action === 'install'),
    /**
     * Installs a Node.js of Clowdy's own from nodejs.org into the daemon's data folder, for an environment that has none or one too old for a client's npm install (`AgentInfo.node`). One job
     * for the whole environment, not one per client: answers at once, the progress is `AgentNode.job`. Refused while it runs and where it cannot (Windows).
     */
    z.object({ ...base, type: z.literal('agents.installNode') }),
    /** Stops a sign-in in progress. */
    z.object({ ...base, type: z.literal('agent.cancelSignIn'), id: z.string().min(1) }),
    /**
     * Hands the program of a running sign-in the code the person pasted (`AgentSignInSession.pasteCode`), on its standard input. The code is a secret: the daemon writes it to the program
     * and keeps it nowhere (no log, event, answer or error carries it). Refused when the agent has no sign-in running that waits for a code.
     */
    z.object({
        ...base,
        type: z.literal('agent.submitSignInCode'),
        id: z.string().min(1),
        code: z.string().trim().min(1).max(MAX_SIGN_IN_CODE_CHARS),
    }),
    /** Removes an agent that was added; the built-in ones can only be switched off. */
    z.object({ ...base, type: z.literal('agent.remove'), id: z.string().min(1) }),
    /** Looks for the agents' programs again, for after the user installed one, and reads accounts and usage anew. */
    z.object({ ...base, type: z.literal('agents.refresh'), failedOnly: z.boolean().optional() }),
    z.object({
        ...base,
        type: z.literal('agents.setSharedSetting'),
        id: z.enum(['subagents', 'nativeWorkflows', 'promptSuggestions']),
        enabled: z.boolean(),
    }),
    /** Chooses the one provider that writes commit messages. `null` turns generation off. */
    z.object({
        ...base,
        type: z.literal('agents.setCommitMessageProvider'),
        provider: z
            .string()
            .regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
            .nullable(),
    }),

    /** Chooses the one provider that writes the title of a chat whose agent gives none. `null` keeps the first words of the message. */
    z.object({
        ...base,
        type: z.literal('agents.setChatTitleProvider'),
        provider: z
            .string()
            .regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
            .nullable(),
    }),

    /** Chooses who generates images for agents that cannot (Settings > Chat). A fallback that is the provider itself is refused. */
    z.object({
        ...base,
        type: z.literal('agents.setImageGeneration'),
        choice: z.discriminatedUnion('mode', [
            z.object({ mode: z.literal('automatic'), fallback: imageProvider.nullable() }),
            z.object({ mode: z.literal('provider'), provider: imageProvider, fallback: imageProvider.nullable() }),
            z.object({ mode: z.literal('off') }),
        ]),
    }),

    /** Chooses what every agent runs on that has no choice of its own (Settings > Chat). */
    z.object({ ...base, type: z.literal('agents.setPermission'), preset: z.enum(GLOBAL_PERMISSION_PRESETS) }),

    z.object({ ...base, type: z.literal('settings.setDelegation'), settings: delegationSettingsSchema }),
    z.object({ ...base, type: z.literal('settings.setWorkflowConcurrency'), value: z.number().int().min(1).max(64) }),
    z.object({
        ...base,
        type: z.literal('settings.setRunConcurrency'),
        key: z.enum(['maxRuns', 'maxRunsPerProvider']),
        value: z.number().int().min(1).max(RUN_CONCURRENCY_MAX),
    }),
    z.object({
        ...base,
        type: z.literal('settings.setThreadLimit'),
        key: z.enum(['maxThreadDepth', 'maxActiveThreads', 'maxThreads']),
        value: z.number().int().positive().safe(),
    }),
    z.object({ ...base, type: z.literal('settings.setBranchPrefix'), prefix: z.string().max(500) }),
    /** Agent memory on this daemon: the one switch, and the backend that holds the user's personal notes. Omitted fields stay. */
    z.object({
        ...base,
        type: z.literal('settings.setMemory'),
        enabled: z.boolean().optional(),
        personalBackendId: z.string().min(1).max(200).nullable().optional(),
    }),
    z.object({ ...base, type: z.literal('settings.setWorktreeStart'), value: z.enum(['checkout', 'base']) }),
    /**
     * Switches work on this computer off or on. Off is refused with `conflict` while an agent works. It ends every terminal, and nothing starts an agent here until it is on
     * again, also not a CI run or a pull request a chat follows.
     */
    z.object({ ...base, type: z.literal('settings.setLocalWork'), enabled: z.boolean() }),
    z.object({ ...base, type: z.literal('settings.setAutopilotProfiles'), profiles: autopilotLevelProfilesSchema }),
    /** Takes the person's choices from their account. The daemon keeps its own permissions and restrictions (`takeAutopilotProfiles`, `takeDelegation`). */
    z.object({
        ...base,
        type: z.literal('settings.takePreferences'),
        delegation: delegationSettingsSchema.optional(),
        autopilotProfiles: autopilotLevelProfilesSchema.optional(),
    }),

    /* Skills */
    /** Switches a user skill on or off for every run. `name` is the entry's name from `GET /v1/skills` (`user:deploy`). */
    z.object({ ...base, type: z.literal('skills.setEnabled'), name: z.string().min(1), enabled: z.boolean() }),

    /* Automations */
    /** Cancels an active automation run on this device. */
    z.object({
        ...base,
        type: z.literal('automation.cancel'),
        runId: z.string().regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID'),
        reason: z.string().max(500).optional(),
    }),
    /** Retries a failed automation run from its failed step. */
    z.object({
        ...base,
        type: z.literal('automation.retry'),
        runId: z.string().regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID'),
    }),

    /* MCP servers */
    /** Creates or updates a Clowdy-configured MCP server globally or for one Space (`projectId`). */
    z.object({
        ...base,
        type: z.literal('mcp.upsert'),
        projectId: z.string().min(1).optional(),
        server: mcpServerInputSchema,
    }),
    /** Switches a Clowdy-configured MCP server on or off for its scope. */
    z.object({
        ...base,
        type: z.literal('mcp.setEnabled'),
        id: z.string().min(1),
        projectId: z.string().min(1).optional(),
        enabled: z.boolean(),
    }),
    /** Removes a Clowdy-configured MCP server from its scope. */
    z.object({
        ...base,
        type: z.literal('mcp.remove'),
        id: z.string().min(1),
        projectId: z.string().min(1).optional(),
    }),
]);

export type Command = z.infer<typeof commandSchema>;
export type CommandType = Command['type'];

export { actor as userActorSchema };

export type CommandResult<T = unknown> =
    | { ok: true; requestId: string; data: T }
    | {
          ok: false;
          requestId: string;
          error: { code: ErrorCode; message: string; details?: unknown; messageDescriptor?: MessageDescriptor };
      };

export type ErrorCode =
    | 'invalid'
    | 'not_found'
    | 'conflict'
    | 'already_running'
    | 'unavailable'
    | 'unauthorized'
    | 'internal';
