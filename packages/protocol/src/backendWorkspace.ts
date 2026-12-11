import { z } from 'zod';

import { commandSchema } from './commands';
import { MAX_FS_QUERY_LENGTH } from './fs';
import { MAX_GIT_COMMIT_PATHS, MAX_GIT_DISCARD_PATHS, MAX_GIT_MESSAGE_CHARS, parseGitScope } from './git';
import { isTerminalSize } from './terminals';

import type { Chat, ChatWorkspace, ProjectFolder } from './domain';

/** Explicit workspace surface. Adding a route requires policy review on both peers. */
export type BackendWorkspaceOperation =
    | 'workspace-command'
    | 'projects-info'
    | 'chat-preview-http'
    | 'chat-server-list'
    | 'chat-server-start'
    | 'chat-server-stop'
    | 'chat-git-switch-dirty'
    | 'chat-worktree-removal-preview'
    | 'chat-worktree-removal-options-preview'
    | 'chat-worktree-removal-origin-preview'
    | 'chat-worktree-removal-personal-origin-preview'
    | 'chat-worktree-comparison-base'
    | 'chat-git-switch-local'
    | 'chat-git-stash-inspect'
    | 'chat-git-stash-recover'
    | 'chat-git-stash-restore'
    | 'chat-git-stash-delete'
    | 'chat-git-branch-create'
    | 'chat-git-branch-delete'
    | 'chat-git-branch-delete-preview'
    | 'chat-git-commit'
    | 'chat-git-discard'
    | 'chat-git-viewed-set'
    | 'chat-git-viewed-clear'
    | 'chat-git-head'
    | 'chat-git-status'
    | 'chat-git-changes'
    | 'chat-git-branches'
    | 'chat-git-file'
    | 'chat-git-viewed'
    | 'chat-binding-status'
    | 'chat-binding'
    | 'chat-workspace'
    | 'agent-inventory'
    | 'agent-models'
    | 'health'
    | 'snapshot'
    | 'events'
    | 'fs-list'
    | 'fs-read'
    | 'fs-write'
    | 'fs-watch'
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
    | 'chat-items'
    | 'run-items'
    | 'run-item-image'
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
    | 'git-commit'
    | 'git-discard'
    | 'git-init'
    | 'git-switch'
    | 'git-branch-create'
    | 'git-branch-delete'
    | 'git-stash'
    | 'terminal-list'
    | 'terminal-create'
    | 'terminal-close'
    | 'terminal-stream';
export type BackendWorkspaceTransport = 'http' | 'sse' | 'websocket';
export type BackendWorkspaceMethod = 'GET' | 'PUT' | 'POST' | 'DELETE';
export interface BackendWorkspaceRoute {
    operation: BackendWorkspaceOperation;
    transport: BackendWorkspaceTransport;
    method: BackendWorkspaceMethod;
    /** Canonical relative daemon target, never a destination URL. */
    target: string;
}

/**
 * The first set of operations an enrolled worker served, in its `ready` order. A peer that does not negotiate
 * (a backend whose `bound` frame names no operations, a worker that answers with exactly these) speaks this set.
 */
export const BACKEND_WORKSPACE_BASE_OPERATIONS = [
    'health',
    'snapshot',
    'events',
    'fs-list',
    'fs-read',
    'fs-write',
    'fs-watch',
] as const satisfies readonly BackendWorkspaceOperation[];

/**
 * The operations this version serves, in canonical order. A session offers the subset both peers speak
 * (`BackendWorkspaceSession.operations`), so a client checks it before using an operation added after the base set.
 */
