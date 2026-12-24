import { z } from 'zod';

import { MAX_ATTACHMENT_BYTES } from './api';
import {
    chatIdFromComposerDraftKey,
    chatReadUpdateSchema,
    projectUiOrderInputSchema,
    syncedComposerDraftInputSchema,
    syncedNewChatDraftInputSchema,
} from './clientState';
import { commandSchema } from './commands';
import { MAX_FS_QUERY_LENGTH } from './fs';
import { MAX_GIT_COMMIT_PATHS, MAX_GIT_DISCARD_PATHS, MAX_GIT_MESSAGE_CHARS, parseGitScope } from './git';
import { GITHUB_TOOL_IDS } from './github';
import { serverInputSubmissionSchema } from './servers';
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
    | 'fs-directories'
    | 'path-resolve'
    | 'project-snapshot'
    | 'project-folder-removal'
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
    | 'chat-read-put'
    | 'composer-draft-put'
    | 'composer-draft-delete'
    | 'new-chat-draft-put'
    | 'new-chat-draft-delete'
    | 'project-ui-order-put'
    | 'task-detail'
    | 'task-comments'
    | 'archived-tasks'
    | 'git-folder'
    | 'git-head'
    | 'git-status'
    | 'git-history'
    | 'git-changes'
    | 'git-branches'
    | 'git-file'
    | 'git-viewed'
    | 'git-viewed-set'
    | 'git-viewed-clear'
    | 'git-pull-request'
    | 'git-pull-requests'
    | 'git-pull-requests-archive'
    | 'chat-pull-requests-list'
    | 'chat-pull-requests-link'
    | 'chat-pull-requests-unlink'
    | 'git-commit'
    | 'git-discard'
    | 'git-init'
    | 'git-switch'
    | 'git-branch-create'
    | 'git-branch-delete'
    | 'git-stash'
    | 'git-github-access-get'
    | 'git-github-access-set'
    | 'git-github-account'
    | 'git-gitlab-account'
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
    | 'worktree-removal-operation'
    | 'agent-sign-in-terminal'
    | 'git-auto-sync-get'
    | 'git-auto-sync-set'
    | 'server-update-get'
    | 'server-update-apply'
    | 'server-auto-update-get'
    | 'server-auto-update-set'
    | 'pull-request-attribution-get'
    | 'pull-request-attribution-set'
    | 'github-get'
    | 'github-install'
    | 'github-sign-in'
    | 'github-sign-in-cancel'
    | 'github-app-get'
    | 'github-app-authorize'
    | 'github-app-authorize-cancel'
    | 'github-app-disconnect'
    | 'gitlab-get'
    | 'gitlab-install'
    | 'gitlab-sign-in'
    | 'gitlab-sign-in-cancel'
    | 'gitlab-hosts-add'
    | 'gitlab-hosts-remove'
    | 'skills-briefback-get'
    | 'skills-briefback-update-get'
    | 'skills-briefback-install'
    | 'mcp-list'
    | 'mcp-provider-config'
    | 'mcp-probe'
    | 'mcp-oauth-start'
    | 'mcp-oauth-finish'
    | 'mcp-oauth-sign-out';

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
    'fs-directories',
    'path-resolve',
    'project-snapshot',
    'project-folder-removal',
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
    'chat-read-put',
    'composer-draft-put',
    'composer-draft-delete',
    'new-chat-draft-put',
    'new-chat-draft-delete',
    'project-ui-order-put',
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
    'chat-pull-requests-list',
    'chat-pull-requests-link',
    'chat-pull-requests-unlink',
    'git-github-access-get',
    'git-github-access-set',
    'git-github-account',
    'git-gitlab-account',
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
    'agent-sign-in-terminal',
    'git-auto-sync-get',
    'git-auto-sync-set',
    'server-update-get',
    'server-update-apply',
    'server-auto-update-get',
    'server-auto-update-set',
    'pull-request-attribution-get',
    'pull-request-attribution-set',
    'github-get',
    'github-install',
    'github-sign-in',
    'github-sign-in-cancel',
    'github-app-get',
    'github-app-authorize',
    'github-app-authorize-cancel',
    'github-app-disconnect',
    'gitlab-get',
    'gitlab-install',
    'gitlab-sign-in',
    'gitlab-sign-in-cancel',
    'gitlab-hosts-add',
    'gitlab-hosts-remove',
    'skills-briefback-get',
    'skills-briefback-update-get',
    'skills-briefback-install',
    'mcp-list',
    'mcp-provider-config',
    'mcp-probe',
    'mcp-oauth-start',
    'mcp-oauth-finish',
    'mcp-oauth-sign-out',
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
/** The largest attachment upload carried over the tunnel (`MAX_ATTACHMENT_BYTES` + 1 MiB slack, matching `routes.ts`). */
export const MAX_BACKEND_TUNNEL_UPLOAD_BYTES = MAX_ATTACHMENT_BYTES + 1024 * 1024;
/** The largest annotation image upload carried over the tunnel (`3 MiB` + 1 MiB slack, matching `routes.ts`). */
export const MAX_BACKEND_TUNNEL_ANNOTATION_IMAGE_BYTES = 3 * 1024 * 1024 + 1024 * 1024;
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
    'server-update-apply',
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
    'chat-read-put',
    'composer-draft-put',
    'new-chat-draft-put',
    'project-ui-order-put',
    'git-viewed-set',
    'git-pull-requests-archive',
    'chat-pull-requests-link',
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
    'agent-sign-in-terminal',
    'git-auto-sync-set',
    'server-auto-update-set',
    'pull-request-attribution-set',
    'github-install',
    'github-sign-in',
    'github-sign-in-cancel',
    'github-app-authorize',
    'github-app-authorize-cancel',
    'github-app-disconnect',
    'gitlab-install',
    'gitlab-sign-in',
    'gitlab-sign-in-cancel',
    'gitlab-hosts-add',
    'skills-briefback-install',
    'mcp-provider-config',
    'mcp-probe',
    'mcp-oauth-start',
    'mcp-oauth-finish',
    'mcp-oauth-sign-out',
] as const;

