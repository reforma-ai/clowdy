import { z } from 'zod';

import { agentIsolationPolicySchema } from './agentIsolation';
import { MAX_ATTACHMENT_BYTES, RELEASE_CHANNELS } from './api';
import { archiveRetentionSchema, parseArchiveRetention } from './archiveRetention';
import {
    AUTOMATION_RUN_ANSWER_OPERATION,
    AUTOMATION_RUN_MESSAGE_OPERATION,
    AUTOMATION_RUN_RETRY_OPERATION,
    AUTOMATION_RUN_START_OPERATION,
    AUTOMATION_RUNS_PROGRESS_OPERATION,
    AUTOMATION_RUNS_STOP_OPERATION,
    automationRunAnswerSchema,
    automationRunMessageSchema,
    automationRunRetrySchema,
    automationRunStartSchema,
    automationRunsProgressSchema,
    automationRunsStopSchema,
    MAX_AUTOMATION_ANSWER_BODY_BYTES,
} from './automationDelivery';
import { AUTOMATION_READINESS_OPERATION, automationReadinessRequestSchema } from './automationDevices';
import { AUTOMATION_RUN_ID_PATTERN, MAX_AUTOMATION_YAML_BYTES } from './automations';
import {
    workerSpaceFolderAttachSchema,
    workerSpaceFolderDiscoverySchema,
    workerSpaceFolderPlaceSchema,
    workerSpaceFolderResetSchema,
} from './backendWorker';
import { isNewChatDraftKey } from './browserAnnotations';
import { BROWSER_TUNNEL_OPERATION, BROWSER_TUNNEL_PATH } from './browserTunnel';
import {
    chatIdFromComposerDraftKey,
    chatReadUpdateSchema,
    MAX_WORKTREE_NAMES_BYTES,
    projectUiOrderInputSchema,
    syncedComposerDraftInputSchema,
    syncedNewChatDraftInputSchema,
    worktreeNamesUpdateSchema,
} from './clientState';
import { type CommandType, commandSchema } from './commands';
import { deviceBrowserTabRequestSchema } from './desktopTabs';
import { MAX_FS_QUERY_LENGTH } from './fs';
import {
    gitSmartModeUpdateSchema,
    MAX_GIT_COMMIT_PATHS,
    MAX_GIT_DISCARD_PATHS,
    MAX_GIT_MESSAGE_CHARS,
    parseGitScope,
    worktreeCleanupUpdateSchema,
} from './git';
import { GITHUB_TOOL_IDS } from './github';
import {
    hostedBrowserRequestSchema,
    hostedBrowserSessionIdSchema,
    hostedBrowserTargetRequestSchema,
} from './hostedBrowser';
import { HOSTED_BROWSER_STREAM_VERSION } from './hostedBrowserStream';
import { isSafeRelativePath } from './paths';
import { SLEEP_MODES } from './power';
import {
    REMOTE_BROWSER_CONTROL_OPERATION,
    REMOTE_BROWSER_CONTROL_PATH,
    REMOTE_BROWSER_TURN_OPERATION,
    REMOTE_BROWSER_TURN_PATH,
    remoteBrowserTurnSchema,
} from './remoteBrowserControl';
import { serverInputSubmissionSchema } from './servers';
import { SSH_KEY_TYPES, sshKeyRotationSchema } from './sshKey';
import { SSH_RELAY_OPERATION, SSH_RELAY_PATH } from './sshRelay';
import { sudoApprovalAnswerSchema } from './sudo';
import { isTerminalSize } from './terminals';
import { DEVICE_TOOL_IDS } from './tools';

export type BackendWorkspaceTransport = 'http' | 'sse' | 'websocket';
export type BackendWorkspaceMethod = 'GET' | 'PUT' | 'POST' | 'DELETE';
export type BackendWorkspaceBody = 'none' | 'bytes' | 'json';

/** The largest file body a remote `fs-write` carries. */
export const MAX_BACKEND_WORKSPACE_WRITE_BYTES = 8 * 1024 * 1024;
/** The largest attachment upload carried over the tunnel (`MAX_ATTACHMENT_BYTES` + 1 MiB slack, matching `routes.ts`). */
export const MAX_BACKEND_TUNNEL_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES + 1024 * 1024;
/** The largest annotation image upload carried over the tunnel (`3 MiB` + 1 MiB slack, matching `routes.ts`). */
export const MAX_BACKEND_TUNNEL_ANNOTATION_IMAGE_BYTES = 3 * 1024 * 1024 + 1024 * 1024;
/** The largest JSON body of a remote file operation or command (`1 MiB`). */
export const MAX_BACKEND_WORKSPACE_JSON_BYTES = 1024 * 1024;
/** The most entries a remote move, copy or delete names, matching native daemon limits. */
export const MAX_BACKEND_WORKSPACE_BATCH = 10_000;

const DEFAULT_DEADLINE_MS = 10_000;
const SLOW_DEADLINE_MS = 75_000;
const GIT_WRITE_DEADLINE_MS = 130_000;
const COMMAND_DEADLINE_MS = 330_000;

const ID_TEXT = '[A-Za-z0-9_-]{1,200}';
const ID = new RegExp(`^${ID_TEXT}$`);
const id = (value: string) => ID.test(value);
const newChatDraftRef = (value: string, path: string) => isNewChatDraftKey(path.split('/')[3] ?? '', value);
const annotationDraftRef = (value: string, path: string) => id(value) || newChatDraftRef(value, path);

const relativePath = (value: string) => isSafeRelativePath(value, { allowEmpty: true });
const namedPath = (value: string) => isSafeRelativePath(value);
const placePath = (value: string) =>
    relativePath(value) && !value.includes('\\') && !/^~(?:\/|$)/.test(value) && !value.includes(':');
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
const text = (max: number) => (value: string) => value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
function absolutePath(value: string): boolean {
    if (value.length > 4096 || !text(4096)(value) || /^[/\\]{2}/.test(value)) return false;
    const rest = /^[A-Za-z]:[\\/]/.test(value) ? value.slice(3) : value.startsWith('/') ? value.slice(1) : null;
    return rest !== null && rest.split(/[\\/]/).every(segment => segment !== '.' && segment !== '..');
}
function homePath(value: string): boolean {
    if (value.length > 4096 || !text(4096)(value)) return false;
    if (value === '~') return true;
    if (!/^~[\\/]/.test(value)) return false;
    const rest = value.slice(2);
    return rest.length > 0 && rest.split(/[\\/]/).every(segment => segment !== '.' && segment !== '..');
}
const ownerScopedPath = (value: string) => placePath(value) || absolutePath(value) || homePath(value);
const digits = (max: number) => (value: string) =>
    new RegExp(`^\\d{1,${max}}$`).test(value) && Number.isSafeInteger(Number(value));
const cursor = digits(16);
const token = (value: string) => /^[A-Za-z0-9:._-]{1,256}$/.test(value);
const hash = (value: string) => /^[0-9a-f]{7,64}$/i.test(value);
const scope = (value: string) => value.length <= 200 && parseGitScope(value) !== undefined;
const boolFlag = (value: string) => value === '1';
const composerDraftKey = (value: string) => chatIdFromComposerDraftKey(value) !== undefined;

type QueryChecks = Record<string, (value: string, path: string) => boolean>;

function queryOf(query: string, path: string, allowed: QueryChecks): Map<string, string> | null {
    const params = new Map<string, string>();
    for (const [key, value] of new URLSearchParams(query)) {
        const check = Object.hasOwn(allowed, key) ? allowed[key] : undefined;
        if (!check || params.has(key) || !check(value, path)) return null;
        params.set(key, value);
    }
    return params;
}

const at$ = { folderId: z.string().refine(id), workspaceId: z.string().refine(id).optional() };
const named$ = z.string().refine(namedPath);
const branch$ = z.string().min(1).max(250).refine(text(250));
const commit$ = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const oid$ = z.string().regex(/^[0-9a-f]{40}$/);
const start$ = z.strictObject({ start: z.enum(['current', 'default']) });
const pairs$ = z.array(z.strictObject({ from: named$, to: named$ })).max(MAX_BACKEND_WORKSPACE_BATCH);
const jsonRecord$ = z.record(z.string(), z.unknown());

export type WorkspaceCommandPolicy =
    | { readonly access: 'owner' | 'member'; readonly since?: number }
    | { readonly access: 'local-only'; readonly reason: string };

const OWNER_COMMAND = { access: 'owner' } as const;
const MEMBER_COMMAND = { access: 'member' } as const;
/** Admitted since contract revision 2: the worker of an older device does not know them. */
const OWNER_COMMAND_2 = { access: 'owner', since: 2 } as const;
const MEMBER_COMMAND_2 = { access: 'member', since: 2 } as const;
/** Admitted since contract revision 3. */
const OWNER_COMMAND_3 = { access: 'owner', since: 3 } as const;
/** Admitted since contract revision 4. */
const OWNER_COMMAND_4 = { access: 'owner', since: 4 } as const;
/** Admitted since contract revision 8. */
const MEMBER_COMMAND_8 = { access: 'member', since: 8 } as const;
const localOnlyCommand = (reason: string) => ({ access: 'local-only', reason }) as const;