export const BACKEND_WORKSPACE_LIVE_OPERATIONS = [
    ...BACKEND_WORKSPACE_BASE_OPERATIONS,
    // The legacy preview request remains recognizable but is no longer negotiated.
    'workspace-command',
    'projects-info',
    'chat-workspace',
    'chat-binding-status',
    'chat-binding',
    'chat-server-list',
    'chat-server-start',
    'chat-server-stop',
    'chat-git-switch-dirty',
    'chat-worktree-removal-preview',
    'chat-worktree-removal-options-preview',
    'chat-worktree-removal-origin-preview',
    'chat-worktree-removal-personal-origin-preview',
    'chat-worktree-comparison-base',
    'chat-git-switch-local',
    'chat-git-stash-inspect',
    'chat-git-stash-recover',
    'chat-git-stash-restore',
    'chat-git-stash-delete',
    'chat-git-branch-create',
    'chat-git-branch-delete',
    'chat-git-branch-delete-preview',
    'chat-git-commit',
    'chat-git-discard',
    'chat-git-viewed-set',
    'chat-git-viewed-clear',
    'chat-git-head',
    'chat-git-status',
    'chat-git-changes',
    'chat-git-branches',
    'chat-git-file',
    'chat-git-viewed',

    'agent-inventory',
    'agent-models',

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
    'chat-items',
    'run-items',
    'run-item-image',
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
    'terminal-list',
    'terminal-create',
    'terminal-close',
    'terminal-stream',
    // Local repository writes: nothing here reaches a remote, a provider or a backend-held credential.
    'git-viewed-set',
    'git-viewed-clear',
    'git-commit',
    'git-discard',
    'git-init',
    'git-switch',
    'git-branch-create',
    'git-branch-delete',
    'git-stash',
] as const satisfies readonly BackendWorkspaceOperation[];
export type BackendWorkspaceLiveOperation = (typeof BACKEND_WORKSPACE_LIVE_OPERATIONS)[number];

export const isBackendWorkspaceLiveOperation = (value: unknown): value is BackendWorkspaceLiveOperation =>
    (BACKEND_WORKSPACE_LIVE_OPERATIONS as readonly unknown[]).includes(value);

/**
 * The operations two peers share, in canonical order: the live ones the other side named, or the base set when it
 * named none (a peer from before negotiation). Anything unknown is ignored, never admitted.
 */
export function negotiateBackendWorkspaceOperations(offered: unknown): BackendWorkspaceLiveOperation[] {
    if (!Array.isArray(offered) || offered.length > 256) return [...BACKEND_WORKSPACE_BASE_OPERATIONS];
    return BACKEND_WORKSPACE_LIVE_OPERATIONS.filter(op => offered.includes(op));
}

/** A session lasts this long unless renewed; expiry closes its open streams. */
export const BACKEND_WORKSPACE_SESSION_TTL_MS = 30_000;
/** The largest file body a remote `fs-write` carries; the native daemon's own limit is higher. */
export const MAX_BACKEND_WORKSPACE_WRITE_BYTES = 8 * 1024 * 1024;
/** The largest JSON body of a remote file operation (`fs-folder`, `fs-move`, `fs-copy`, `fs-delete`, `fs-search`). */
export const MAX_BACKEND_WORKSPACE_JSON_BYTES = 1024 * 1024;
/** The most entries a remote move, copy or delete names, the native daemon's own batch limit. */
export const MAX_BACKEND_WORKSPACE_BATCH = 10_000;

/** What a request of an operation carries: nothing, the raw file bytes, or a JSON body checked on both peers. */
export type BackendWorkspaceBody = 'none' | 'bytes' | 'json';
const JSON_BODIES = [
    'chat-preview-http',
    'chat-server-start',
    'chat-server-stop',
    'chat-git-switch-dirty',
    'chat-worktree-removal-preview',
    'chat-worktree-removal-options-preview',
    'chat-worktree-removal-origin-preview',
    'chat-worktree-removal-personal-origin-preview',
    'chat-worktree-comparison-base',
    'chat-git-switch-local',
    'chat-git-stash-inspect',
    'chat-git-stash-recover',
    'chat-git-stash-restore',
    'chat-git-stash-delete',
    'chat-git-branch-create',
    'chat-git-branch-delete',
    'chat-git-branch-delete-preview',
    'chat-git-commit',
    'chat-git-discard',
    'chat-git-viewed-set',
    'chat-git-viewed-clear',
    'workspace-command',
    'fs-folder',
    'fs-move',
    'fs-copy',
    'fs-delete',
    'fs-search',
    'terminal-create',
    'git-viewed-set',
    'git-commit',
    'git-discard',
    'git-init',
    'git-switch',
    'git-branch-create',
    'git-branch-delete',
    'git-stash',
] as const;
export function backendWorkspaceBody(operation: BackendWorkspaceOperation): BackendWorkspaceBody {
    if (operation === 'fs-write' || operation === 'terminal-stream') return 'bytes';
    return (JSON_BODIES as readonly string[]).includes(operation) ? 'json' : 'none';
}

