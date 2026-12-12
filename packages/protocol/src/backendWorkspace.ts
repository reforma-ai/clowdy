import { z } from 'zod';

import { MAX_ATTACHMENT_BYTES } from './api';
import { commandSchema } from './commands';
import { MAX_FS_QUERY_LENGTH } from './fs';
import { MAX_GIT_COMMIT_PATHS, MAX_GIT_DISCARD_PATHS, MAX_GIT_MESSAGE_CHARS, parseGitScope } from './git';
import { isTerminalSize } from './terminals';

import type { Chat, ChatWorkspace, ProjectFolder } from './domain';

/** Explicit native daemon tunnel surface. Adding a route requires policy review on both peers. */
export type BackendWorkspaceOperation =
    | 'workspace-command'
    | 'projects-info'
    | 'chat-workspace'
    | 'agent-inventory'
    | 'agent-models'
    | 'skills-list'
    | 'health'
    | 'snapshot'
    | 'events'
    | 'interactive'
    | 'fs-list'
    | 'fs-read'
    | 'fs-write'
    | 'fs-watch'
    | 'fs-watch-socket'
    | 'fs-find'
    | 'fs-search'
    | 'fs-folder'
    | 'fs-move'
    | 'fs-copy'
    | 'fs-delete'
    | 'path-resolve'
    | 'project-snapshot'
    | 'project-worktrees'
    | 'project-docs'
    | 'project-files'
    | 'project-icon'
    | 'project-workflow-runs'
    | 'workflow-run'
    | 'chat-items'
    | 'run-items'
    | 'run-item-image'
    | 'run-prompt-suggestion'
    | 'project-attachments-upload'
    | 'project-attachment-read'
    | 'project-attachment-delete'
    | 'task-attachments-upload'
    | 'task-attachment-read'
    | 'annotation-draft-state-get'
    | 'annotation-draft-state-put'
    | 'annotation-drafts-get'
    | 'annotation-drafts-delete'
    | 'annotation-capture-pin-get'
    | 'annotation-capture-pin-put'
    | 'annotation-capture-pin-delete'
    | 'annotation-image-upload'
    | 'annotation-image-read'
    | 'annotation-image-delete'
    | 'task-detail'
    | 'task-comments'
    | 'archived-tasks'
    | 'git-folder'
    | 'git-head'
    | 'git-status'
    | 'git-changes'
    | 'git-branches'
    | 'git-file'
    | 'git-viewed'
    | 'git-viewed-set'
    | 'git-viewed-clear'
    | 'git-pull-request'
    | 'git-pull-requests'
    | 'git-pull-requests-archive'
    | 'git-commit'
    | 'git-discard'
    | 'git-init'
    | 'git-switch'
    | 'git-branch-create'
    | 'git-branch-delete'
    | 'git-stash'
    | 'git-github-access-get'
    | 'git-github-access-set'
    | 'git-publish'
    | 'git-sync'
    | 'git-remote'
    | 'git-pull-request-create'
    | 'git-message'
    | 'git-clone-target'
    | 'git-clone'
    | 'server-list'
    | 'server-start'
    | 'server-stop'
    | 'terminal-list'
    | 'terminal-create'
    | 'terminal-close'
    | 'terminal-stream'
    | 'worktree-removal-options'
    | 'worktree-removal-operation';

export type BackendWorkspaceTransport = 'http' | 'sse' | 'websocket';
export type BackendWorkspaceMethod = 'GET' | 'PUT' | 'POST' | 'DELETE';