const RETIRED_TASKS_REASON = 'Tasks are managed by the collaboration backend';

/**
 * Exhaustive relay admission policy for every daemon `CommandType`.
 * Adding a new command to `commandSchema` fails to compile until its relay decision is recorded here.
 */
export const BACKEND_WORKSPACE_COMMAND_POLICY = {
    // Projects
    'project.add': OWNER_COMMAND,
    'project.update': OWNER_COMMAND,
    'project.updateFolder': OWNER_COMMAND_2,
    'project.delete': localOnlyCommand('Deleting a Space stays on this device; copies on other devices remain local'),
    'project.reorder': OWNER_COMMAND,

    // Workspaces
    'workspace.open': MEMBER_COMMAND,
    'workspace.create': MEMBER_COMMAND,
    'workspace.remove': MEMBER_COMMAND,
    'workspace.setComparisonBase': MEMBER_COMMAND,

    // Chats
    'chat.create': MEMBER_COMMAND,
    'chat.promote': MEMBER_COMMAND_2,
    'chat.move': MEMBER_COMMAND,
    'chat.moveToNewWorktree': MEMBER_COMMAND,
    'chat.rename': MEMBER_COMMAND,
    'chat.setMode': MEMBER_COMMAND,
    'chat.setAutopilot': MEMBER_COMMAND,
    'chat.setModel': MEMBER_COMMAND,
    'chat.compact': MEMBER_COMMAND_2,
    'chat.dismissCi': { access: 'member', since: 11 },
    'chat.setArchived': MEMBER_COMMAND,
    'chat.delete': MEMBER_COMMAND,
    'chat.send': MEMBER_COMMAND,
    'chat.edit': MEMBER_COMMAND,
    'chat.retrySetup': MEMBER_COMMAND_8,
    'chat.fork': MEMBER_COMMAND,
    'chat.removeQueued': MEMBER_COMMAND,
    'chat.moveQueued': MEMBER_COMMAND,
    'chat.sendQueued': MEMBER_COMMAND,

    // Tasks (retired local handlers stay refused by the daemon; remaining local-only task mutations stay blocked at the relay)
    'task.create': MEMBER_COMMAND,
    'task.update': MEMBER_COMMAND,
    'task.delete': MEMBER_COMMAND,
    'task.archive': MEMBER_COMMAND,
    'task.unarchive': MEMBER_COMMAND,
    'task.comment.add': MEMBER_COMMAND,
    'task.comment.edit': MEMBER_COMMAND,
    'task.comment.delete': MEMBER_COMMAND,
    'task.start': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.location.add': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.location.update': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.location.remove': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.attachment.add': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.attachment.remove': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.label.create': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.label.update': localOnlyCommand(RETIRED_TASKS_REASON),
    'task.label.delete': localOnlyCommand(RETIRED_TASKS_REASON),

    // Runs
    'run.cancel': MEMBER_COMMAND,
    'run.cancelQuestion': MEMBER_COMMAND,
    'run.cancelQuestionTimeout': MEMBER_COMMAND,
    'run.setArchived': MEMBER_COMMAND,
    'run.stopAgents': MEMBER_COMMAND,
    'run.stopBackground': MEMBER_COMMAND,
    'run.answer': MEMBER_COMMAND,
    'run.answerWithNote': MEMBER_COMMAND,
    'run.decide': MEMBER_COMMAND,

    // Agents
    'agent.add': OWNER_COMMAND,
    'agent.update': OWNER_COMMAND,
    'agent.signIn': OWNER_COMMAND,
    'agent.cancelSignIn': OWNER_COMMAND,
    'agent.submitSignInCode': OWNER_COMMAND,
    'agent.maintain': OWNER_COMMAND,
    'agent.remove': OWNER_COMMAND,
    'agents.installNode': OWNER_COMMAND,
    'agents.refresh': OWNER_COMMAND,
    'agents.setSharedSetting': OWNER_COMMAND,
    'agents.setPermission': OWNER_COMMAND,
    'agents.setCommitMessageProvider': OWNER_COMMAND,
    'agents.setChatTitleProvider': OWNER_COMMAND,
    'agents.setImageGeneration': OWNER_COMMAND_3,

    // Settings
    'settings.setDelegation': OWNER_COMMAND_2,
    'settings.setWorkflowConcurrency': OWNER_COMMAND_2,
    'settings.setThreadLimit': OWNER_COMMAND_2,
    'settings.setRunConcurrency': { access: 'owner', since: 10 },
    'settings.setBranchPrefix': OWNER_COMMAND_2,
    'settings.setMemory': OWNER_COMMAND_2,
    'settings.setWorktreeStart': OWNER_COMMAND_2,
    'settings.setLocalWork': localOnlyCommand('A computer is switched off for work in its own app'),
    'settings.setAutopilotProfiles': OWNER_COMMAND_2,
    'settings.takePreferences': OWNER_COMMAND_4,

    // Automations
    'automation.cancel': { access: 'owner', since: 13 },
    'automation.retry': { access: 'owner', since: 13 },

    // Skills
    'skills.setEnabled': OWNER_COMMAND,

    // MCP
    'mcp.upsert': OWNER_COMMAND,
    'mcp.setEnabled': OWNER_COMMAND,
    'mcp.remove': OWNER_COMMAND,
} as const satisfies Record<CommandType, WorkspaceCommandPolicy>;

export const BACKEND_WORKSPACE_COMMAND_TYPES = (
    Object.entries(BACKEND_WORKSPACE_COMMAND_POLICY) as [CommandType, WorkspaceCommandPolicy][]
)
    .filter(([, policy]) => policy.access !== 'local-only')
    .map(([type]) => type) as readonly CommandType[];

/** The contract revision (`WORKSPACE_CONTRACT_REVISION`) a device needs to take this command. */
export function workspaceCommandRevision(command: {
    type?: unknown;
    backend?: unknown;
    removeWorkspace?: unknown;
    workspaceRemoval?: unknown;
}): number {
    if (command.type === 'project.add' && command.backend !== undefined) return 2;
    if (command.type === 'chat.delete' && command.workspaceRemoval !== undefined) return 7;
    if (command.type === 'chat.delete' && command.removeWorkspace) return 2;
    if (command.type === 'chat.setArchived' && (command.removeWorkspace || command.workspaceRemoval !== undefined))
        return 7;
    if (typeof command.type !== 'string' || !Object.hasOwn(BACKEND_WORKSPACE_COMMAND_POLICY, command.type)) return 0;
    const policy: WorkspaceCommandPolicy = BACKEND_WORKSPACE_COMMAND_POLICY[command.type as CommandType];
    return policy.access === 'local-only' ? 0 : (policy.since ?? 0);
}

const workspaceCommandSchema = commandSchema.refine(command => {
    const policy = BACKEND_WORKSPACE_COMMAND_POLICY[command.type];
    if (policy.access === 'local-only') return false;
    const value = command as unknown as Record<string, unknown>;
    return (
        value.assignees === undefined &&
        (command.type === 'project.add' || value.backend === undefined) &&
        !(command.type === 'workspace.remove' && command.chatDisposition && !command.expectedChatIds)
    );
});

function isOwnerOnlyWorkspaceCommandValue(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false;
    const candidate = value as { type?: unknown; decision?: unknown };
    if (typeof candidate.type !== 'string' || !Object.hasOwn(BACKEND_WORKSPACE_COMMAND_POLICY, candidate.type)) {
        return false;
    }
    const policy = BACKEND_WORKSPACE_COMMAND_POLICY[candidate.type as CommandType];
    if (policy.access === 'owner') return true;
    if (candidate.type === 'run.decide' && candidate.decision === 'allow_always') return true;
    return false;
}

function isOwnerOnlyGitBranchDeleteValue(value: unknown): boolean {
    if (!value || typeof value !== 'object') return true;
    const parsed = value as Record<string, unknown>;
    return parsed.remote === true || parsed.originCommit !== undefined || parsed.originUnmerged === true;
}

/** Declarative definition for one tunnelable daemon operation. */
interface OperationInput<Name extends string = string> {
    readonly operation: Name;
    readonly base?: true;
    readonly method: BackendWorkspaceMethod;
    readonly transport?: BackendWorkspaceTransport;
    readonly path: string | readonly string[];
    readonly query?: QueryChecks;
    readonly required?: readonly string[];
    readonly validateQuery?: (params: ReadonlyMap<string, string>) => boolean;
    readonly ownerOnly?: boolean;
    /** The contract revision (`WORKSPACE_CONTRACT_REVISION`) that opened the operation to members: the worker of an older device takes it from its owner alone. */
    readonly memberSince?: number;
    /** Requires a server-issued Desktop client credential (excludes `bs:` web browser sessions). */
    readonly desktopOnly?: boolean;
    readonly body?: BackendWorkspaceBody;
    readonly maxBodyBytes?: number;
    readonly deadlineMs?: number;
    readonly bodySchema?: z.ZodType;
    readonly isOwnerOnlyBody?: (parsed: unknown) => boolean;
    readonly failClosedOnMalformedOwnerCheck?: boolean;
}