/** Reads that may legitimately take long before the native answer starts: a content search (60 s limit) and git. */
const SLOW = new Set<BackendWorkspaceOperation>([
    'chat-server-start',
    'chat-server-stop',
    'chat-git-switch-dirty',
    'chat-worktree-removal-preview',
    'chat-worktree-removal-options-preview',
    'chat-worktree-removal-origin-preview',
    'chat-worktree-removal-personal-origin-preview',
    'chat-worktree-comparison-base',
    'chat-git-switch-local',
    'chat-git-stash-inspect',
    'chat-git-stash-recover',
    'chat-git-stash-restore',
    'chat-git-stash-delete',
    'chat-git-branch-create',
    'chat-git-branch-delete',
    'chat-git-branch-delete-preview',
    'chat-git-commit',
    'chat-git-discard',
    'chat-git-viewed-set',
    'chat-git-viewed-clear',
    'chat-git-head',
    'chat-git-status',
    'chat-git-changes',
    'chat-git-branches',
    'chat-git-file',
    'chat-git-viewed',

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
]);
/**
 * Local repository writes answer only once git is done, and the native daemon gives a commit (a signing key that asks
 * for a fingerprint) or a switch (a `post-checkout` hook) 120 s. The worker waits a little longer than that: a write is
 * never cancelled on the machine once it started, so giving up first would report a failure for a change that is made.
 */
const GIT_WRITES = new Set<BackendWorkspaceOperation>([
    'chat-git-switch-dirty',
    'chat-worktree-comparison-base',
    'chat-git-switch-local',
    'chat-git-stash-recover',
    'chat-git-stash-restore',
    'chat-git-stash-delete',
    'chat-git-branch-create',
    'chat-git-branch-delete',
    'chat-git-commit',
    'chat-git-discard',
    'git-commit',
    'git-discard',
    'git-init',
    'git-switch',
    'git-branch-create',
    'git-branch-delete',
    'git-stash',
]);
/**
 * A command answers once it is done: a worktree removal may take the native daemon 5 minutes (`REMOVE_TIMEOUT_MS`), and a
 * fork or an edit waits for an agent. The route cannot tell them apart before its body is read, so every command waits
 * for the longest, a little over it. Giving up first would report a failure for a removal that then succeeds.
 */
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

/** Operations that change a repository or its marks: the machine refuses them for a project a backend links. */
export const BACKEND_WORKSPACE_GIT_WRITES: readonly BackendWorkspaceOperation[] = [
    ...GIT_WRITES,
    'git-viewed-set',
    'git-viewed-clear',
];

/**
 * A workspace session on one enrolled machine, bound to the credential that opened it. Requests go to
 * `/v1/workspace-sessions/:id/<native target without /v1/>`, e.g. `/v1/workspace-sessions/:id/events?cursor=4`.
 */
export interface BackendWorkspaceSession {
    id: string;
    backendId: string;
    machineId: string;
    userId: string;
    expiresAt: number;
    /** What this machine serves through the session; an older worker offers fewer. */
    operations: BackendWorkspaceLiveOperation[];
}

const ID_TEXT = '[A-Za-z0-9_-]{1,200}';
const ID = new RegExp(`^${ID_TEXT}$`);
const id = (value: string) => ID.test(value);

