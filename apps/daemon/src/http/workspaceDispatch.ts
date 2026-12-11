import { classifyBackendWorkspaceRoute, parseBackendWorkspaceBody } from '@clowdy/protocol';

import { CommandError, conflict, invalid } from '../errors';
import { failure } from './responses';

import type { BackendWorkspaceOperation } from '@clowdy/protocol';
import type { ChatWorkspaceContext } from '../backend/worker/workspaceContext';
import type { Route } from './routes';

export interface NativeWorkspaceRequestContext {
    workspace: ChatWorkspaceContext;
    admission?: () => Promise<() => void>;
    constraints?: { expectedHead?: string; targetCommit?: string; localOnly?: boolean };
}
interface Entry {
    suffix: string;
    operation: BackendWorkspaceOperation;
    method: 'GET' | 'POST' | 'DELETE';
    kind: 'read' | 'queued-mutation';
}
const read = (suffix: string, operation: BackendWorkspaceOperation): Entry => ({
    suffix,
    operation,
    method: 'GET',
    kind: 'read',
});
const write = (suffix: string, operation: BackendWorkspaceOperation, method: 'POST' | 'DELETE' = 'POST'): Entry => ({
    suffix,
    operation,
    method,
    kind: 'queued-mutation',
});
/** Legacy aliases map to native semantics here; there is no destination or arbitrary native operation in a request. */
const POLICY: Partial<Record<BackendWorkspaceOperation, Entry>> = {
    'chat-git-stash-inspect': { ...write('stash', 'git-stash'), kind: 'read' },
    'chat-git-stash-recover': write('stash', 'git-stash'),
    'chat-git-stash-restore': write('stash', 'git-stash'),
    'chat-git-stash-delete': write('stash', 'git-stash'),
    'chat-worktree-comparison-base': write('comparison-base', 'workspace-command'),
    'chat-git-head': read('head', 'git-head'),
    'chat-git-status': read('status', 'git-status'),
    'chat-git-changes': read('changes', 'git-changes'),
    'chat-git-branches': read('branches', 'git-branches'),
    'chat-git-file': read('file', 'git-file'),
    'chat-git-viewed': read('viewed', 'git-viewed'),
    'chat-git-viewed-set': write('viewed', 'git-viewed-set'),
    'chat-git-viewed-clear': write('viewed', 'git-viewed-clear', 'DELETE'),
    'chat-git-commit': write('commit', 'git-commit'),
    'chat-git-discard': write('discard', 'git-discard'),
    'chat-git-branch-create': write('branch-create', 'git-branch-create'),
    'chat-git-branch-delete': write('branch-delete', 'git-branch-delete'),
    'chat-git-branch-delete-preview': { ...write('branch-delete', 'git-branch-delete'), kind: 'read' },
    'chat-git-switch-dirty': write('switch', 'git-switch'),
    'chat-git-switch-local': write('switch', 'git-switch'),
};
export interface NativeWorkspaceRequest {
    route: { operation: BackendWorkspaceOperation; method: string; target: string; transport: string };
    body?: string;
    admit?: () => Promise<void>;
}
export type NativeWorkspaceDispatch = (
    request: NativeWorkspaceRequest,
    context: ChatWorkspaceContext
) => Promise<Response>;