export interface BackendWorkspaceOperationSpec<Name extends string = BackendWorkspaceOperation> {
    readonly operation: Name;
    readonly base: boolean;
    readonly method: BackendWorkspaceMethod;
    readonly transport: BackendWorkspaceTransport;
    readonly paths: readonly RegExp[];
    readonly query: QueryChecks;
    readonly required: readonly string[];
    readonly validateQuery?: (params: ReadonlyMap<string, string>) => boolean;
    readonly ownerOnly: boolean;
    readonly memberSince: number;
    readonly desktopOnly: boolean;
    readonly body: BackendWorkspaceBody;
    readonly maxBodyBytes: number;
    readonly deadlineMs: number;
    readonly bodySchema?: z.ZodType;
    readonly isOwnerOnlyBody?: (parsed: unknown) => boolean;
    readonly failClosedOnMalformedOwnerCheck: boolean;
}

const P = `/v1/projects/${ID_TEXT}`;
const at = { folderId: id, workspaceId: id };
const place = { checks: at, required: ['folderId'] as const };

function defineOp<const Name extends string>(input: OperationInput<Name>): BackendWorkspaceOperationSpec<Name> {
    const body: BackendWorkspaceBody = input.body ?? (input.bodySchema ? 'json' : 'none');
    const maxBodyBytes =
        input.maxBodyBytes ??
        (body === 'json' ? MAX_BACKEND_WORKSPACE_JSON_BYTES : body === 'bytes' ? MAX_BACKEND_WORKSPACE_WRITE_BYTES : 0);
    const rawPaths = typeof input.path === 'string' ? [input.path] : input.path;
    return {
        operation: input.operation,
        base: input.base === true,
        method: input.method,
        transport: input.transport ?? 'http',
        paths: rawPaths.map(pattern => new RegExp(`^${pattern}$`)),
        query: input.query ?? {},
        required: input.required ?? [],
        ...(input.validateQuery && { validateQuery: input.validateQuery }),
        ownerOnly: input.ownerOnly === true,
        memberSince: input.memberSince ?? 0,
        desktopOnly: input.desktopOnly === true,
        body,
        maxBodyBytes,
        deadlineMs: input.deadlineMs ?? DEFAULT_DEADLINE_MS,
        ...(input.bodySchema && { bodySchema: input.bodySchema }),
        ...(input.isOwnerOnlyBody && { isOwnerOnlyBody: input.isOwnerOnlyBody }),
        failClosedOnMalformedOwnerCheck: input.failClosedOnMalformedOwnerCheck === true,
    };
}

function annotationOp<const Name extends string>(
    operation: Name,
    method: BackendWorkspaceMethod,
    path: string,
    extra: Partial<Omit<OperationInput<Name>, 'operation' | 'method' | 'path'>> = {},
    draftRef = annotationDraftRef
) {
    return defineOp({
        ...extra,
        operation,
        method,
        path: `${P}/${path}`,
        query: { ...extra.query, draftId: draftRef },
        required: ['draftId'],
    });
}

/**
 * Single declarative Operation Registry for the native daemon tunnel surface.
 * Adding or modifying an operation updates route classification, capability negotiation,
 * body parsing/limits, deadlines, and owner-only checks from one source of truth.
 *
 * The first 7 entries are `BACKEND_WORKSPACE_BASE_OPERATIONS` in their canonical wire order.
 */