export interface BackendWorkspaceRoute {
    operation: BackendWorkspaceOperation;
    transport: BackendWorkspaceTransport;
    method: BackendWorkspaceMethod;
    /** Canonical relative native daemon target, never a destination URL. */
    target: string;
    /** True when only the machine owner (`access === 'owner'`) may execute this route through the tunnel. */
    ownerOnly?: boolean;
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

/** Operations advertised by this daemon tunnel worker. */
export const BACKEND_WORKSPACE_LIVE_OPERATIONS = [
    ...BACKEND_WORKSPACE_BASE_OPERATIONS,
    'interactive',
    'fs-watch-socket',
    'workspace-command',
    'projects-info',
    'chat-workspace',
    'agent-inventory',
    'agent-models',
    'skills-list',
    'fs-find',
    'fs-search',
    'fs-folder',
    'fs-move',
    'fs-copy',
    'fs-delete',
    'path-resolve',
    'project-snapshot',
    'project-worktrees',
    'project-docs',
    'project-files',
    'project-icon',
    'project-workflow-runs',
    'workflow-run',
    'chat-items',
    'run-items',
    'run-item-image',
    'run-prompt-suggestion',
    'project-attachments-upload',
    'project-attachment-read',
    'project-attachment-delete',
    'task-attachments-upload',
    'task-attachment-read',
    'annotation-draft-state-get',
    'annotation-draft-state-put',
    'annotation-drafts-get',
    'annotation-drafts-delete',
    'annotation-capture-pin-get',
    'annotation-capture-pin-put',
    'annotation-capture-pin-delete',
    'annotation-image-upload',
    'annotation-image-read',
    'annotation-image-delete',
    'task-detail',
    'task-comments',
    'archived-tasks',
    'git-folder',
    'git-head',
    'git-status',
    'git-changes',
    'git-branches',
    'git-file',
    'git-viewed',
    'git-pull-request',
    'git-pull-requests',
    'git-pull-requests-archive',
    'git-github-access-get',
    'git-github-access-set',
    'git-publish',
    'git-sync',
    'git-remote',
    'git-pull-request-create',
    'git-message',
    'git-clone-target',
    'git-clone',
    'server-list',
    'server-start',
    'server-stop',
    'terminal-list',
    'terminal-create',
    'terminal-close',
    'terminal-stream',
    'git-viewed-set',
    'git-viewed-clear',
    'git-commit',
    'git-discard',
    'git-init',
    'git-switch',
    'git-branch-create',
    'git-branch-delete',
    'git-stash',
    'worktree-removal-options',
    'worktree-removal-operation',
] as const satisfies readonly BackendWorkspaceOperation[];

export type BackendWorkspaceLiveOperation = (typeof BACKEND_WORKSPACE_LIVE_OPERATIONS)[number];

export const isBackendWorkspaceLiveOperation = (value: unknown): value is BackendWorkspaceLiveOperation =>
    (BACKEND_WORKSPACE_LIVE_OPERATIONS as readonly unknown[]).includes(value);

export function negotiateBackendWorkspaceOperations(offered: unknown): BackendWorkspaceLiveOperation[] {
    if (!Array.isArray(offered) || offered.length > 256) return [...BACKEND_WORKSPACE_BASE_OPERATIONS];
    return BACKEND_WORKSPACE_LIVE_OPERATIONS.filter(op => offered.includes(op));
}

/** The largest file body a remote `fs-write` carries. */
export const MAX_BACKEND_WORKSPACE_WRITE_BYTES = 8 * 1024 * 1024;
/** The largest attachment/image upload carried over the tunnel (`MAX_ATTACHMENT_BYTES` + slack). */
export const MAX_BACKEND_TUNNEL_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES + 64 * 1024;
/** The largest JSON body of a remote file operation or command (`1 MiB`). */
export const MAX_BACKEND_WORKSPACE_JSON_BYTES = 1024 * 1024;
/** The most entries a remote move, copy or delete names, matching native daemon limits. */
export const MAX_BACKEND_WORKSPACE_BATCH = 10_000;

export type BackendWorkspaceBody = 'none' | 'bytes' | 'json';

const BYTE_BODIES = new Set<BackendWorkspaceOperation>([
    'fs-write',
    'terminal-stream',
    'interactive',
    'fs-watch-socket',
    'project-attachments-upload',
    'task-attachments-upload',
    'annotation-image-upload',
]);

const JSON_BODIES = [
    'workspace-command',
    'fs-folder',
    'fs-move',
    'fs-copy',
    'fs-delete',
    'fs-search',
    'terminal-create',
    'server-start',
    'server-stop',
    'annotation-draft-state-put',
    'git-viewed-set',
    'git-pull-requests-archive',
    'git-commit',
    'git-discard',
    'git-init',
    'git-switch',
    'git-branch-create',
    'git-branch-delete',
    'git-stash',
    'git-publish',
    'git-sync',
    'git-remote',
    'git-pull-request-create',
    'git-message',
    'git-github-access-set',
    'git-clone',
] as const;

export function backendWorkspaceBody(operation: BackendWorkspaceOperation): BackendWorkspaceBody {
    if (BYTE_BODIES.has(operation)) return 'bytes';
    return (JSON_BODIES as readonly string[]).includes(operation) ? 'json' : 'none';
}

export function backendWorkspaceMaxBodyBytes(operation: BackendWorkspaceOperation): number {
    if (
        operation === 'project-attachments-upload' ||
        operation === 'task-attachments-upload' ||
        operation === 'annotation-image-upload'
    )
        return MAX_BACKEND_TUNNEL_UPLOAD_BYTES;
    const kind = backendWorkspaceBody(operation);
    if (kind === 'json') return MAX_BACKEND_WORKSPACE_JSON_BYTES;
    if (kind === 'bytes') return MAX_BACKEND_WORKSPACE_WRITE_BYTES;
    return 0;
}

const SLOW = new Set<BackendWorkspaceOperation>([
    'server-start',
    'server-stop',
    'agent-models',
    'fs-search',
    'fs-find',
    'project-worktrees',
    'project-files',
    'project-docs',
    'git-folder',
    'git-head',
    'git-status',
    'git-changes',
    'git-branches',
    'git-file',
    'git-viewed',
    'git-viewed-set',
    'git-viewed-clear',
    'git-pull-request',
    'git-pull-requests',
    'git-pull-requests-archive',
    'worktree-removal-options',
]);

const GIT_WRITES = new Set<BackendWorkspaceOperation>([
    'git-commit',
    'git-discard',
    'git-init',
    'git-switch',
    'git-branch-create',
    'git-branch-delete',
    'git-stash',
    'git-publish',
    'git-sync',
    'git-remote',
    'git-pull-request-create',
    'git-message',
    'git-clone',
]);

const COMMAND_DEADLINE_MS = 330_000;

/** How long the worker waits for the native answer of an operation to start. */
export const backendWorkspaceDeadlineMs = (operation: BackendWorkspaceOperation): number =>
    operation === 'workspace-command'
        ? COMMAND_DEADLINE_MS
        : GIT_WRITES.has(operation)
          ? 130_000
          : SLOW.has(operation)
            ? 75_000
            : 10_000;

const ID_TEXT = '[A-Za-z0-9_-]{1,200}';
const ID = new RegExp(`^${ID_TEXT}$`);
const id = (value: string) => ID.test(value);

function relativePath(value: string): boolean {
    if (value === '') return true;
    if (value.length > 4096 || value.startsWith('/') || value.endsWith('/') || value.includes('\\')) return false;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
    if (/[\u0000-\u001f\u007f]/.test(value)) return false;
    return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}
const namedPath = (value: string) => value !== '' && relativePath(value);
const placePath = (value: string) => relativePath(value) && !/^~(?:\/|$)/.test(value) && !value.includes(':');
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
const text = (max: number) => (value: string) => value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
function absolutePath(value: string): boolean {
    if (value.length > 4096 || !text(4096)(value)) return false;
    const rest = /^[A-Za-z]:[\\/]/.test(value) ? value.slice(3) : value.startsWith('/') ? value.slice(1) : null;
    return rest !== null && rest.split(/[\\/]/).every(segment => segment !== '.' && segment !== '..');
}
const digits = (max: number) => (value: string) =>
    new RegExp(`^\\d{1,${max}}$`).test(value) && Number.isSafeInteger(Number(value));
const cursor = digits(16);
const token = (value: string) => /^[A-Za-z0-9:._-]{1,256}$/.test(value);
const hash = (value: string) => /^[0-9a-f]{7,64}$/i.test(value);
const scope = (value: string) => value.length <= 200 && parseGitScope(value) !== undefined;
const boolFlag = (value: string) => value === '1';

type Checks = Record<string, (value: string) => boolean>;
function queryOf(query: string, allowed: Checks): Map<string, string> | null {
    const params = new Map<string, string>();
    for (const [key, value] of new URLSearchParams(query)) {
        const check = Object.hasOwn(allowed, key) ? allowed[key] : undefined;
        if (!check || params.has(key) || !check(value)) return null;
        params.set(key, value);
    }
    return params;
}

interface Shape {
    operation: BackendWorkspaceOperation;
    method: BackendWorkspaceMethod;
    transport: BackendWorkspaceTransport;
    path: RegExp;
    query?: Checks;
    required?: string[];
    ownerOnly?: boolean;
}

const P = `/v1/projects/${ID_TEXT}`;
const at = { folderId: id, workspaceId: id };
const place = { checks: at, required: ['folderId'] };
const shape = (
    operation: BackendWorkspaceOperation,
    method: BackendWorkspaceMethod,
    path: string,
    query: Checks = {},
    required: string[] = [],
    transport: BackendWorkspaceTransport = 'http',
    ownerOnly = false
): Shape => ({
    operation,
    method,
    transport,
    path: new RegExp(`^${path}$`),
    query,
    required,
    ownerOnly,
});

const SHAPES: Shape[] = [
    shape('workspace-command', 'POST', '/v1/commands'),
    shape('projects-info', 'GET', '/v1/projects/info', { project: id }),
    shape('chat-workspace', 'GET', `/v1/chats/${ID_TEXT}/workspace`),
    shape('agent-inventory', 'GET', '/v1/agents'),
    shape('agent-models', 'GET', `/v1/agents/${ID_TEXT}/models`, { probe: boolFlag }),
    shape('skills-list', 'GET', '/v1/skills', { projectId: id }),
    shape('health', 'GET', '/v1/health'),
    shape('snapshot', 'GET', '/v1/snapshot'),
    shape('events', 'GET', '/v1/events', { cursor, projectId: id }, [], 'sse'),
    shape('interactive', 'GET', '/v1/interactive', { protocol: digits(4) }, [], 'websocket'),

    shape('fs-list', 'GET', `${P}/fs/list`, { ...at, path: relativePath, depth: digits(3) }, place.required),
    shape('fs-read', 'GET', `${P}/fs/file`, { ...at, path: namedPath }, ['folderId', 'path']),
    shape('fs-write', 'PUT', `${P}/fs/file`, { ...at, path: namedPath }, ['folderId', 'path']),
    shape('fs-watch', 'GET', `${P}/fs/watch`, place.checks, place.required, 'sse'),
    shape('fs-watch-socket', 'GET', `${P}/fs/watch-socket`, place.checks, place.required, 'websocket'),
    shape('fs-find', 'GET', `${P}/fs/find`, { ...at, query: text(MAX_FS_QUERY_LENGTH) }, place.required),
    shape('fs-search', 'POST', `${P}/fs/search`),
    shape('fs-folder', 'POST', `${P}/fs/folder`),
    shape('fs-move', 'POST', `${P}/fs/move`),
    shape('fs-copy', 'POST', `${P}/fs/copy`),
    shape('fs-delete', 'POST', `${P}/fs/delete`),
    shape('path-resolve', 'GET', `${P}/path/resolve`, { ...at, path: placePath }, ['folderId', 'path']),

    shape('project-snapshot', 'GET', `${P}/snapshot`),
    shape('project-worktrees', 'GET', `${P}/worktrees`, {
        fresh: boolFlag,
        folderId: id,
        path: absolutePath,
        workspaceId: id,
    }),
    shape('project-docs', 'GET', `${P}/docs`, { workspaceId: id }),
    shape('project-files', 'GET', `${P}/files`, {
        workspaceId: id,
        query: text(MAX_FS_QUERY_LENGTH),
        limit: digits(3),
    }),
    shape('project-icon', 'GET', `${P}/icon`),
    shape('project-workflow-runs', 'GET', `${P}/workflow-runs`, {
        chatId: id,
        limit: digits(3),
        cursor: token,
    }),
    shape('workflow-run', 'GET', `/v1/workflow-runs/${ID_TEXT}`, { limit: digits(3), cursor: token }),
    shape('chat-items', 'GET', `/v1/chats/${ID_TEXT}/items`, { after: cursor }),
    shape('run-items', 'GET', `/v1/runs/${ID_TEXT}/items`, {
        history: value => value === 'page' || value === 'changes',
        after: cursor,
        before: cursor,
        cursor: token,
    }),
    shape('run-item-image', 'GET', `/v1/runs/${ID_TEXT}/items/${ID_TEXT}/images/${ID_TEXT}`),
    shape('run-prompt-suggestion', 'GET', `/v1/runs/${ID_TEXT}/prompt-suggestion`),

    shape('project-attachments-upload', 'POST', `${P}/attachments`, { name: text(255) }),
    shape('project-attachment-read', 'GET', `${P}/attachments/${ID_TEXT}`),
    shape('project-attachment-delete', 'DELETE', `${P}/attachments/${ID_TEXT}`),
    shape('task-attachments-upload', 'POST', `/v1/tasks/${ID_TEXT}/attachments`, { name: text(255) }),
    shape('task-attachment-read', 'GET', `/v1/tasks/${ID_TEXT}/attachments/${ID_TEXT}`),

    shape('annotation-draft-state-get', 'GET', `${P}/annotation-draft-state`, { draftId: id }),
    shape('annotation-draft-state-put', 'PUT', `${P}/annotation-draft-state`, { draftId: id }),
    shape('annotation-drafts-get', 'GET', `${P}/annotation-drafts`, { draftId: id }),
    shape('annotation-drafts-delete', 'DELETE', `${P}/annotation-drafts`, { draftId: id }),
    shape('annotation-capture-pin-get', 'GET', `${P}/annotation-capture-pins/${ID_TEXT}`, {
        draftId: id,
        status: boolFlag,
    }),
    shape('annotation-capture-pin-put', 'PUT', `${P}/annotation-capture-pins/${ID_TEXT}`, { draftId: id }),
    shape('annotation-capture-pin-delete', 'DELETE', `${P}/annotation-capture-pins/${ID_TEXT}`, {
        draftId: id,
        onlyEmpty: boolFlag,
        discard: boolFlag,
    }),
    shape('annotation-image-upload', 'POST', `${P}/annotation-images`, {
        draftId: id,
        name: text(255),
        pinId: id,
    }),
    shape('annotation-image-read', 'GET', `${P}/annotation-images/${ID_TEXT}`, { draftId: id }),
    shape('annotation-image-delete', 'DELETE', `${P}/annotation-images/${ID_TEXT}`, { draftId: id }),

    shape('task-detail', 'GET', `/v1/tasks/${ID_TEXT}/detail`),
    shape('task-detail', 'GET', `${P}/tasks/${ID_TEXT}/detail`),
    shape('task-comments', 'GET', `/v1/tasks/${ID_TEXT}/comments`, { limit: digits(3), cursor: token }),
    shape('archived-tasks', 'GET', `${P}/archived-tasks`, { limit: digits(3), cursor: token }),

    // Local Git operations (accessible to both machine owner and granted member).
    shape('git-folder', 'GET', `${P}/git`, { folderId: id }),
    shape('git-head', 'GET', `${P}/git/head`, place.checks, place.required),
    shape('git-status', 'GET', `${P}/git/status`, place.checks, place.required),
    shape('git-changes', 'GET', `${P}/git/changes`, { ...at, scope }, place.required),
    shape('git-branches', 'GET', `${P}/git/branches`, place.checks, place.required),
    shape('git-file', 'GET', `${P}/git/file`, { ...at, scope, path: namedPath, oldPath: namedPath, from: hash }, [
        'folderId',
        'path',
    ]),
    shape('git-viewed', 'GET', `${P}/git/viewed`, { ...at, scope }, place.required),
    shape('git-viewed-set', 'POST', `${P}/git/viewed`),
    shape('git-viewed-clear', 'DELETE', `${P}/git/viewed`, { ...at, scope, path: namedPath }, ['folderId', 'path']),
    shape('git-pull-request', 'GET', `${P}/git/pull-request`, { folderId: id, branch: text(250) }, [
        'folderId',
        'branch',
    ]),
    shape('git-pull-requests', 'GET', `${P}/git/pull-requests`),
    shape('git-pull-requests-archive', 'POST', `${P}/git/pull-requests/archive`),
    shape('git-commit', 'POST', `${P}/git/commit`),
    shape('git-discard', 'POST', `${P}/git/discard`),
    shape('git-init', 'POST', `${P}/git/init`),
    shape('git-switch', 'POST', `${P}/git/switch`),
    shape('git-branch-create', 'POST', `${P}/git/branch-create`),
    shape('git-branch-delete', 'POST', `${P}/git/branch-delete`),
    shape('git-stash', 'POST', `${P}/git/stash`),

    // Owner-only GitHub/remote Git operations (blocked for granted members at both tunnel endpoints).
    shape('git-github-access-get', 'GET', `${P}/git/github-access`, { folderId: id }, [], 'http', true),
    shape('git-github-access-set', 'POST', `${P}/git/github-access`, {}, [], 'http', true),
    shape('git-publish', 'POST', `${P}/git/publish`, {}, [], 'http', true),
    shape('git-sync', 'POST', `${P}/git/sync`, {}, [], 'sse', true),
    shape('git-remote', 'POST', `${P}/git/(?:fetch|pull|push|update|abort|merge)`, {}, [], 'http', true),
    shape('git-pull-request-create', 'POST', `${P}/git/pull-request/create`, {}, [], 'http', true),
    shape('git-message', 'POST', `${P}/git/message`, {}, [], 'http', true),
    shape('git-clone-target', 'GET', '/v1/git/clone-target', { url: text(2048), folder: text(255) }, [], 'http', true),
    shape('git-clone', 'POST', '/v1/git/clone', {}, [], 'sse', true),

    // Servers (per-actor isolated natively in daemon).
    shape('server-list', 'GET', '/v1/servers', { projectId: id, ...at }, ['projectId', 'folderId']),
    shape('server-start', 'POST', '/v1/servers/start'),
    shape('server-stop', 'POST', '/v1/servers/stop'),

    // Terminals (per-actor & per-project isolated natively in daemon).
    shape('terminal-list', 'GET', '/v1/terminals', { projectId: id }, ['projectId']),
    shape('terminal-create', 'POST', '/v1/terminals'),
    shape('terminal-close', 'DELETE', `/v1/terminals/${ID_TEXT}`),
    shape('terminal-stream', 'GET', `/v1/terminals/${ID_TEXT}/stream`, {}, [], 'websocket'),

    // Native worktree removal options & status.
    shape(
        'worktree-removal-options',
        'GET',
        `${P}/worktree-removal-options`,
        {
            folderId: id,
            workspaceId: id,
            tidy: value => value === 'true',
        },
        ['folderId', 'workspaceId']
    ),
    shape('worktree-removal-operation', 'GET', `${P}/worktree-removal-operations/${ID_TEXT}`),
];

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
    const row = SHAPES.find(s => s.method === method && s.path.test(path));
    if (!row || row.transport !== transport) return null;
    const params = queryOf(query, row.query ?? {});
    if (!params || row.required?.some(key => !params.has(key))) return null;
    if (row.operation === 'project-worktrees' && params.has('folderId') !== params.has('path')) return null;
    if (row.operation === 'project-worktrees' && params.has('workspaceId') && !params.has('path')) return null;
    return {
        operation: row.operation,
        transport: row.transport,
        method: row.method,
        target,
        ...(row.ownerOnly && { ownerOnly: true }),
    };
}