/** A folder-relative path as the native file routes take it; the daemon still judges links and the folder boundary. */
function relativePath(value: string): boolean {
    if (value === '') return true;
    if (value.length > 4096 || value.startsWith('/') || value.endsWith('/') || value.includes('\\')) return false;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
    if (/[\u0000-\u001f\u007f]/.test(value)) return false;
    return value.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..');
}
const namedPath = (value: string) => value !== '' && relativePath(value);
/** A written path for `path/resolve`: relative to the place only, so neither the home folder nor an absolute or drive path. */
const placePath = (value: string) => relativePath(value) && !/^~(?:\/|$)/.test(value) && !value.includes(':');
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this refuses
const text = (max: number) => (value: string) => value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
/**
 * An absolute path on the machine as `git worktree list` writes one (`/work/x`, `C:/work/x`): a worktree the native
 * daemon still has to find in the folder's own list before it acts on it.
 */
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

type Checks = Record<string, (value: string) => boolean>;
/** Unique keys from an allowed set, each value checked; anything else fails closed. */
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
    /** Matches the whole path; captures are IDs by construction. */
    path: RegExp;
    query?: Checks;
    required?: string[];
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
    transport: BackendWorkspaceTransport = 'http'
): Shape => ({ operation, method, transport, path: new RegExp(`^${path}$`), query, required });