const OPERATION_SPECS = [
    // --- Base operations (order preserved for legacy peer negotiation) ---
    defineOp({ operation: 'health', base: true, method: 'GET', path: '/v1/health' }),
    defineOp({ operation: 'snapshot', base: true, method: 'GET', path: '/v1/snapshot' }),
    defineOp({
        operation: 'events',
        base: true,
        method: 'GET',
        transport: 'sse',
        path: '/v1/events',
        query: { cursor, projectId: id },
    }),
    defineOp({
        operation: 'fs-list',
        base: true,
        method: 'GET',
        path: `${P}/fs/list`,
        query: { ...at, path: relativePath, depth: digits(3) },
        required: place.required,
    }),
    defineOp({
        operation: 'fs-read',
        base: true,
        method: 'GET',
        path: `${P}/fs/file`,
        query: { ...at, path: namedPath },
        required: ['folderId', 'path'],
    }),
    defineOp({
        operation: 'fs-write',
        base: true,
        method: 'PUT',
        path: `${P}/fs/file`,
        query: { ...at, path: namedPath },
        required: ['folderId', 'path'],
        body: 'bytes',
        maxBodyBytes: MAX_BACKEND_WORKSPACE_WRITE_BYTES,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'fs-watch',
        base: true,
        method: 'GET',
        transport: 'sse',
        path: `${P}/fs/watch`,
        query: place.checks,
        required: place.required,
    }),

    // --- Live streaming sockets & core RPC ---
    defineOp({
        operation: 'interactive',
        method: 'GET',
        transport: 'websocket',
        path: '/v1/interactive',
        query: { protocol: digits(4) },
        body: 'bytes',
    }),
    defineOp({
        operation: 'fs-watch-socket',
        method: 'GET',
        transport: 'websocket',
        path: `${P}/fs/watch-socket`,
        query: place.checks,
        required: place.required,
        body: 'bytes',
    }),
    defineOp({
        operation: 'workspace-command',
        method: 'POST',
        path: '/v1/commands',
        deadlineMs: COMMAND_DEADLINE_MS,
        bodySchema: workspaceCommandSchema,
        isOwnerOnlyBody: isOwnerOnlyWorkspaceCommandValue,
    }),
    defineOp({ operation: 'projects-info', method: 'GET', path: '/v1/projects/info', query: { project: id } }),
    defineOp({ operation: 'chat-workspace', method: 'GET', path: `/v1/chats/${ID_TEXT}/workspace` }),
    defineOp({ operation: 'agent-inventory', method: 'GET', path: '/v1/agents' }),
    defineOp({
        operation: 'agent-models',
        method: 'GET',
        path: `/v1/agents/${ID_TEXT}/models`,
        query: { probe: boolFlag },
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({ operation: 'skills-list', method: 'GET', path: '/v1/skills', query: { projectId: id } }),

    // --- File manager operations ---
    defineOp({
        operation: 'fs-find',
        method: 'GET',
        path: `${P}/fs/find`,
        query: { ...at, query: text(MAX_FS_QUERY_LENGTH) },
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'fs-search',
        method: 'POST',
        path: `${P}/fs/search`,
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({
            ...at$,
            query: z.string().min(1).max(MAX_FS_QUERY_LENGTH),
            matchCase: z.boolean().optional(),
            wholeWord: z.boolean().optional(),
            exclude: z
                .array(z.string().refine(text(4096)))
                .max(1000)
                .optional(),
        }),
    }),
    defineOp({
        operation: 'fs-preview',
        method: 'POST',
        path: `${P}/fs/preview`,
        bodySchema: z.strictObject({ ...at$, path: z.string().min(1).refine(placePath) }),
    }),
    defineOp({
        operation: 'fs-folder',
        method: 'POST',
        path: `${P}/fs/folder`,
        bodySchema: z.strictObject({ ...at$, path: named$ }),
    }),
    defineOp({
        operation: 'fs-move',
        method: 'POST',
        path: `${P}/fs/move`,
        bodySchema: z.strictObject({ ...at$, moves: pairs$, overwrite: z.boolean().optional() }),
    }),
    defineOp({
        operation: 'fs-copy',
        method: 'POST',
        path: `${P}/fs/copy`,
        bodySchema: z.strictObject({ ...at$, copies: pairs$, overwrite: z.boolean().optional() }),
    }),
    defineOp({
        operation: 'fs-delete',
        method: 'POST',
        path: `${P}/fs/delete`,
        bodySchema: z.strictObject({ ...at$, paths: z.array(named$).max(MAX_BACKEND_WORKSPACE_BATCH) }),
    }),
    defineOp({
        operation: 'fs-directories',
        method: 'GET',
        path: '/v1/fs/directories',
        query: { path: text(2048) },
        ownerOnly: true,
    }),
    defineOp({
        operation: 'space-folders-discover',
        method: 'POST',
        path: '/v1/backend-worker/space-folders/discover',
        ownerOnly: true,
        bodySchema: workerSpaceFolderDiscoverySchema,
    }),
    defineOp({
        operation: 'space-folders-attach',
        method: 'POST',
        path: '/v1/backend-worker/space-folders/attach',
        ownerOnly: true,
        bodySchema: workerSpaceFolderAttachSchema,
    }),
    defineOp({
        operation: 'space-folders-place',
        method: 'POST',
        path: '/v1/backend-worker/space-folders/place',
        ownerOnly: true,
        bodySchema: workerSpaceFolderPlaceSchema,
    }),
    defineOp({
        operation: 'space-folder-reset',
        method: 'POST',
        path: '/v1/backend-worker/space-folders/reset',
        ownerOnly: true,
        bodySchema: workerSpaceFolderResetSchema,
    }),
    defineOp({
        operation: 'path-resolve',
        method: 'GET',
        path: `${P}/path/resolve`,
        query: { ...at, path: ownerScopedPath },
        required: ['folderId', 'path'],
    }),
    defineOp({
        operation: 'path-file',
        method: 'GET',
        path: `${P}/path/file`,
        ownerOnly: true,
        query: { ...at, path: ownerScopedPath },
        required: ['folderId', 'path'],
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'path-image',
        method: 'GET',
        path: `${P}/path/image`,
        query: { ...at, path: value => placePath(value) || absolutePath(value) },
        required: ['folderId', 'path'],
    }),

    defineOp({
        operation: 'hosted-browser-target',
        method: 'POST',
        path: `${P}/browser-target`,
        ownerOnly: true,
        bodySchema: hostedBrowserTargetRequestSchema,
        maxBodyBytes: 4096,
    }),
    defineOp({
        operation: REMOTE_BROWSER_TURN_OPERATION,
        method: 'POST',
        path: REMOTE_BROWSER_TURN_PATH,
        ownerOnly: true,
        desktopOnly: true,
        bodySchema: remoteBrowserTurnSchema,
        maxBodyBytes: 4096,
    }),
    defineOp({
        operation: 'hosted-browser',
        method: 'POST',
        path: `${P}/browser-preview`,
        ownerOnly: true,
        // Stream sessions open and close in the same worker scope as their WebSocket attachment.
        query: { stream: boolFlag },
        bodySchema: hostedBrowserRequestSchema,
        maxBodyBytes: 4096,
    }),
    defineOp({
        operation: 'hosted-browser-stream',
        method: 'GET',
        transport: 'websocket',
        path: `${P}/browser-preview/stream`,
        ownerOnly: true,
        query: {
            sessionId: value => hostedBrowserSessionIdSchema.safeParse(value).success,
            version: value => value === String(HOSTED_BROWSER_STREAM_VERSION),
        },
        required: ['sessionId', 'version'],
        body: 'bytes',
    }),
    // The tabs of the device's own desktop app. A tab is attached to a session, which `hosted-browser-stream` then shows.
    defineOp({
        operation: 'device-browser-tabs',
        method: 'GET',
        path: `${P}/browser-tabs`,
        ownerOnly: true,
    }),
    defineOp({
        operation: 'device-browser-tab',
        method: 'POST',
        path: `${P}/browser-tabs`,
        ownerOnly: true,
        bodySchema: deviceBrowserTabRequestSchema,
        maxBodyBytes: 4096,
    }),
    defineOp({
        operation: 'hosted-browser-setup-get',
        method: 'GET',
        path: '/v1/browser-preview/setup',
        ownerOnly: true,
    }),
    defineOp({
        operation: 'hosted-browser-setup-install',
        method: 'POST',
        path: '/v1/browser-preview/setup',
        ownerOnly: true,
    }),

    // --- Project, chat, run, and workflow reads ---
    defineOp({
        operation: 'project-snapshot',
        method: 'GET',
        path: `${P}/snapshot`,
        query: { omitTasks: boolFlag, omitResults: boolFlag },
    }),
    defineOp({
        operation: 'project-folder-removal',
        method: 'GET',
        path: `${P}/folder-removal`,
        query: { folderId: id },
        required: ['folderId'],
        ownerOnly: true,
    }),
    defineOp({
        operation: 'project-worktrees',
        method: 'GET',
        path: `${P}/worktrees`,
        query: { fresh: boolFlag, folderId: id, path: absolutePath, workspaceId: id },
        validateQuery: params =>
            params.has('folderId') === params.has('path') && (!params.has('workspaceId') || params.has('path')),
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'project-docs',
        method: 'GET',
        path: `${P}/docs`,
        query: { workspaceId: id },
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'project-files',
        method: 'GET',
        path: `${P}/files`,
        query: { workspaceId: id, query: text(MAX_FS_QUERY_LENGTH), limit: digits(3) },
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({ operation: 'project-icon', method: 'GET', path: `${P}/icon` }),
    defineOp({
        operation: 'project-workflow-runs',
        method: 'GET',
        path: `${P}/workflow-runs`,
        query: { chatId: id, limit: digits(3), cursor: token },
    }),
    defineOp({
        operation: 'workflow-run',
        method: 'GET',
        path: `/v1/workflow-runs/${ID_TEXT}`,
        query: { limit: digits(3), cursor: token },
    }),
    defineOp({
        operation: 'project-automation-runs',
        method: 'GET',
        path: `${P}/automation-runs`,
        query: { limit: digits(3), cursor: token, state: token, name: text(200) },
        ownerOnly: true,
    }),
    defineOp({
        operation: 'automation-run',
        method: 'GET',
        path: `/v1/automation-runs/${ID_TEXT}`,
        ownerOnly: true,
    }),
    defineOp({
        operation: 'automation-run-log',
        method: 'GET',
        path: `/v1/automation-runs/${ID_TEXT}/steps/${ID_TEXT}/log`,
        query: { tail: digits(5) },
        // For the runs of Cloud, on a connection of the Automations account. The daemon refuses an ordinary member.
        memberSince: 13,
    }),
    defineOp({
        operation: 'project-automations-check',
        method: 'POST',
        path: `${P}/automations/check`,
        ownerOnly: true,
        bodySchema: z.strictObject({
            yaml: z.string().min(1).max(MAX_AUTOMATION_YAML_BYTES),
        }),
    }),
    defineOp({
        operation: 'project-automations-run',
        method: 'POST',
        path: `${P}/automations/run`,
        ownerOnly: true,
        bodySchema: z.strictObject({
            yaml: z.string().min(1).max(MAX_AUTOMATION_YAML_BYTES),
            runId: z.string().regex(AUTOMATION_RUN_ID_PATTERN).optional(),
            subject: z.string().min(1).max(200).optional(),
        }),
    }),
    defineOp({
        operation: 'chat-items',
        method: 'GET',
        path: `/v1/chats/${ID_TEXT}/items`,
        query: { after: cursor, latest: value => value === '1' },
    }),
    defineOp({
        operation: 'run-items',
        method: 'GET',
        path: `/v1/runs/${ID_TEXT}/items`,
        query: {
            history: value => value === 'page' || value === 'changes',
            after: cursor,
            before: cursor,
            cursor: token,
        },
    }),
    defineOp({
        operation: 'run-item-image',
        method: 'GET',
        path: `/v1/runs/${ID_TEXT}/items/${ID_TEXT}/images/${ID_TEXT}`,
    }),
    defineOp({
        operation: 'run-prompt-suggestion',
        method: 'GET',
        path: `/v1/runs/${ID_TEXT}/prompt-suggestion`,
    }),
    defineOp({ operation: 'run-child-results', method: 'GET', path: `/v1/runs/${ID_TEXT}/child-results` }),

    // --- Attachments & browser annotations ---
    defineOp({
        operation: 'project-attachments-upload',
        method: 'POST',
        path: `${P}/attachments`,
        query: { name: text(255) },
        body: 'bytes',
        maxBodyBytes: MAX_BACKEND_TUNNEL_UPLOAD_BYTES,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({ operation: 'project-attachment-read', method: 'GET', path: `${P}/attachments/${ID_TEXT}` }),
    defineOp({ operation: 'project-attachment-delete', method: 'DELETE', path: `${P}/attachments/${ID_TEXT}` }),

    annotationOp('annotation-draft-state-get', 'GET', 'annotation-draft-state'),
    annotationOp('annotation-draft-state-put', 'PUT', 'annotation-draft-state', { bodySchema: jsonRecord$ }),
    annotationOp('annotation-drafts-get', 'GET', 'annotation-drafts', {}, newChatDraftRef),
    annotationOp('annotation-drafts-delete', 'DELETE', 'annotation-drafts', {}, newChatDraftRef),
    annotationOp('annotation-capture-pin-get', 'GET', `annotation-capture-pins/${ID_TEXT}`, {
        query: { status: boolFlag },
    }),
    annotationOp('annotation-capture-pin-put', 'PUT', `annotation-capture-pins/${ID_TEXT}`),
    annotationOp('annotation-capture-pin-delete', 'DELETE', `annotation-capture-pins/${ID_TEXT}`, {
        query: { onlyEmpty: boolFlag, discard: boolFlag },
    }),
    annotationOp('annotation-image-upload', 'POST', 'annotation-images', {
        query: { name: text(255), pinId: id },
        body: 'bytes',
        maxBodyBytes: MAX_BACKEND_TUNNEL_ANNOTATION_IMAGE_BYTES,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    annotationOp('annotation-image-read', 'GET', `annotation-images/${ID_TEXT}`),
    annotationOp('annotation-image-delete', 'DELETE', `annotation-images/${ID_TEXT}`),

    // --- Per-actor synced client state (isolated by actorKey in daemon SQLite) ---
    defineOp({
        operation: 'chat-read-put',
        method: 'PUT',
        path: `${P}/chat-read`,
        bodySchema: chatReadUpdateSchema,
    }),
    defineOp({
        operation: 'composer-draft-put',
        method: 'PUT',
        path: `${P}/composer-drafts`,
        query: { key: composerDraftKey },
        required: ['key'],
        bodySchema: syncedComposerDraftInputSchema,
    }),
    defineOp({
        operation: 'composer-draft-delete',
        method: 'DELETE',
        path: `${P}/composer-drafts`,
        query: { key: composerDraftKey },
        required: ['key'],
    }),
    defineOp({
        operation: 'new-chat-draft-put',
        method: 'PUT',
        path: `${P}/new-chat-drafts/${ID_TEXT}`,
        bodySchema: syncedNewChatDraftInputSchema,
    }),
    defineOp({
        operation: 'new-chat-draft-delete',
        method: 'DELETE',
        path: `${P}/new-chat-drafts/${ID_TEXT}`,
    }),
    defineOp({
        operation: 'project-ui-order-put',
        method: 'PUT',
        path: `${P}/ui-order`,
        bodySchema: projectUiOrderInputSchema,
    }),
    defineOp({
        operation: 'project-worktree-names-put',
        method: 'PUT',
        path: `${P}/worktree-names`,
        bodySchema: worktreeNamesUpdateSchema,
        maxBodyBytes: MAX_WORKTREE_NAMES_BYTES,
    }),

    // --- Local Git operations (accessible to both machine owner and granted member) ---
    // Note: `ROUTES.gitAvatar` stays HTTP-only on the local daemon (returns raw raster bytes; synced/remote workers fall back to initials/icons).
    defineOp({
        operation: 'git-folder',
        method: 'GET',
        path: `${P}/git`,
        query: { folderId: id },
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-head',
        method: 'GET',
        path: `${P}/git/head`,
        query: place.checks,
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-status',
        method: 'GET',
        path: `${P}/git/status`,
        query: place.checks,
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-history',
        method: 'GET',
        path: `${P}/git/history`,
        query: { ...at, ref: hash, offset: digits(7), limit: digits(3), query: text(200) },
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-changes',
        method: 'GET',
        path: `${P}/git/changes`,
        query: { ...at, scope },
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-branches',
        method: 'GET',
        path: `${P}/git/branches`,
        query: place.checks,
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-file',
        method: 'GET',
        path: `${P}/git/file`,
        query: { ...at, scope, path: namedPath, oldPath: namedPath, from: hash },
        required: ['folderId', 'path'],
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-viewed',
        method: 'GET',
        path: `${P}/git/viewed`,
        query: { ...at, scope },
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-pull-request',
        method: 'GET',
        path: `${P}/git/pull-request`,
        query: {
            ...place.checks,
            destination: value => value.length >= 1 && text(250)(value),
            destinationFresh: value => value === '1',
        },
        required: place.required,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-pull-request-title',
        method: 'GET',
        path: `${P}/git/pull-request-title`,
        query: { url: value => value.length >= 1 && text(2048)(value) },
        required: ['url'],
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-pull-request-ci',
        method: 'GET',
        path: `${P}/git/pull-request-ci`,
        query: { url: value => value.length >= 1 && text(2048)(value) },
        required: ['url'],
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-pull-requests',
        method: 'GET',
        path: `${P}/git/pull-requests`,
        query: {
            folderId: id,
            branch: value => value.length >= 1 && text(250)(value),
            view: value => value === 'badge',
        },
        required: ['folderId', 'branch'],
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-pull-requests-archive',
        method: 'POST',
        path: `${P}/git/pull-requests/archive`,
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'chat-pull-requests-list',
        method: 'GET',
        path: `${P}/chats/${ID_TEXT}/pull-requests`,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'chat-pull-requests-link',
        method: 'POST',
        path: `${P}/chats/${ID_TEXT}/pull-requests`,
        bodySchema: z.strictObject({
            url: z.string().min(1).max(2048),
            branch: z.string().min(1).max(300).optional(),
        }),
    }),
    defineOp({
        operation: 'chat-pull-requests-unlink',
        method: 'DELETE',
        path: `${P}/chats/${ID_TEXT}/pull-requests`,
        query: { url: value => value.length >= 1 && text(2048)(value) },
        required: ['url'],
    }),
    defineOp({
        operation: 'chat-outputs-list',
        method: 'GET',
        path: `${P}/chats/${ID_TEXT}/outputs`,
    }),
    defineOp({
        operation: 'chat-outputs-remove',
        method: 'DELETE',
        path: `${P}/chats/${ID_TEXT}/outputs`,
        query: { id },
        required: ['id'],
    }),
    defineOp({
        operation: 'chat-output-file',
        method: 'GET',
        path: `${P}/chats/${ID_TEXT}/outputs/${ID_TEXT}/file`,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'chat-ci-list',
        method: 'GET',
        path: `${P}/chats/${ID_TEXT}/ci`,
    }),

    // --- Automations: asked by Cloud alone, and answered only to a request made as the Automations account ---
    defineOp({
        operation: AUTOMATION_READINESS_OPERATION,
        method: 'POST',
        path: '/v1/automations/readiness',
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: automationReadinessRequestSchema,
    }),
    defineOp({
        operation: AUTOMATION_RUN_START_OPERATION,
        method: 'POST',
        path: '/v1/automations/cloud-runs/start',
        deadlineMs: SLOW_DEADLINE_MS,
        maxBodyBytes: 2 * MAX_AUTOMATION_YAML_BYTES,
        bodySchema: automationRunStartSchema,
    }),
    defineOp({
        operation: AUTOMATION_RUN_RETRY_OPERATION,
        method: 'POST',
        path: '/v1/automations/cloud-runs/retry',
        bodySchema: automationRunRetrySchema,
    }),
    defineOp({
        operation: AUTOMATION_RUN_ANSWER_OPERATION,
        method: 'POST',
        path: '/v1/automations/cloud-runs/answer',
        maxBodyBytes: MAX_AUTOMATION_ANSWER_BODY_BYTES,
        bodySchema: automationRunAnswerSchema,
    }),
    defineOp({
        operation: AUTOMATION_RUN_MESSAGE_OPERATION,
        method: 'POST',
        path: '/v1/automations/cloud-runs/message',
        bodySchema: automationRunMessageSchema,
    }),
    defineOp({
        operation: AUTOMATION_RUNS_PROGRESS_OPERATION,
        method: 'POST',
        path: '/v1/automations/cloud-runs/progress',
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: automationRunsProgressSchema,
    }),
    defineOp({
        operation: AUTOMATION_RUNS_STOP_OPERATION,
        method: 'POST',
        path: '/v1/automations/cloud-runs/stop',
        bodySchema: automationRunsStopSchema,
    }),

    // --- Remote Git operations of a place, open to a member: the daemon judges the place and what the device can do ---
    defineOp({
        operation: 'git-sync',
        method: 'POST',
        transport: 'sse',
        path: `${P}/git/sync`,
        memberSince: 6,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'git-remote',
        method: 'POST',
        path: `${P}/git/(?:fetch|pull|push|update|abort|merge)`,
        memberSince: 6,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'git-pull-request-create',
        method: 'POST',
        path: `${P}/git/pull-request/create`,
        memberSince: 6,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'git-pull-request-ci-rerun',
        method: 'POST',
        path: `${P}/git/pull-request-ci/rerun`,
        memberSince: 6,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'chat-ci-rerun',
        method: 'POST',
        path: `${P}/chats/${ID_TEXT}/ci/rerun`,
        memberSince: 6,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'git-message',
        method: 'POST',
        path: `${P}/git/message`,
        memberSince: 6,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),

    // --- Owner-only GitHub and GitLab access, publishing and cloning (blocked for granted members at both tunnel endpoints) ---
    defineOp({
        operation: 'git-github-access-get',
        method: 'GET',
        path: `${P}/git/github-access`,
        query: place.checks,
        required: place.required,
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-github-access-set',
        method: 'POST',
        path: `${P}/git/github-access`,
        ownerOnly: true,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'git-github-account',
        method: 'GET',
        path: '/v1/git/github/account',
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-gitlab-account',
        method: 'GET',
        path: '/v1/git/gitlab/account',
        query: { host: value => value.length >= 1 && text(255)(value) },
        required: ['host'],
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-publish',
        method: 'POST',
        path: `${P}/git/publish`,
        ownerOnly: true,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),
    defineOp({
        operation: 'git-clone-target',
        method: 'GET',
        path: '/v1/git/clone-target',
        query: { url: text(2048), folder: text(255) },
        ownerOnly: true,
    }),
    defineOp({
        operation: 'git-space-clone-target',
        method: 'GET',
        path: '/v1/git/space-clone-target',
        query: { url: text(2048), spaceId: id, backendId: id, spaceName: text(200) },
        required: ['spaceId', 'spaceName'],
        ownerOnly: true,
    }),
    defineOp({
        operation: 'git-clone',
        method: 'POST',
        transport: 'sse',
        path: '/v1/git/clone',
        ownerOnly: true,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: jsonRecord$,
    }),

    // --- Servers (per-actor isolated natively in daemon) ---
    defineOp({
        operation: 'server-list',
        method: 'GET',
        path: '/v1/servers',
        query: { projectId: id, ...at },
        required: ['projectId', 'folderId'],
    }),
    defineOp({
        operation: 'server-start',
        method: 'POST',
        path: '/v1/servers/start',
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({
            projectId: z.string().refine(id),
            ...at$,
            name: z.string().min(1).max(100),
            input: serverInputSubmissionSchema.optional(),
        }),
    }),
    defineOp({
        operation: 'server-stop',
        method: 'POST',
        path: '/v1/servers/stop',
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({
            projectId: z.string().refine(id),
            ...at$,
            name: z.string().min(1).max(100),
        }),
    }),

    // --- Sudo approvals (any member with machine access; password validated on host) ---
    defineOp({
        operation: 'sudo-requests',
        method: 'GET',
        path: '/v1/sudo/requests',
        memberSince: 12,
    }),
    defineOp({
        operation: 'sudo-answer',
        method: 'POST',
        path: `/v1/sudo/requests/${ID_TEXT}/answer`,
        memberSince: 12,
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: sudoApprovalAnswerSchema,
    }),

    // --- Terminals (per-actor & per-project isolated natively in daemon) ---
    defineOp({
        operation: 'terminal-list',
        method: 'GET',
        path: '/v1/terminals',
        query: { projectId: id },
    }),
    defineOp({
        operation: 'terminal-create',
        method: 'POST',
        path: '/v1/terminals',
        bodySchema: z
            .strictObject({
                projectId: z.string().refine(id),
                ...at$,
                path: z.string().refine(relativePath).optional(),
                cols: z.number(),
                rows: z.number(),
            })
            .refine(value => isTerminalSize(value.cols, value.rows)),
    }),
    defineOp({ operation: 'terminal-close', method: 'DELETE', path: `/v1/terminals/${ID_TEXT}` }),
    defineOp({
        operation: 'terminal-stream',
        method: 'GET',
        transport: 'websocket',
        path: `/v1/terminals/${ID_TEXT}/stream`,
        body: 'bytes',
    }),
    defineOp({
        operation: BROWSER_TUNNEL_OPERATION,
        method: 'GET',
        transport: 'websocket',
        path: BROWSER_TUNNEL_PATH,
        ownerOnly: true,
        desktopOnly: true,
        body: 'bytes',
    }),
    defineOp({
        operation: REMOTE_BROWSER_CONTROL_OPERATION,
        method: 'GET',
        transport: 'websocket',
        path: REMOTE_BROWSER_CONTROL_PATH,
        ownerOnly: true,
        desktopOnly: true,
        body: 'bytes',
    }),
    defineOp({
        operation: SSH_RELAY_OPERATION,
        method: 'GET',
        transport: 'websocket',
        path: SSH_RELAY_PATH,
        ownerOnly: true,
        desktopOnly: true,
        body: 'bytes',
    }),

    // --- Local Git writes ---
    defineOp({
        operation: 'git-viewed-set',
        method: 'POST',
        path: `${P}/git/viewed`,
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({
            ...at$,
            scope: z.string().refine(scope),
            path: named$,
            revision: z.string().min(1).max(200).refine(text(200)),
        }),
    }),
    defineOp({
        operation: 'git-viewed-clear',
        method: 'DELETE',
        path: `${P}/git/viewed`,
        query: { ...at, scope, path: namedPath },
        required: ['folderId', 'path'],
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'git-commit',
        method: 'POST',
        path: `${P}/git/commit`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.strictObject({
            ...at$,
            paths: z.array(named$).max(MAX_GIT_COMMIT_PATHS),
            message: z.string().max(MAX_GIT_MESSAGE_CHARS),
            conclude: z.literal(true).optional(),
        }),
    }),
    defineOp({
        operation: 'git-discard',
        method: 'POST',
        path: `${P}/git/discard`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.strictObject({ ...at$, paths: z.array(named$).max(MAX_GIT_DISCARD_PATHS) }),
    }),
    defineOp({
        operation: 'git-init',
        method: 'POST',
        path: `${P}/git/init`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.strictObject(at$),
    }),
    defineOp({
        operation: 'git-switch',
        method: 'POST',
        path: `${P}/git/switch`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.strictObject({
            ...at$,
            branch: branch$,
            dirtyPolicy: z.enum(['leave', 'carry']).optional(),
            create: start$.optional(),
        }),
    }),
    defineOp({
        operation: 'git-branch-create',
        method: 'POST',
        path: `${P}/git/branch-create`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.strictObject({ ...at$, branch: branch$, create: start$ }),
    }),
    defineOp({
        operation: 'git-branch-delete',
        method: 'POST',
        path: `${P}/git/branch-delete`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.discriminatedUnion('action', [
            z.strictObject({
                ...at$,
                action: z.literal('preview'),
                branch: branch$,
                remote: z.literal(true).optional(),
            }),
            z.strictObject({
                ...at$,
                action: z.literal('delete'),
                branch: branch$,
                localCommit: commit$.optional(),
                originCommit: commit$.optional(),
                localUnmerged: z.literal(true).optional(),
                originUnmerged: z.literal(true).optional(),
                switchTo: branch$.optional(),
            }),
        ]),
        isOwnerOnlyBody: isOwnerOnlyGitBranchDeleteValue,
        failClosedOnMalformedOwnerCheck: true,
    }),
    defineOp({
        operation: 'git-stash',
        method: 'POST',
        path: `${P}/git/stash`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.discriminatedUnion('action', [
            z.strictObject({ ...at$, action: z.literal('list') }),
            z.strictObject({ ...at$, action: z.literal('file'), branch: branch$, oid: oid$, path: named$ }),
            z.strictObject({
                ...at$,
                action: z.enum(['diff', 'files', 'restore', 'delete']),
                branch: branch$,
                oid: oid$,
            }),
        ]),
    }),

    defineOp({
        operation: 'git-stash-save',
        method: 'POST',
        path: `${P}/git/stash-save`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.strictObject({ ...at$, branch: branch$, commit: oid$ }),
    }),
    defineOp({
        operation: 'git-stash-save-selected',
        method: 'POST',
        path: `${P}/git/stash-save-selected`,
        deadlineMs: GIT_WRITE_DEADLINE_MS,
        bodySchema: z.strictObject({
            ...at$,
            branch: branch$,
            commit: oid$,
            paths: z.array(named$).min(1).max(MAX_GIT_COMMIT_PATHS),
        }),
    }),

    // --- Native worktree removal options & status ---
    defineOp({
        operation: 'worktree-removal-options',
        method: 'GET',
        path: `${P}/worktree-removal-options`,
        query: { folderId: id, workspaceId: id, tidy: value => value === 'true' },
        required: ['folderId', 'workspaceId'],
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'worktree-removal-operation',
        method: 'GET',
        path: `${P}/worktree-removal-operations/${ID_TEXT}`,
    }),

    // --- Owner-only Settings & machine management routes (blocked for granted members at both tunnel endpoints) ---
    defineOp({ operation: 'agent-isolation-get', method: 'GET', path: '/v1/agent-isolation', ownerOnly: true }),
    defineOp({
        operation: 'agent-isolation-set',
        method: 'POST',
        path: '/v1/agent-isolation',
        ownerOnly: true,
        bodySchema: agentIsolationPolicySchema,
    }),
    defineOp({
        operation: 'agent-sign-in-terminal',
        method: 'POST',
        path: `/v1/agents/${ID_TEXT}/sign-in-terminal`,
        ownerOnly: true,
        bodySchema: z
            .strictObject({ cols: z.number(), rows: z.number() })
            .refine(value => isTerminalSize(value.cols, value.rows)),
    }),
    defineOp({ operation: 'power-get', method: 'GET', path: '/v1/power', ownerOnly: true }),
    defineOp({
        operation: 'power-set',
        method: 'POST',
        path: '/v1/power',
        ownerOnly: true,
        bodySchema: z.strictObject({ sleepMode: z.enum(SLEEP_MODES) }),
    }),
    defineOp({ operation: 'archive-retention-get', method: 'GET', path: '/v1/archive-retention', ownerOnly: true }),
    defineOp({
        operation: 'archive-retention-set',
        method: 'POST',
        path: '/v1/archive-retention',
        ownerOnly: true,
        bodySchema: z.strictObject({ value: archiveRetentionSchema }),
    }),
    defineOp({
        operation: 'archive-retention-preview',
        method: 'GET',
        path: '/v1/archive-retention/preview',
        query: { value: candidate => parseArchiveRetention(candidate) !== undefined },
        required: ['value'],
        ownerOnly: true,
    }),
    defineOp({ operation: 'usage-get', method: 'GET', path: '/v1/usage/counts', ownerOnly: true }),
    defineOp({ operation: 'database-get', method: 'GET', path: '/v1/database', ownerOnly: true }),
    defineOp({
        operation: 'database-compact',
        method: 'POST',
        path: '/v1/database/compact',
        ownerOnly: true,
        deadlineMs: COMMAND_DEADLINE_MS,
        bodySchema: z.strictObject({}),
    }),
    defineOp({ operation: 'git-auto-sync-get', method: 'GET', path: '/v1/git-auto-sync', memberSince: 6 }),
    defineOp({
        operation: 'git-auto-sync-set',
        method: 'POST',
        path: '/v1/git-auto-sync',
        ownerOnly: true,
        bodySchema: z.strictObject({ enabled: z.boolean(), migrate: z.boolean().optional() }),
    }),
    defineOp({ operation: 'git-smart-mode-get', method: 'GET', path: '/v1/git-smart-mode', memberSince: 6 }),
    defineOp({
        operation: 'git-smart-mode-set',
        method: 'POST',
        path: '/v1/git-smart-mode',
        ownerOnly: true,
        bodySchema: gitSmartModeUpdateSchema,
    }),
    defineOp({ operation: 'worktree-cleanup-get', method: 'GET', path: '/v1/worktree-cleanup', ownerOnly: true }),
    defineOp({
        operation: 'worktree-cleanup-set',
        method: 'POST',
        path: '/v1/worktree-cleanup',
        ownerOnly: true,
        bodySchema: worktreeCleanupUpdateSchema,
    }),
    defineOp({
        operation: 'server-update-get',
        method: 'GET',
        path: '/v1/server-update',
        query: { status: boolFlag },
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'server-update-apply',
        method: 'POST',
        path: '/v1/server-update',
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({ version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
    }),
    defineOp({ operation: 'server-auto-update-get', method: 'GET', path: '/v1/server-auto-update', ownerOnly: true }),
    defineOp({
        operation: 'server-auto-update-set',
        method: 'POST',
        path: '/v1/server-auto-update',
        ownerOnly: true,
        bodySchema: z.strictObject({ enabled: z.boolean() }),
    }),
    defineOp({
        operation: 'server-release-channel-get',
        method: 'GET',
        path: '/v1/server-release-channel',
        ownerOnly: true,
    }),
    defineOp({
        operation: 'server-release-channel-set',
        method: 'POST',
        path: '/v1/server-release-channel',
        ownerOnly: true,
        bodySchema: z.strictObject({ channel: z.enum(RELEASE_CHANNELS) }),
    }),
    defineOp({
        operation: 'pull-request-attribution-get',
        method: 'GET',
        path: '/v1/pull-request-attribution',
        memberSince: 6,
    }),
    defineOp({
        operation: 'pull-request-attribution-set',
        method: 'POST',
        path: '/v1/pull-request-attribution',
        ownerOnly: true,
        bodySchema: z.strictObject({ enabled: z.boolean(), migrate: z.boolean().optional() }),
    }),
    defineOp({ operation: 'github-get', method: 'GET', path: '/v1/github', ownerOnly: true }),
    defineOp({
        operation: 'github-install',
        method: 'POST',
        path: '/v1/github/install',
        ownerOnly: true,
        bodySchema: z.strictObject({ tool: z.enum(GITHUB_TOOL_IDS) }),
    }),
    defineOp({
        operation: 'github-sign-in',
        method: 'POST',
        path: '/v1/github/sign-in',
        ownerOnly: true,
        bodySchema: z.strictObject({}),
    }),
    defineOp({
        operation: 'github-sign-in-cancel',
        method: 'POST',
        path: '/v1/github/sign-in/cancel',
        ownerOnly: true,
        bodySchema: z.strictObject({}),
    }),
    defineOp({ operation: 'github-app-get', method: 'GET', path: '/v1/github/app', ownerOnly: true }),
    defineOp({
        operation: 'github-app-authorize',
        method: 'POST',
        path: '/v1/github/app/authorize',
        ownerOnly: true,
        bodySchema: z.strictObject({}),
    }),
    defineOp({
        operation: 'github-app-authorize-cancel',
        method: 'POST',
        path: '/v1/github/app/authorize/cancel',
        ownerOnly: true,
        bodySchema: z.strictObject({}),
    }),
    defineOp({
        operation: 'github-app-disconnect',
        method: 'POST',
        path: '/v1/github/app/disconnect',
        ownerOnly: true,
        bodySchema: z.strictObject({}),
    }),
    defineOp({ operation: 'gitlab-get', method: 'GET', path: '/v1/gitlab', ownerOnly: true }),
    defineOp({
        operation: 'gitlab-install',
        method: 'POST',
        path: '/v1/gitlab/install',
        ownerOnly: true,
        bodySchema: z.strictObject({}),
    }),
    defineOp({
        operation: 'gitlab-sign-in',
        method: 'POST',
        path: '/v1/gitlab/sign-in',
        ownerOnly: true,
        bodySchema: z.strictObject({ host: z.string().min(1).max(255) }),
    }),
    defineOp({
        operation: 'gitlab-sign-in-cancel',
        method: 'POST',
        path: '/v1/gitlab/sign-in/cancel',
        ownerOnly: true,
        bodySchema: z.strictObject({}),
    }),
    defineOp({
        operation: 'gitlab-hosts-add',
        method: 'POST',
        path: '/v1/gitlab/hosts',
        ownerOnly: true,
        bodySchema: z.strictObject({ host: z.string().min(1).max(255) }),
    }),
    defineOp({
        operation: 'gitlab-hosts-remove',
        method: 'DELETE',
        path: '/v1/gitlab/hosts',
        query: { host: text(255) },
        required: ['host'],
        ownerOnly: true,
    }),
    defineOp({ operation: 'git-identity-get', method: 'GET', path: '/v1/git-identity', ownerOnly: true }),
    defineOp({
        operation: 'git-identity-set',
        method: 'POST',
        path: '/v1/git-identity',
        ownerOnly: true,
        bodySchema: z.strictObject({ name: z.string().max(200), email: z.string().max(320) }),
    }),
    defineOp({
        operation: 'tools-get',
        method: 'GET',
        path: '/v1/tools',
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
    }),
    defineOp({
        operation: 'tools-install',
        method: 'POST',
        path: '/v1/tools/install',
        ownerOnly: true,
        bodySchema: z.strictObject({ tool: z.enum(DEVICE_TOOL_IDS), licenseAccepted: z.literal(true).optional() }),
    }),
    defineOp({
        operation: 'tools-ignore',
        method: 'POST',
        path: '/v1/tools/ignore',
        ownerOnly: true,
        bodySchema: z.strictObject({ tool: z.enum(DEVICE_TOOL_IDS), ignored: z.boolean() }),
    }),
    defineOp({
        operation: 'ssh-key-get',
        method: 'GET',
        path: '/v1/ssh-key',
        query: { type: text(16) },
        ownerOnly: true,
    }),
    defineOp({
        operation: 'ssh-key-create',
        method: 'POST',
        path: '/v1/ssh-key',
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({ type: z.enum(SSH_KEY_TYPES).optional() }),
    }),
    defineOp({
        operation: 'ssh-key-rotate',
        method: 'POST',
        path: '/v1/ssh-key/rotate',
        ownerOnly: true,
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: sshKeyRotationSchema,
    }),
    defineOp({
        operation: 'mcp-list',
        method: 'GET',
        path: '/v1/mcp',
        query: { projectId: id },
    }),
    defineOp({
        operation: 'mcp-provider-config',
        method: 'POST',
        path: '/v1/mcp/provider-config',
        ownerOnly: true,
        bodySchema: z.strictObject({
            providerId: z.string().min(1).max(64),
            projectId: z.string().refine(id).optional(),
            folderId: z.string().refine(id).optional(),
        }),
    }),
    defineOp({
        operation: 'mcp-probe',
        method: 'POST',
        path: '/v1/mcp/probe',
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({
            id: z.string().min(1).max(200),
            projectId: z.string().refine(id).optional(),
        }),
    }),
    defineOp({
        operation: 'mcp-oauth-start',
        method: 'POST',
        path: '/v1/mcp/oauth/start',
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({
            id: z.string().min(1).max(200),
            projectId: z.string().refine(id).optional(),
            redirectUri: z.string().min(1).max(2000),
        }),
    }),
    defineOp({
        operation: 'mcp-oauth-finish',
        method: 'POST',
        path: '/v1/mcp/oauth/finish',
        deadlineMs: SLOW_DEADLINE_MS,
        bodySchema: z.strictObject({
            state: z.string().min(1).max(500),
            code: z.string().max(4000).optional(),
            error: z.string().max(500).optional(),
            errorDescription: z.string().max(2000).optional(),
            continueRunId: z.string().refine(id).optional(),
        }),
    }),
    defineOp({
        operation: 'mcp-oauth-sign-out',
        method: 'POST',
        path: '/v1/mcp/oauth/sign-out',
        bodySchema: z.strictObject({
            id: z.string().min(1).max(200),
            projectId: z.string().refine(id).optional(),
        }),
    }),
] as const;

/** Explicit native daemon tunnel surface. Adding a route requires policy review on both peers. */
export type BackendWorkspaceOperation = (typeof OPERATION_SPECS)[number]['operation'];

export interface BackendWorkspaceRoute {
    operation: BackendWorkspaceOperation;
    transport: BackendWorkspaceTransport;
    method: BackendWorkspaceMethod;
    /** Canonical relative native daemon target, never a destination URL. */
    target: string;
    /** True when only the machine owner (`access === 'owner'`) may execute this route through the tunnel. */
    ownerOnly?: boolean;
}

export const BACKEND_WORKSPACE_OPERATIONS: readonly BackendWorkspaceOperationSpec[] = OPERATION_SPECS;

const OPERATION_BY_NAME = new Map<BackendWorkspaceOperation, BackendWorkspaceOperationSpec>(
    BACKEND_WORKSPACE_OPERATIONS.map(spec => [spec.operation, spec])
);

export function getBackendWorkspaceOperation(operation: BackendWorkspaceOperation): BackendWorkspaceOperationSpec {
    const spec = OPERATION_BY_NAME.get(operation);
    if (!spec) throw new Error(`Unknown backend workspace operation: ${operation}`);
    return spec;
}

export const BACKEND_WORKSPACE_BASE_OPERATIONS = [
    'health',
    'snapshot',
    'events',
    'fs-list',
    'fs-read',
    'fs-write',
    'fs-watch',
] as const satisfies readonly BackendWorkspaceOperation[];

/** Operations advertised by this daemon tunnel worker, derived directly from the Operation Registry. */
export const BACKEND_WORKSPACE_LIVE_OPERATIONS = OPERATION_SPECS.map(
    spec => spec.operation
) as unknown as readonly BackendWorkspaceOperation[];

export type BackendWorkspaceLiveOperation = BackendWorkspaceOperation;

export const isBackendWorkspaceLiveOperation = (value: unknown): value is BackendWorkspaceLiveOperation =>
    typeof value === 'string' && OPERATION_BY_NAME.has(value as BackendWorkspaceOperation);

export function negotiateBackendWorkspaceOperations(offered: unknown): BackendWorkspaceLiveOperation[] {
    if (!Array.isArray(offered) || offered.length > 256) return [...BACKEND_WORKSPACE_BASE_OPERATIONS];
    return BACKEND_WORKSPACE_LIVE_OPERATIONS.filter(op => offered.includes(op));
}

export function backendWorkspaceBody(operation: BackendWorkspaceOperation): BackendWorkspaceBody {
    return getBackendWorkspaceOperation(operation).body;
}

export function isBackendWorkspaceSpaceFolderOperation(operation: BackendWorkspaceOperation): boolean {
    return (
        operation === 'space-folders-discover' ||
        operation === 'space-folders-attach' ||
        operation === 'space-folders-place' ||
        operation === 'space-folder-reset'
    );
}

export function backendWorkspaceMaxBodyBytes(operation: BackendWorkspaceOperation): number {
    return getBackendWorkspaceOperation(operation).maxBodyBytes;
}

/** How long the worker waits for the native answer of an operation to start. */
export const backendWorkspaceDeadlineMs = (operation: BackendWorkspaceOperation): number =>
    getBackendWorkspaceOperation(operation).deadlineMs;

/**
 * Shared backend/worker boundary. Rejects unknown routes, methods, query keys, traversal segments,
 * and transport mismatches fail-closed.
 */
export function classifyBackendWorkspaceRoute(
    method: unknown,
    target: unknown,
    transport: unknown
): BackendWorkspaceRoute | null {
    if (typeof method !== 'string' || typeof target !== 'string' || target.length > 4096) return null;
    if (!target.startsWith('/v1/') || /[\\#\s]/.test(target) || target.includes('//')) return null;
    const [path, query = ''] = target.split('?');
    if (!path || target.split('?').length > 2 || /%|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return null;
    const spec = BACKEND_WORKSPACE_OPERATIONS.find(
        entry => entry.method === method && entry.paths.some(pattern => pattern.test(path))
    );
    if (!spec || spec.transport !== transport) return null;
    const params = queryOf(query, path, spec.query);
    if (!params || spec.required.some(key => !params.has(key))) return null;
    if (spec.validateQuery && !spec.validateQuery(params)) return null;
    return {
        operation: spec.operation,
        transport: spec.transport,
        method: spec.method,
        target,
        ...(spec.ownerOnly && { ownerOnly: true }),
    };
}

/** The contract revision a device needs to take this request from a member; `0` when every device does, or none. */
export function memberRequestRevision(method: string, target: string): number {
    const route = classifyBackendWorkspaceHttpRoute(method, target);
    return route ? getBackendWorkspaceOperation(route.operation).memberSince : 0;
}

/** Classifies an HTTP or SSE request against the Operation Registry without duplicating transport fallback logic. */
export function classifyBackendWorkspaceHttpRoute(method: unknown, target: unknown): BackendWorkspaceRoute | null {
    return (
        classifyBackendWorkspaceRoute(method, target, 'http') ?? classifyBackendWorkspaceRoute(method, target, 'sse')
    );
}

/** True when the canonical `POST /v1/commands` body requires machine owner authority (`actor.owner === true`). */
export function isOwnerOnlyWorkspaceCommand(raw: string): boolean {
    try {
        return isOwnerOnlyWorkspaceCommandValue(JSON.parse(raw));
    } catch {
        return false;
    }
}

/** True when the canonical JSON body requires machine owner authority (`actor.owner === true`). */
export function isOwnerOnlyWorkspaceMutation(operation: BackendWorkspaceOperation, raw: string): boolean {
    const spec = getBackendWorkspaceOperation(operation);
    if (!spec.isOwnerOnlyBody) return false;
    try {
        return spec.isOwnerOnlyBody(JSON.parse(raw));
    } catch {
        return spec.failClosedOnMalformedOwnerCheck;
    }
}

export type BackendWorkspaceJsonBodyValidation =
    | { ok: true; canonical: string }
    | { ok: false; reason: 'invalid' | 'owner_only' | 'local_only'; message?: string; requestId?: string };

const utf8Encoder = new TextEncoder();

function extractCommandRequestId(value: unknown): string | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const candidate = (value as { requestId?: unknown }).requestId;
    return typeof candidate === 'string' && candidate.length >= 1 && candidate.length <= 100 ? candidate : undefined;
}

type ParsedBodyOutcome =
    | { ok: true; data: unknown }
    | { ok: false; reason: 'invalid' | 'local_only'; message?: string; requestId?: string };

function parseJsonBodyValue(spec: BackendWorkspaceOperationSpec, raw: string): ParsedBodyOutcome {
    if (!spec.bodySchema || raw.length > spec.maxBodyBytes || utf8Encoder.encode(raw).byteLength > spec.maxBodyBytes)
        return { ok: false, reason: 'invalid' };
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        return { ok: false, reason: 'invalid' };
    }
    if (spec.operation === 'workspace-command') {
        const requestId = extractCommandRequestId(value);
        const type = (value as { type?: unknown } | null)?.type;
        if (typeof type === 'string' && Object.hasOwn(BACKEND_WORKSPACE_COMMAND_POLICY, type)) {
            const policy = BACKEND_WORKSPACE_COMMAND_POLICY[type as CommandType];
            if (policy.access === 'local-only') {
                return { ok: false, reason: 'local_only', message: policy.reason, requestId };
            }
        }
        const option = commandSchema.options.find(candidate => candidate.shape.type.value === type);
        if (!option?.strict().safeParse(value).success) return { ok: false, reason: 'invalid', requestId };
        const parsed = spec.bodySchema.safeParse(value);
        return parsed.success ? { ok: true, data: parsed.data } : { ok: false, reason: 'invalid', requestId };
    }
    const parsed = spec.bodySchema.safeParse(value);
    return parsed.success ? { ok: true, data: parsed.data } : { ok: false, reason: 'invalid' };
}

/**
 * Validates a JSON tunnel body once against the Operation Registry schema and evaluates
 * any body-level owner-only predicate on the parsed canonical object without double parsing.
 */
export function validateBackendWorkspaceJsonBody(
    operation: BackendWorkspaceOperation,
    raw: string,
    owner: boolean
): BackendWorkspaceJsonBodyValidation {
    const spec = getBackendWorkspaceOperation(operation);
    const parsed = parseJsonBodyValue(spec, raw);
    if (!parsed.ok) return parsed;
    if (!owner && spec.isOwnerOnlyBody?.(parsed.data)) {
        const requestId = operation === 'workspace-command' ? extractCommandRequestId(parsed.data) : undefined;
        return {
            ok: false,
            reason: 'owner_only',
            message: 'Only the machine owner can run this command',
            ...(requestId !== undefined && { requestId }),
        };
    }
    return { ok: true, canonical: JSON.stringify(parsed.data) };
}

/** Canonical JSON validation checked on both backend and worker for tunnel mutations. */
export function parseBackendWorkspaceBody(operation: BackendWorkspaceOperation, raw: string): string | null {
    const spec = getBackendWorkspaceOperation(operation);
    const parsed = parseJsonBodyValue(spec, raw);
    return parsed.ok ? JSON.stringify(parsed.data) : null;
}