const at$ = { folderId: z.string().refine(id), workspaceId: z.string().refine(id).optional() };
const named$ = z.string().refine(namedPath);
const branch$ = z.string().min(1).max(250).refine(text(250));
const commit$ = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const oid$ = z.string().regex(/^[0-9a-f]{40}$/);
const start$ = z.strictObject({ start: z.enum(['current', 'default']) });
const pairs$ = z.array(z.strictObject({ from: named$, to: named$ })).max(MAX_BACKEND_WORKSPACE_BATCH);

export const BACKEND_WORKSPACE_COMMAND_TYPES = [
    'project.add',
    'project.update',
    'project.reorder',
    'workspace.open',
    'workspace.create',
    'workspace.remove',
    'workspace.setComparisonBase',
    'chat.create',
    'chat.rename',
    'chat.setMode',
    'chat.setModel',
    'chat.setArchived',
    'chat.delete',
    'chat.send',
    'chat.edit',
    'chat.fork',
    'chat.removeQueued',
    'chat.moveQueued',
    'chat.sendQueued',
    'task.create',
    'task.update',
    'task.delete',
    'task.archive',
    'task.unarchive',
    'task.comment.add',
    'task.comment.edit',
    'task.comment.delete',
    'run.cancel',
    'run.cancelQuestion',
    'run.setArchived',
    'run.stopAgents',
    'run.stopBackground',
    'run.answer',
    'run.decide',
] as const;