/** Internal only: native handlers receive canonical place + queued admission, never authority from headers. */
export function nativeWorkspaceDispatcher(routes: readonly Route[]): NativeWorkspaceDispatch {
    return async (input, context) => {
        try {
            const original = classifyBackendWorkspaceRoute(
                input.route.method,
                input.route.target,
                input.route.transport
            );
            const row = POLICY[input.route.operation];
            if (!row || original?.operation !== input.route.operation)
                throw invalid('This native workspace operation is not supported');
            context.assertCurrent();
            const binding = context.binding;
            let body: Record<string, unknown> | undefined;
            if (input.body !== undefined) {
                const canonical = parseBackendWorkspaceBody(input.route.operation, input.body);
                if (!canonical) throw invalid('Invalid workspace request');
                body = JSON.parse(canonical);
                const at = {
                    projectId: binding.projectId,
                    chatId: binding.chatId,
                    folderId: binding.folder.id,
                    workspaceId: binding.workspace?.id ?? null,
                };
                for (const key of Object.keys(at))
                    if ((body!.expectedPlace as Record<string, unknown>)?.[key] !== at[key as keyof typeof at])
                        throw invalid('Workspace changed');
            } else if (row.method !== 'GET') throw invalid('Workspace body required');
            if (row.kind === 'queued-mutation' && !input.admit) throw invalid('Mutation admission required');
            const constraints = {
                expectedHead: body?.expectedHead as string | undefined,
                targetCommit: body?.targetCommit as string | undefined,
                localOnly: true,
            };
            const query = new URLSearchParams(new URL(input.route.target, 'http://native-workspace').search);
            const at = { folderId: binding.folder.id, ...(binding.workspace && { workspaceId: binding.workspace.id }) };
            if (row.method === 'GET' || row.method === 'DELETE')
                for (const [key, value] of Object.entries(at)) query.set(key, value);
            let nativeBody: string | undefined;
            if (input.route.operation === 'chat-worktree-comparison-base') {
                if (!binding.workspace || body?.expectedBase !== (binding.workspace.comparisonBase ?? null))
                    throw conflict('The comparison base changed');
            }
            if (body && row.method === 'DELETE') {
                query.set('scope', body.scope as string);
                query.set('path', body.path as string);
            } else if (body) {
                const { expectedPlace: _, expectedHead: _head, targetCommit: _target, ...fields } = body;
                if (input.route.operation === 'chat-git-stash-recover') fields.action = 'list';
                if (input.route.operation === 'chat-git-stash-restore') fields.action = 'restore';
                if (input.route.operation === 'chat-git-stash-delete') fields.action = 'delete';
                if (input.route.operation === 'chat-git-branch-delete-preview') fields.action = 'preview';
                if (input.route.operation === 'chat-git-branch-delete') fields.action = 'delete';
                nativeBody =
                    parseBackendWorkspaceBody(
                        row.operation,
                        JSON.stringify(
                            input.route.operation === 'chat-worktree-comparison-base'
                                ? {
                                      type: 'workspace.setComparisonBase',
                                      requestId: crypto.randomUUID(),
                                      projectId: binding.projectId,
                                      workspaceId: binding.workspace!.id,
                                      baseBranch: body.baseBranch,
                                  }
                                : { ...fields, ...at }
                        )
                    ) ?? undefined;
                if (!nativeBody) throw invalid('Invalid native workspace body');
            }
            const target =
                row.operation === 'workspace-command'
                    ? '/v1/commands'
                    : `/v1/projects/${binding.projectId}/git/${row.suffix}${query.size ? `?${query}` : ''}`;
            if (classifyBackendWorkspaceRoute(row.method, target, 'http')?.operation !== row.operation)
                throw invalid('Invalid native workspace target');
            const url = new URL(target, 'http://native-workspace');
            const route = routes.find(
                candidate => candidate.method === row.method && candidate.pattern.test(url.pathname)
            );
            if (!route) throw invalid('Native workspace handler unavailable');
            const request = new Request(url, {
                method: row.method,
                headers: {
                    'x-clowdy-machine-workspace': '1',
                    ...(nativeBody && { 'content-type': 'application/json' }),
                },
                ...(nativeBody && { body: nativeBody }),
            });
            const response = await route.handle(request, url, route.pattern.exec(url.pathname)!.slice(1), {
                workspace: context,
                ...(row.kind === 'queued-mutation' && { admission: context.admission(input.admit) }),
                constraints,
            });
            const bytes = await response.arrayBuffer();
            if (row.kind === 'read') context.assertCurrent();
            return new Response(bytes, { status: response.status, headers: response.headers });
        } catch (error) {
            if (error instanceof DOMException && error.name === 'AbortError') throw error;
            if (error instanceof CommandError) return failure(error.code, error.message, error.details);
            console.error('[clowdy] Native workspace request failed:', error);
            return failure('internal', 'The daemon failed to handle the request');
        }
    };
}