export function backendWorkspaceBody(operation: BackendWorkspaceOperation): BackendWorkspaceBody {
    if (BYTE_BODIES.has(operation)) return 'bytes';
    return (JSON_BODIES as readonly string[]).includes(operation) ? 'json' : 'none';
}

export function backendWorkspaceMaxBodyBytes(operation: BackendWorkspaceOperation): number {
    if (operation === 'project-attachments-upload' || operation === 'task-attachments-upload')
        return MAX_BACKEND_TUNNEL_UPLOAD_BYTES;
    if (operation === 'annotation-image-upload') return MAX_BACKEND_TUNNEL_ANNOTATION_IMAGE_BYTES;
    const kind = backendWorkspaceBody(operation);
    if (kind === 'json') return MAX_BACKEND_WORKSPACE_JSON_BYTES;
    if (kind === 'bytes') return MAX_BACKEND_WORKSPACE_WRITE_BYTES;
    return 0;
}

const SLOW = new Set<BackendWorkspaceOperation>([
    'server-update-get',
    'server-update-apply',
    'server-start',
    'server-stop',
    'agent-models',
    'fs-write',
    'fs-search',
    'fs-find',
    'project-attachments-upload',
    'task-attachments-upload',
    'annotation-image-upload',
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
    'chat-pull-requests-list',
    'git-github-access-get',
    'git-github-account',
    'git-gitlab-account',
    'mcp-probe',
    'mcp-oauth-start',
    'mcp-oauth-finish',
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
    'git-github-access-set',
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
const newChatDraftRef = new RegExp(
    `^@new-chat:${ID_TEXT}:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`,
    'i'
);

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
const composerDraftKey = (value: string) => chatIdFromComposerDraftKey(value) !== undefined;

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

    shape('project-snapshot', 'GET', `${P}/snapshot`, { omitTasks: boolFlag }),
    shape('project-folder-removal', 'GET', `${P}/folder-removal`, { folderId: id }, ['folderId'], 'http', true),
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
    shape('annotation-drafts-get', 'GET', `${P}/annotation-drafts`, { draftId: value => newChatDraftRef.test(value) }, [
        'draftId',
    ]),
    shape(
        'annotation-drafts-delete',
        'DELETE',
        `${P}/annotation-drafts`,
        { draftId: value => newChatDraftRef.test(value) },
        ['draftId']
    ),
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

    // Per-actor synced client state (isolated by actorKey in daemon SQLite).
    shape('chat-read-put', 'PUT', `${P}/chat-read`),
    shape('composer-draft-put', 'PUT', `${P}/composer-drafts`, { key: composerDraftKey }, ['key']),
    shape('composer-draft-delete', 'DELETE', `${P}/composer-drafts`, { key: composerDraftKey }, ['key']),
    shape('new-chat-draft-put', 'PUT', `${P}/new-chat-drafts/${ID_TEXT}`),
    shape('new-chat-draft-delete', 'DELETE', `${P}/new-chat-drafts/${ID_TEXT}`),
    shape('project-ui-order-put', 'PUT', `${P}/ui-order`),

    shape('task-detail', 'GET', `/v1/tasks/${ID_TEXT}/detail`),
    shape('task-detail', 'GET', `${P}/tasks/${ID_TEXT}/detail`),
    shape('task-comments', 'GET', `/v1/tasks/${ID_TEXT}/comments`, { limit: digits(3), cursor: token }),
    shape('archived-tasks', 'GET', `${P}/archived-tasks`, { limit: digits(3), cursor: token }),

    // Local Git operations (accessible to both machine owner and granted member).
    // Note: `ROUTES.gitAvatar` stays HTTP-only on the local daemon (returns raw raster bytes; synced/remote workers fall back to initials/icons).
    shape('git-folder', 'GET', `${P}/git`, { folderId: id }),
    shape('git-head', 'GET', `${P}/git/head`, place.checks, place.required),
    shape('git-status', 'GET', `${P}/git/status`, place.checks, place.required),
    shape(
        'git-history',
        'GET',
        `${P}/git/history`,
        {
            ...at,
            ref: hash,
            offset: digits(7),
            limit: digits(3),
            query: text(200),
        },
        place.required
    ),
    shape('git-changes', 'GET', `${P}/git/changes`, { ...at, scope }, place.required),
    shape('git-branches', 'GET', `${P}/git/branches`, place.checks, place.required),
    shape('git-file', 'GET', `${P}/git/file`, { ...at, scope, path: namedPath, oldPath: namedPath, from: hash }, [
        'folderId',
        'path',
    ]),
    shape('git-viewed', 'GET', `${P}/git/viewed`, { ...at, scope }, place.required),
    shape('git-viewed-set', 'POST', `${P}/git/viewed`),
    shape('git-viewed-clear', 'DELETE', `${P}/git/viewed`, { ...at, scope, path: namedPath }, ['folderId', 'path']),
    shape('git-pull-request', 'GET', `${P}/git/pull-request`, place.checks, place.required),
    shape(
        'git-pull-requests',
        'GET',
        `${P}/git/pull-requests`,
        { folderId: id, branch: value => value.length >= 1 && text(250)(value), view: value => value === 'badge' },
        ['folderId', 'branch']
    ),
    shape('git-pull-requests-archive', 'POST', `${P}/git/pull-requests/archive`),
    shape('chat-pull-requests-list', 'GET', `${P}/chats/${ID_TEXT}/pull-requests`),
    shape('chat-pull-requests-link', 'POST', `${P}/chats/${ID_TEXT}/pull-requests`),
    shape(
        'chat-pull-requests-unlink',
        'DELETE',
        `${P}/chats/${ID_TEXT}/pull-requests`,
        { url: value => value.length >= 1 && text(2048)(value) },
        ['url']
    ),
    shape('git-commit', 'POST', `${P}/git/commit`),
    shape('git-discard', 'POST', `${P}/git/discard`),
    shape('git-init', 'POST', `${P}/git/init`),
    shape('git-switch', 'POST', `${P}/git/switch`),
    shape('git-branch-create', 'POST', `${P}/git/branch-create`),
    shape('git-branch-delete', 'POST', `${P}/git/branch-delete`),
    shape('git-stash', 'POST', `${P}/git/stash`),

    // Owner-only GitHub/remote Git operations (blocked for granted members at both tunnel endpoints).
    shape('git-github-access-get', 'GET', `${P}/git/github-access`, place.checks, place.required, 'http', true),
    shape('git-github-access-set', 'POST', `${P}/git/github-access`, {}, [], 'http', true),
    shape('git-github-account', 'GET', '/v1/git/github/account', {}, [], 'http', true),
    shape(
        'git-gitlab-account',
        'GET',
        '/v1/git/gitlab/account',
        { host: value => value.length >= 1 && text(255)(value) },
        ['host'],
        'http',
        true
    ),
    shape('git-publish', 'POST', `${P}/git/publish`, {}, [], 'http', true),
    shape('git-sync', 'POST', `${P}/git/sync`, {}, [], 'sse', true),
    shape('git-remote', 'POST', `${P}/git/(?:fetch|pull|push|update|abort|merge)`, {}, [], 'http', true),
    shape('git-pull-request-create', 'POST', `${P}/git/pull-request/create`, {}, [], 'http', true),
    shape('git-message', 'POST', `${P}/git/message`, {}, [], 'http', true),
    shape('git-clone-target', 'GET', '/v1/git/clone-target', { url: text(2048), folder: text(255) }, [], 'http', true),
    shape('git-clone', 'POST', '/v1/git/clone', {}, [], 'sse', true),
    shape('fs-directories', 'GET', '/v1/fs/directories', { path: text(2048) }, [], 'http', true),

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

    // Owner-only Settings & machine management routes (blocked for granted members at both tunnel endpoints).
    shape('agent-sign-in-terminal', 'POST', `/v1/agents/${ID_TEXT}/sign-in-terminal`, {}, [], 'http', true),
    shape('git-auto-sync-get', 'GET', '/v1/git-auto-sync', {}, [], 'http', true),
    shape('git-auto-sync-set', 'POST', '/v1/git-auto-sync', {}, [], 'http', true),
    shape('server-update-get', 'GET', '/v1/server-update', {}, [], 'http', true),
    shape('server-update-apply', 'POST', '/v1/server-update', {}, [], 'http', true),
    shape('server-auto-update-get', 'GET', '/v1/server-auto-update', {}, [], 'http', true),
    shape('server-auto-update-set', 'POST', '/v1/server-auto-update', {}, [], 'http', true),
    shape('pull-request-attribution-get', 'GET', '/v1/pull-request-attribution', {}, [], 'http', true),
    shape('pull-request-attribution-set', 'POST', '/v1/pull-request-attribution', {}, [], 'http', true),
    shape('github-get', 'GET', '/v1/github', {}, [], 'http', true),
    shape('github-install', 'POST', '/v1/github/install', {}, [], 'http', true),
    shape('github-sign-in', 'POST', '/v1/github/sign-in', {}, [], 'http', true),
    shape('github-sign-in-cancel', 'POST', '/v1/github/sign-in/cancel', {}, [], 'http', true),
    shape('github-app-get', 'GET', '/v1/github/app', {}, [], 'http', true),
    shape('github-app-authorize', 'POST', '/v1/github/app/authorize', {}, [], 'http', true),
    shape('github-app-authorize-cancel', 'POST', '/v1/github/app/authorize/cancel', {}, [], 'http', true),
    shape('github-app-disconnect', 'POST', '/v1/github/app/disconnect', {}, [], 'http', true),
    shape('gitlab-get', 'GET', '/v1/gitlab', {}, [], 'http', true),
    shape('gitlab-install', 'POST', '/v1/gitlab/install', {}, [], 'http', true),
    shape('gitlab-sign-in', 'POST', '/v1/gitlab/sign-in', {}, [], 'http', true),
    shape('gitlab-sign-in-cancel', 'POST', '/v1/gitlab/sign-in/cancel', {}, [], 'http', true),
    shape('gitlab-hosts-add', 'POST', '/v1/gitlab/hosts', {}, [], 'http', true),
    shape('gitlab-hosts-remove', 'DELETE', '/v1/gitlab/hosts', { host: text(255) }, ['host'], 'http', true),
    shape('skills-briefback-get', 'GET', '/v1/skills/briefback', {}, [], 'http', true),
    shape(
        'skills-briefback-update-get',
        'GET',
        '/v1/skills/briefback/update',
        { fingerprint: text(256) },
        ['fingerprint'],
        'http',
        true
    ),
    shape('skills-briefback-install', 'POST', '/v1/skills/briefback', {}, [], 'http', true),
    shape('mcp-list', 'GET', '/v1/mcp', { projectId: id }, [], 'http', true),
    shape('mcp-provider-config', 'POST', '/v1/mcp/provider-config', {}, [], 'http', true),
    shape('mcp-probe', 'POST', '/v1/mcp/probe', {}, [], 'http', true),
    shape('mcp-oauth-start', 'POST', '/v1/mcp/oauth/start', {}, [], 'http', true),
    shape('mcp-oauth-finish', 'POST', '/v1/mcp/oauth/finish', {}, [], 'http', true),
    shape('mcp-oauth-sign-out', 'POST', '/v1/mcp/oauth/sign-out', {}, [], 'http', true),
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
    if (row.operation === 'annotation-drafts-get' || row.operation === 'annotation-drafts-delete') {
        const projectId = path.split('/')[3];
        const scope = params.get('draftId')?.split(':')[1];
        if (scope !== projectId && scope !== `ask-${projectId}`) return null;
    }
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
    'chat.move',
    'chat.moveToNewWorktree',
    'chat.rename',
    'chat.setMode',
    'chat.setAutopilot',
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
    'run.cancelQuestionTimeout',
    'run.setArchived',
    'run.stopAgents',
    'run.stopBackground',
    'run.answer',
    'run.answerWithNote',
    'run.decide',
    'agent.add',
    'agent.update',
    'agent.signIn',
    'agent.cancelSignIn',
    'agent.submitSignInCode',
    'agent.maintain',
    'agent.remove',
    'agents.installNode',
    'agents.refresh',
    'agents.setSharedSetting',
    'agents.setPermission',
    'agents.setCommitMessageProvider',
    'agents.setChatTitleProvider',
    'skills.setEnabled',
    'mcp.upsert',
    'mcp.setEnabled',
    'mcp.remove',
] as const;

const workspaceCommand = commandSchema.refine(command => {
    if (!(BACKEND_WORKSPACE_COMMAND_TYPES as readonly string[]).includes(command.type)) return false;
    const value = command as unknown as Record<string, unknown>;
    return (
        ['backend', 'aiMember', 'assigneeUserId'].every(key => value[key] === undefined) &&
        !(command.type === 'chat.delete' && command.removeWorkspace) &&
        !(command.type === 'workspace.remove' && command.chatDisposition && !command.expectedChatIds)
    );
});

/** True when the canonical `POST /v1/commands` body requires machine owner authority (`actor.owner === true`). */
export function isOwnerOnlyWorkspaceCommand(raw: string): boolean {
    try {
        const value = JSON.parse(raw) as { type?: unknown; decision?: unknown } | null;
        if (!value || typeof value !== 'object') return false;
        if (value.type === 'project.add' || value.type === 'project.reorder') return true;
        if (value.type === 'run.decide' && value.decision === 'allow_always') return true;
        if (typeof value.type === 'string' && /^(?:agent\.|agents\.|skills\.|mcp\.)/.test(value.type)) return true;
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
        input: serverInputSubmissionSchema.optional(),
    }),
    'server-stop': z.strictObject({
        projectId: z.string().refine(id),
        ...at$,
        name: z.string().min(1).max(100),
    }),
    'annotation-draft-state-put': jsonRecord$,
    'chat-read-put': chatReadUpdateSchema,
    'composer-draft-put': syncedComposerDraftInputSchema,
    'new-chat-draft-put': syncedNewChatDraftInputSchema,
    'project-ui-order-put': projectUiOrderInputSchema,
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
    'chat-pull-requests-link': z.strictObject({
        url: z.string().min(1).max(2048),
        branch: z.string().min(1).max(300).optional(),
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
    'agent-sign-in-terminal': z
        .strictObject({ cols: z.number(), rows: z.number() })
        .refine(value => isTerminalSize(value.cols, value.rows)),
    'git-auto-sync-set': z.strictObject({ enabled: z.boolean(), migrate: z.boolean().optional() }),
    'server-update-apply': z.strictObject({ version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
    'server-auto-update-set': z.strictObject({ enabled: z.boolean() }),
    'pull-request-attribution-set': z.strictObject({ enabled: z.boolean(), migrate: z.boolean().optional() }),
    'github-install': z.strictObject({ tool: z.enum(GITHUB_TOOL_IDS) }),
    'github-sign-in': z.strictObject({}),
    'github-sign-in-cancel': z.strictObject({}),
    'github-app-authorize': z.strictObject({}),
    'github-app-authorize-cancel': z.strictObject({}),
    'github-app-disconnect': z.strictObject({}),
    'gitlab-install': z.strictObject({}),
    'gitlab-sign-in': z.strictObject({ host: z.string().min(1).max(255) }),
    'gitlab-sign-in-cancel': z.strictObject({}),
    'gitlab-hosts-add': z.strictObject({ host: z.string().min(1).max(255) }),
    'skills-briefback-install': z.strictObject({ fingerprint: z.string().min(1).max(256) }),
    'mcp-provider-config': z.strictObject({
        providerId: z.string().min(1).max(64),
        projectId: z.string().refine(id).optional(),
        folderId: z.string().refine(id).optional(),
    }),
    'mcp-probe': z.strictObject({
        id: z.string().min(1).max(200),
        projectId: z.string().refine(id).optional(),
    }),
    'mcp-oauth-start': z.strictObject({
        id: z.string().min(1).max(200),
        projectId: z.string().refine(id).optional(),
        redirectUri: z.string().min(1).max(2000),
    }),
    'mcp-oauth-finish': z.strictObject({
        state: z.string().min(1).max(500),
        code: z.string().max(4000).optional(),
        error: z.string().max(500).optional(),
        errorDescription: z.string().max(2000).optional(),
    }),
    'mcp-oauth-sign-out': z.strictObject({
        id: z.string().min(1).max(200),
        projectId: z.string().refine(id).optional(),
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