const workspaceCommand = commandSchema.refine(command => {
    if (!(BACKEND_WORKSPACE_COMMAND_TYPES as readonly string[]).includes(command.type)) return false;
    const value = command as unknown as Record<string, unknown>;
    return (
        ['backend', 'aiMember', 'assigneeUserId'].every(key => value[key] === undefined) &&
        !(command.type === 'chat.delete' && command.removeWorkspace) &&
        !(
            command.type === 'workspace.remove' &&
            ((command.chatDisposition && !command.expectedChatIds) || command.expectedOrigin)
        )
    );
});

/** True when the canonical `POST /v1/commands` body requires machine owner authority (`actor.owner === true`). */
export function isOwnerOnlyWorkspaceCommand(raw: string): boolean {
    try {
        const value = JSON.parse(raw) as { type?: unknown; decision?: unknown } | null;
        if (!value || typeof value !== 'object') return false;
        if (value.type === 'project.add' || value.type === 'project.reorder') return true;
        if (value.type === 'run.decide' && value.decision === 'allow_always') return true;
        return false;
    } catch {
        return false;
    }
}

/** True when the canonical JSON body requires machine owner authority (`actor.owner === true`). */
export function isOwnerOnlyWorkspaceMutation(operation: BackendWorkspaceOperation, raw: string): boolean {
    if (operation === 'workspace-command') return isOwnerOnlyWorkspaceCommand(raw);
    if (operation === 'git-branch-delete') {
        try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            return parsed.remote === true || parsed.originCommit !== undefined || parsed.originUnmerged === true;
        } catch {
            return true;
        }
    }
    return false;
}