/** The finite table. A target that matches no row, or a row with a wrong method, query or transport, is refused. */
const SHAPES: Shape[] = [
    shape(
        'chat-worktree-removal-personal-origin-preview',
        'POST',
        `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/worktree/removal-personal-origin-preview`
    ),
    shape(
        'chat-worktree-removal-origin-preview',
        'POST',
        `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/worktree/removal-origin-preview`
    ),
    shape(
        'chat-worktree-removal-options-preview',
        'POST',
        `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/worktree/removal-options-preview`
    ),
    shape('chat-worktree-removal-preview', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/worktree/removal-preview`),
    shape('chat-worktree-comparison-base', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/worktree/comparison-base`),
    shape('chat-git-switch-dirty', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/switch-dirty`),
    shape('chat-git-stash-inspect', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/stash-inspect`),
    shape('chat-git-stash-recover', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/stash-recover`),
    shape('chat-git-stash-restore', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/stash-restore`),
    shape('chat-git-stash-delete', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/stash-delete`),

    shape('chat-preview-http', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/preview`),
    shape('chat-git-switch-local', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/switch-local`),
    shape('chat-git-branch-create', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/branch-create`),
    shape('chat-git-branch-delete', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/branch-delete`),
    shape('chat-git-branch-delete-preview', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/branch-delete-preview`),

    shape('chat-server-list', 'GET', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/servers`),
    shape('chat-server-start', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/servers/start`),
    shape('chat-server-stop', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/servers/stop`),
    shape('chat-git-commit', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/commit`),
    shape('chat-git-discard', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/discard`),
    shape('chat-git-viewed-set', 'POST', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/viewed`),
    shape('chat-git-viewed-clear', 'DELETE', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/viewed`),
    ...(['head', 'status', 'changes', 'branches', 'file', 'viewed'] as const).map(name =>
        shape(
            `chat-git-${name}`,
            'GET',
            `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/git/${name}`,
            name === 'file'
                ? { scope, path: namedPath, oldPath: namedPath, from: hash }
                : name === 'changes' || name === 'viewed'
                  ? { scope }
                  : {},
            name === 'file' ? ['path'] : []
        )
    ),
    shape('chat-binding-status', 'GET', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/binding/status`),
    shape('chat-binding', 'GET', `/v1/spaces/${ID_TEXT}/chats/${ID_TEXT}/binding`),
    shape('workspace-command', 'POST', '/v1/commands'),
    shape('projects-info', 'GET', '/v1/projects/info', { project: id }),
    shape('chat-workspace', 'GET', `/v1/chats/${ID_TEXT}/workspace`),
    shape('agent-inventory', 'GET', '/v1/agents'),
    shape('agent-models', 'GET', `/v1/agents/${ID_TEXT}/models`),
    shape('health', 'GET', '/v1/health'),
    shape('snapshot', 'GET', '/v1/snapshot'),
    shape('events', 'GET', '/v1/events', { cursor, projectId: id }, [], 'sse'),
    shape('fs-list', 'GET', `${P}/fs/list`, { ...at, path: relativePath, depth: digits(3) }, place.required),
    shape('fs-read', 'GET', `${P}/fs/file`, { ...at, path: namedPath }, ['folderId', 'path']),
    shape('fs-write', 'PUT', `${P}/fs/file`, { ...at, path: namedPath }, ['folderId', 'path']),
    shape('fs-watch', 'GET', `${P}/fs/watch`, place.checks, place.required, 'sse'),
    shape('fs-find', 'GET', `${P}/fs/find`, { ...at, query: text(MAX_FS_QUERY_LENGTH) }, place.required),
    shape('fs-search', 'POST', `${P}/fs/search`),
    shape('fs-folder', 'POST', `${P}/fs/folder`),
    shape('fs-move', 'POST', `${P}/fs/move`),
    shape('fs-copy', 'POST', `${P}/fs/copy`),
    shape('fs-delete', 'POST', `${P}/fs/delete`),
    shape('path-resolve', 'GET', `${P}/path/resolve`, { ...at, path: placePath }, ['folderId', 'path']),
    shape('project-snapshot', 'GET', `${P}/snapshot`),
    // The whole listing, or the fresh read of one tree a removal confirms (`folderId` and `path` together, checked below).
    shape('project-worktrees', 'GET', `${P}/worktrees`, {
        fresh: value => value === '1',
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
    shape('chat-items', 'GET', `/v1/chats/${ID_TEXT}/items`, { after: cursor }),
    shape('run-items', 'GET', `/v1/runs/${ID_TEXT}/items`, {
        history: value => value === 'page' || value === 'changes',
        after: cursor,
        before: cursor,
        cursor: token,
    }),
    shape('run-item-image', 'GET', `/v1/runs/${ID_TEXT}/items/${ID_TEXT}/images/${ID_TEXT}`),
    shape('task-detail', 'GET', `/v1/tasks/${ID_TEXT}/detail`),
    shape('task-detail', 'GET', `${P}/tasks/${ID_TEXT}/detail`),
    shape('task-comments', 'GET', `/v1/tasks/${ID_TEXT}/comments`, { limit: digits(3), cursor: token }),
    shape('archived-tasks', 'GET', `${P}/archived-tasks`, { limit: digits(3), cursor: token }),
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
    shape('git-commit', 'POST', `${P}/git/commit`),
    shape('git-discard', 'POST', `${P}/git/discard`),
    shape('git-init', 'POST', `${P}/git/init`),
    shape('git-switch', 'POST', `${P}/git/switch`),
    shape('git-branch-create', 'POST', `${P}/git/branch-create`),
    shape('git-branch-delete', 'POST', `${P}/git/branch-delete`),
    shape('git-stash', 'POST', `${P}/git/stash`),
    shape('terminal-list', 'GET', '/v1/terminals', { projectId: id }, ['projectId']),
    shape('terminal-create', 'POST', '/v1/terminals'),
    shape('terminal-close', 'DELETE', `/v1/terminals/${ID_TEXT}`),
    shape('terminal-stream', 'GET', `/v1/terminals/${ID_TEXT}/stream`, {}, [], 'websocket'),
];

/**
 * Shared backend/worker boundary, not an authorization check or an advertised live capability.
 * Callers must additionally authenticate and authorize the current machine session.
 * Unknown routes, methods, query keys and transport mismatches fail closed. A JSON body is checked separately
 * with `parseBackendWorkspaceBody`.
 */
export function classifyBackendWorkspaceRoute(
    method: unknown,
    target: unknown,
    transport: unknown
): BackendWorkspaceRoute | null {
    if (typeof method !== 'string' || typeof target !== 'string' || target.length > 4096) return null;
    // Validate before URL parsing, which normalizes dot segments and backslashes.
    if (!target.startsWith('/v1/') || /[\\#\s]/.test(target) || target.includes('//')) return null;
    const [path, query = ''] = target.split('?');
    if (!path || target.split('?').length > 2 || /%|(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) return null;
    const row = SHAPES.find(s => s.method === method && s.path.test(path));
    if (!row || row.transport !== transport) return null;
    const params = queryOf(query, row.query ?? {});
    if (!params || row.required?.some(key => !params.has(key))) return null;
    // A targeted worktree read names its folder and its tree together, as the native route requires.
    if (row.operation === 'project-worktrees' && params.has('folderId') !== params.has('path')) return null;
    if (row.operation === 'project-worktrees' && params.has('workspaceId') && !params.has('path')) return null;
    return { operation: row.operation, transport: row.transport, method: row.method, target };
}

const at$ = { folderId: z.string().refine(id), workspaceId: z.string().refine(id).optional() };
const named$ = z.string().refine(namedPath);
const branch$ = z.string().min(1).max(250).refine(text(250));
const commit$ = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const oid$ = z.string().regex(/^[0-9a-f]{40}$/);
/** A new branch starts from the place's current branch or the repository's default one, as the native switch takes it. */
const start$ = z.strictObject({ start: z.enum(['current', 'default']) });
const pairs$ = z.array(z.strictObject({ from: named$, to: named$ })).max(MAX_BACKEND_WORKSPACE_BATCH);
/** Reviewed ordinary local workspace actions; privileged consent and configuration are excluded. */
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
] as const;
const workspaceCommand = commandSchema.refine(command => {
    if (!(BACKEND_WORKSPACE_COMMAND_TYPES as readonly string[]).includes(command.type)) return false;
    // These fields extend into backend membership, browser capture, attachments or cross-chat handoffs.
    const value = command as unknown as Record<string, unknown>;
    return (
        [
            'backend',
            'aiMember',
            'annotationDraft',
            'annotations',
            'annotationRevision',
            'browserContext',
            'handoffs',
            'handoffDoc',
            'assigneeUserId',
            'attachmentIds',
            'reply',
        ].every(key => value[key] === undefined) &&
        !(command.type === 'chat.delete' && command.removeWorkspace) &&
        // A removal that archives or deletes chats names exactly the chats the person confirmed, so each is judged.
        !(
            command.type === 'workspace.remove' &&
            ((command.chatDisposition && !command.expectedChatIds) || command.expectedOrigin)
        )
    );
});

const expectedPlace$ = z.strictObject({
    projectId: z.string().refine(id),
    chatId: z.string().refine(id),
    folderId: z.string().refine(id),
    workspaceId: z.string().refine(id).nullable(),
});
const viewedMutation$ = { expectedPlace: expectedPlace$, scope: z.string().refine(scope), path: named$ };
const BODIES = {
    'chat-worktree-removal-preview': z.strictObject({ expectedPlace: expectedPlace$ }),
    'chat-worktree-removal-options-preview': z.strictObject({ expectedPlace: expectedPlace$ }),
    'chat-worktree-removal-origin-preview': z.strictObject({ expectedPlace: expectedPlace$ }),
    'chat-worktree-removal-personal-origin-preview': z.strictObject({ expectedPlace: expectedPlace$ }),
    'chat-worktree-comparison-base': z.strictObject({
        expectedPlace: expectedPlace$,
        expectedBase: branch$.nullable(),
        baseBranch: branch$,
    }),
    'chat-git-switch-dirty': z.strictObject({
        expectedPlace: expectedPlace$,
        expectedHead: commit$,
        targetCommit: commit$,
        branch: branch$,
        dirtyPolicy: z.enum(['leave', 'carry']),
    }),
    'chat-git-stash-inspect': z.discriminatedUnion('action', [
        z.strictObject({ expectedPlace: expectedPlace$, action: z.literal('list') }),
        z.strictObject({
            expectedPlace: expectedPlace$,
            action: z.enum(['files', 'diff']),
            branch: branch$,
            oid: oid$,
        }),
        z.strictObject({
            expectedPlace: expectedPlace$,
            action: z.literal('file'),
            branch: branch$,
            oid: oid$,
            path: named$,
        }),
    ]),
    'chat-git-stash-recover': z.strictObject({ expectedPlace: expectedPlace$, expectedHead: commit$ }),
    'chat-git-stash-restore': z.strictObject({
        expectedPlace: expectedPlace$,
        expectedHead: commit$,
        branch: branch$,
        oid: oid$,
    }),
    'chat-git-stash-delete': z.strictObject({
        expectedPlace: expectedPlace$,
        expectedHead: commit$,
        branch: branch$,
        oid: oid$,
    }),
    'chat-preview-http': z.strictObject({
        expectedPlace: expectedPlace$,
        expectedEndpoint: z.string().regex(/^[0-9a-f]{64}$/),
        name: z.string().min(1).max(100),
        path: z
            .string()
            .max(4096)
            .refine(
                value => text(4096)(value) && value.startsWith('/') && !value.startsWith('//') && !/[\\#\s]/.test(value)
            ),
    }),
    'chat-git-switch-local': z.strictObject({
        expectedPlace: expectedPlace$,
        branch: branch$,
        expectedHead: commit$,
        targetCommit: commit$,
    }),
    'chat-git-branch-create': z.strictObject({
        expectedPlace: expectedPlace$,
        expectedHead: commit$,
        branch: branch$,
        create: start$,
    }),
    'chat-git-branch-delete-preview': z.strictObject({ expectedPlace: expectedPlace$, branch: branch$ }),
    'chat-git-branch-delete': z.strictObject({
        expectedPlace: expectedPlace$,
        branch: branch$,
        localCommit: commit$,
        localUnmerged: z.literal(true).optional(),
    }),
    'chat-server-start': z.strictObject({ expectedPlace: expectedPlace$, name: z.string().min(1).max(100) }),
    'chat-server-stop': z.strictObject({ expectedPlace: expectedPlace$, name: z.string().min(1).max(100) }),
    'chat-git-commit': z.strictObject({
        expectedPlace: expectedPlace$,
        paths: z.array(named$).min(1).max(MAX_GIT_COMMIT_PATHS),
        message: z.string().min(1).max(MAX_GIT_MESSAGE_CHARS),
    }),
    'chat-git-discard': z.strictObject({
        expectedPlace: expectedPlace$,
        paths: z.array(named$).min(1).max(MAX_GIT_DISCARD_PATHS),
    }),
    'chat-git-viewed-set': z.strictObject({
        ...viewedMutation$,
        revision: z
            .string()
            .min(1)
            .max(200)
            .regex(/^[0-9a-z:-]+$/),
    }),
    'chat-git-viewed-clear': z.strictObject(viewedMutation$),
    'workspace-command': workspaceCommand,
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
    // Local branches only: a preview of a branch only `origin` has, and a deletion that pushes to `origin`, stay native.
    'git-branch-delete': z.discriminatedUnion('action', [
        z.strictObject({ ...at$, action: z.literal('preview'), branch: branch$ }),
        z.strictObject({
            ...at$,
            action: z.literal('delete'),
            branch: branch$,
            localCommit: commit$,
            localUnmerged: z.literal(true).optional(),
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

/**
 * The canonical JSON a remote file operation forwards, or null when its body does not fit the operation's schema.
 * Both peers run it: the backend on the client's bytes, the worker again on what it received. Paths are
 * folder-relative and named (never the folder itself); the native daemon still judges links and existence.
 */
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

/** Full-machine access is required in addition to visibility of the backend chat. No transcript or settings. */
export type BackendChatBinding =
    | { state: 'pending' | 'not_ready' | 'missing' }
    | {
          state: 'ready';
          projectId: Chat['projectId'];
          chatId: Chat['id'];
          folder: Pick<ProjectFolder, 'id' | 'path'>;
          workspace?: ChatWorkspace;
      };

/** Stale-selection precondition only; every field must match independently resolved worker records. */
export interface BackendChatExpectedPlace {
    projectId: string;
    chatId: string;
    folderId: string;
    workspaceId: string | null;
}
export interface BackendChatViewedClear {
    expectedPlace: BackendChatExpectedPlace;
    scope: string;
    path: string;
}
export interface BackendChatViewedSet extends BackendChatViewedClear {
    revision: string;
}

export interface BackendChatGitDiscard {
    expectedPlace: BackendChatExpectedPlace;
    paths: string[];
}
export interface BackendChatGitCommit extends BackendChatGitDiscard {
    message: string;
}

export interface BackendChatServerAction {
    expectedPlace: BackendChatExpectedPlace;
    name: string;
}

export interface BackendChatBranchCreate {
    expectedPlace: BackendChatExpectedPlace;
    expectedHead: string;
    branch: string;
    create: { start: 'current' | 'default' };
}
export interface BackendChatBranchDeletePreview {
    expectedPlace: BackendChatExpectedPlace;
    branch: string;
}
export interface BackendChatBranchDelete extends BackendChatBranchDeletePreview {
    localCommit: string;
    localUnmerged?: true;
}

export interface BackendChatSwitchLocal {
    expectedPlace: BackendChatExpectedPlace;
    branch: string;
    expectedHead: string;
    targetCommit: string;
}

export interface BackendChatPreviewRequest {
    expectedPlace: BackendChatExpectedPlace;
    /** Lowercase SHA-256 of the configured canonical URL.href, UTF-8; a precondition, never a destination. */
    expectedEndpoint: string;
    name: string;
    path: string;
}

export type BackendChatStashInspect = { expectedPlace: BackendChatExpectedPlace } & (
    | { action: 'list' }
    | { action: 'files' | 'diff'; branch: string; oid: string }
    | { action: 'file'; branch: string; oid: string; path: string }
);
export interface BackendChatStashRecover {
    expectedPlace: BackendChatExpectedPlace;
    expectedHead: string;
}
export interface BackendChatStashMutation extends BackendChatStashRecover {
    branch: string;
    oid: string;
}

export interface BackendChatSwitchDirty extends BackendChatSwitchLocal {
    dirtyPolicy: 'leave' | 'carry';
}

export interface BackendChatComparisonBase {
    expectedPlace: BackendChatExpectedPlace;
    expectedBase: string | null;
    baseBranch: string;
}

/** Negotiated richer read; legacy binding keeps its original unavailable-state contract. */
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

/** Backend-owned confirmation token; native IDs in expectedPlace are stale-selection preconditions only. */
export interface BackendChatWorktreeRemovalPreview {
    state: 'ready';
    previewId: string;
    /** Retain before confirming so a lost confirmation response can be reconciled by a status read. */
    operationId: string;
    expiresAt: number;
    expectedPlace: BackendChatExpectedPlace;
    participants: { spaceId: string; chatId: string; title: string }[];
    /** Present only for negotiated exact-content removal choices. */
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
/** Worker HTTP compatibility guard; older reconcilers must never silently ignore persisted destructive choices. */
export const BACKEND_WORKTREE_REMOVAL_OPTIONS_HEADER = 'x-clowdy-worktree-removal-version';
export const BACKEND_WORKTREE_REMOVAL_OPTIONS_VERSION = '2';
export const BACKEND_WORKTREE_REMOVAL_ORIGIN_VERSION = '3';
export const BACKEND_WORKTREE_REMOVAL_PERSONAL_ORIGIN_VERSION = '4';
/** Readable by the initiating actor after native/backend chat disposition, while machine access remains current. */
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