const jsonRecord$ = z.record(z.string(), z.unknown());

const BODIES = {
    'workspace-command': workspaceCommand,
    'server-start': z.strictObject({
        projectId: z.string().refine(id),
        ...at$,
        name: z.string().min(1).max(100),
    }),
    'server-stop': z.strictObject({
        projectId: z.string().refine(id),
        ...at$,
        name: z.string().min(1).max(100),
    }),
    'annotation-draft-state-put': jsonRecord$,
    'terminal-create': z
        .strictObject({
            projectId: z.string().refine(id),
            ...at$,
            path: z.string().refine(relativePath).optional(),
            cols: z.number(),
            rows: z.number(),
        })
        .refine(value => isTerminalSize(value.cols, value.rows)),
    'fs-folder': z.strictObject({ ...at$, path: named$ }),
    'git-viewed-set': z.strictObject({
        ...at$,
        scope: z.string().refine(scope),
        path: named$,
        revision: z.string().min(1).max(200).refine(text(200)),
    }),
    'git-pull-requests-archive': jsonRecord$,
    'git-commit': z.strictObject({
        ...at$,
        paths: z.array(named$).max(MAX_GIT_COMMIT_PATHS),
        message: z.string().max(MAX_GIT_MESSAGE_CHARS),
        conclude: z.literal(true).optional(),
    }),
    'git-discard': z.strictObject({ ...at$, paths: z.array(named$).max(MAX_GIT_DISCARD_PATHS) }),
    'git-init': z.strictObject(at$),
    'git-switch': z.strictObject({
        ...at$,
        branch: branch$,
        dirtyPolicy: z.enum(['leave', 'carry']).optional(),
        create: start$.optional(),
    }),
    'git-branch-create': z.strictObject({ ...at$, branch: branch$, create: start$ }),
    'git-branch-delete': z.discriminatedUnion('action', [
        z.strictObject({ ...at$, action: z.literal('preview'), branch: branch$, remote: z.literal(true).optional() }),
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
    'git-stash': z.discriminatedUnion('action', [
        z.strictObject({ ...at$, action: z.literal('list') }),
        z.strictObject({ ...at$, action: z.literal('file'), branch: branch$, oid: oid$, path: named$ }),
        z.strictObject({
            ...at$,
            action: z.enum(['diff', 'files', 'restore', 'delete']),
            branch: branch$,
            oid: oid$,
        }),
    ]),
    'git-publish': jsonRecord$,
    'git-sync': jsonRecord$,
    'git-remote': jsonRecord$,
    'git-pull-request-create': jsonRecord$,
    'git-message': jsonRecord$,
    'git-github-access-set': jsonRecord$,
    'git-clone': jsonRecord$,
    'fs-move': z.strictObject({ ...at$, moves: pairs$, overwrite: z.boolean().optional() }),
    'fs-copy': z.strictObject({ ...at$, copies: pairs$, overwrite: z.boolean().optional() }),
    'fs-delete': z.strictObject({ ...at$, paths: z.array(named$).max(MAX_BACKEND_WORKSPACE_BATCH) }),
    'fs-search': z.strictObject({
        ...at$,
        query: z.string().min(1).max(MAX_FS_QUERY_LENGTH),
        matchCase: z.boolean().optional(),
        wholeWord: z.boolean().optional(),
        exclude: z
            .array(z.string().refine(text(4096)))
            .max(1000)
            .optional(),
    }),
} satisfies Record<(typeof JSON_BODIES)[number], z.ZodType>;

/** Canonical JSON validation checked on both backend and worker for tunnel mutations. */
export function parseBackendWorkspaceBody(operation: BackendWorkspaceOperation, raw: string): string | null {
    const schema = (BODIES as Partial<Record<BackendWorkspaceOperation, z.ZodType>>)[operation];
    if (!schema || raw.length > MAX_BACKEND_WORKSPACE_JSON_BYTES) return null;
    let value: unknown;
    try {
        value = JSON.parse(raw);
    } catch {
        return null;
    }
    if (operation === 'workspace-command') {
        const option = commandSchema.options.find(
            option => option.shape.type.value === (value as { type?: unknown } | null)?.type
        );
        if (!option?.strict().safeParse(value).success) return null;
    }
    const parsed = schema.safeParse(value);
    return parsed.success ? JSON.stringify(parsed.data) : null;
}

// Legacy removal types kept temporarily until Stage C2/C3 removes BackendWorktreeRemovals and removalOutcome.ts.
export type BackendChatBinding =
    | { state: 'pending' | 'not_ready' | 'missing' }
    | {
          state: 'ready';
          projectId: Chat['projectId'];
          chatId: Chat['id'];
          folder: Pick<ProjectFolder, 'id' | 'path'>;
          workspace?: ChatWorkspace;
      };

export type BackendChatBindingStatus =
    | BackendChatBinding
    | { state: 'unavailable' }
    | {
          state: 'missing-worktree';
          projectId: Chat['projectId'];
          chatId: Chat['id'];
          folder: Pick<ProjectFolder, 'id' | 'path'>;
          workspace: ChatWorkspace;
      };

export interface BackendChatExpectedPlace {
    projectId: string;
    chatId: string;
    folderId: string;
    workspaceId: string | null;
}

export interface BackendChatWorktreeRemovalPreview {
    state: 'ready';
    previewId: string;
    operationId: string;
    expiresAt: number;
    expectedPlace: BackendChatExpectedPlace;
    participants: { spaceId: string; chatId: string; title: string }[];
    choices?: {
        discardRequired: boolean;
        deleteBranch?: { name: string; commit: string };
        deleteOrigin?: { branch: string; commit: string; repository: string; identity?: 'personal' };
        originUnavailable?:
            | 'not-present'
            | 'personal-identity'
            | 'unsupported-provider'
            | 'not-authorized'
            | 'issuer-unavailable';
    };
}
export interface BackendChatWorktreeRemovalConfirm {
    previewId: string;
    disposition: 'archive' | 'delete';
    discard?: true;
    deleteBranch?: true;
    deleteOrigin?: true;
}
export const BACKEND_WORKTREE_REMOVAL_OPTIONS_HEADER = 'x-clowdy-worktree-removal-version';
export const BACKEND_WORKTREE_REMOVAL_OPTIONS_VERSION = '2';
export const BACKEND_WORKTREE_REMOVAL_ORIGIN_VERSION = '3';
export const BACKEND_WORKTREE_REMOVAL_PERSONAL_ORIGIN_VERSION = '4';
export type BackendWorktreeRemovalBranchOutcome =
    | 'not-requested'
    | 'pending'
    | 'deleting'
    | 'deleted'
    | 'not-attempted'
    | 'failed'
    | 'uncertain';

export interface BackendChatWorktreeRemovalStatus {
    id: string;
    state: 'reserved' | 'started' | 'finalized' | 'refused';
    disposition: 'archive' | 'delete';
    participants: { spaceId: string; chatId: string }[];
    progress: 'tree-removed' | 'local-disposed' | 'completed' | 'reconciliation-required' | null;
    discard?: true;
    deleteBranch?: true;
    branchOutcome?: BackendWorktreeRemovalBranchOutcome;
    deleteOrigin?: true;
    originOutcome?: BackendWorktreeRemovalBranchOutcome;
    error?: string;
}
