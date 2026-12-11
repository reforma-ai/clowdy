import { TransportError } from './transport';

import type { ChatWorkspaceScope } from '../features/sidePanel/workspaceTarget';
import type { PlaceRef, Transport } from './transport';

type WithoutPlace<T> = T extends unknown ? Omit<T, 'expectedPlace'> : never;
type StashInspection = WithoutPlace<import('@clowdy/protocol').BackendChatStashInspect>;

const facades = new WeakMap<ChatWorkspaceScope, Transport>();

/** Native-shaped selected-place operations; unsupported methods never reach a window transport */
export function selectedWorkspaceTransport(scope: ChatWorkspaceScope): Transport {
    const cached = facades.get(scope);
    if (cached) return cached;
    const { target } = scope;
    const source = target.transport;
    const expectedPlace = {
        projectId: target.projectId,
        chatId: target.bindingChatId ?? '',
        folderId: target.place.folder.id,
        workspaceId: target.place.workspace?.id ?? null,
    };
    const place: PlaceRef = {
        folderId: expectedPlace.folderId,
        ...(expectedPlace.workspaceId && { workspaceId: expectedPlace.workspaceId }),
    };
    const available = () => {
        if (!scope.isAvailable()) throw new Error('Workspace changed; reopen the workspace before continuing');
        if (!target.bindingChatId) throw new Error('Workspace unavailable');
    };
    const allowed = (operation: string) => {
        available();
        if (!target.operations?.includes(operation)) throw new Error('Workspace operation unavailable');
    };
    const exact = (project: unknown, at: unknown) => {
        const ref = at as PlaceRef | undefined;
        if (project !== target.projectId || ref?.folderId !== place.folderId || ref?.workspaceId !== place.workspaceId)
            throw new Error('Workspace selection changed');
    };
    const methods: Partial<Transport> = {};
    let busy = false;
    // The dispatcher erases heterogeneous call tuples after each method is explicitly registered.
    const register = (
        name: keyof Transport,
        operation: string | ((args: unknown[]) => string),
        action: (...args: any[]) => any,
        mutation = false
    ) => {
        (methods as Record<string, unknown>)[name] = async (...args: unknown[]) => {
            allowed(typeof operation === 'string' ? operation : operation(args));
            exact(args[0], args[1]);
            // Server actions have their own per-entry pending state; they do not share the Git write latch.
            const gitWrite = mutation && name !== 'startServer' && name !== 'stopServer';
            if (gitWrite && busy) throw new Error('A Git operation is running');
            if (gitWrite) busy = true;
            try {
                const result = await action(...args);
                available();
                return result;
            } catch (error) {
                if (error instanceof TransportError && [404, 409, 503].includes(error.status ?? 0))
                    target.checkWorkspace?.();
                if (
                    mutation &&
                    (!scope.isAvailable() ||
                        !(error instanceof TransportError) ||
                        [0, 502, 503, 504].includes(error.status ?? 0))
                )
                    throw new Error('Operation outcome is uncertain; refresh the worktree before trying again');
                throw error;
            } finally {
                if (gitWrite) busy = false;
            }
        };
    };
    const reads = source.chatGitReads?.(target.spaceId, target.chatId);
    if (reads)
        for (const [name, suffix] of Object.entries({
            getGitHead: 'head',
            getGitStatus: 'status',
            getGitChanges: 'changes',
            getGitBranches: 'branches',
            getGitFile: 'file',
            getGitViewed: 'viewed',
        }))
            register(name as keyof Transport, `chat-git-${suffix}`, reads[name as keyof typeof reads]);
    const viewed =
        target.operations?.includes('chat-git-viewed-set') && target.operations.includes('chat-git-viewed-clear')
            ? source.chatGitViewedWrites?.(target.spaceId, target.chatId, expectedPlace)
            : undefined;
    if (viewed) {
        register('setGitViewed', 'chat-git-viewed-set', viewed.setGitViewed, true);
        register('clearGitViewed', 'chat-git-viewed-clear', viewed.clearGitViewed, true);
    }
    const selected = source.chatGitSelectedWrites?.(target.spaceId, target.chatId, expectedPlace);
    if (selected) {
        register('commitGit', 'chat-git-commit', selected.commitGit, true);
        register('discardGit', 'chat-git-discard', selected.discardGit, true);
    }
    const servers = source.chatServers?.(target.spaceId, target.chatId, expectedPlace);
    if (servers) {
        register('listServers', 'chat-server-list', servers.listServers);
        register('startServer', 'chat-server-start', servers.startServer, true);
        register('stopServer', 'chat-server-stop', servers.stopServer, true);
    }
    const branches = () => source.chatBranchWrites?.(target.spaceId, target.chatId, expectedPlace, '');
    register(
        'deleteGitBranch',
        'chat-git-branch-delete-preview',
        async (project, ref, request) => {
            allowed(request.action === 'preview' ? 'chat-git-branch-delete-preview' : 'chat-git-branch-delete');
            const port = branches();
            if (!port) throw new Error('Branch operations unavailable');
            return port.deleteGitBranch(project, ref, request);
        },
        true
    );
    const status = async () => {
        allowed('chat-git-status');
        const result = await reads?.getGitStatus(target.projectId, place);
        available();
        if (!result?.isRepository || result.head.kind === 'unborn') throw new Error('A committed HEAD is required');
        return result;
    };
    const inspectStash = async (request: StashInspection) => {
        if (!source.chatStashInspect) throw new Error('Stash inspection unavailable');
        return source.chatStashInspect(target.spaceId, target.chatId, {
            expectedPlace,
            ...request,
        } as import('@clowdy/protocol').BackendChatStashInspect);
    };
    register('listGitStashes', 'chat-git-stash-inspect', async () => {
        const result = await inspectStash({ action: 'list' });
        if (!('stashes' in result)) throw new TransportError('The daemon answered no stashes', 502);
        return result.stashes;
    });
    register('getGitStashDiff', 'chat-git-stash-inspect', async (_project, _place, stash) => {
        const result = await inspectStash({ action: 'files', branch: stash.branch, oid: stash.oid });
        if (!('diff' in result)) throw new TransportError('The daemon answered no diff', 502);
        return result;
    });
    register('getGitStashFile', 'chat-git-stash-inspect', async (_project, _place, stash, path) => {
        const result = await inspectStash({ action: 'file', branch: stash.branch, oid: stash.oid, path });
        if (!('sides' in result)) throw new TransportError('The daemon answered no file', 502);
        return result.sides;
    });
    for (const action of ['restore', 'delete'] as const)
        register(
            action === 'restore' ? 'restoreGitStash' : 'deleteGitStash',
            `chat-git-stash-${action}`,
            async (_project, _place, stash) => {
                const current = await status();
                if (current.head.kind === 'unborn' || !source.chatStashMutate)
                    throw new Error('Stash mutation unavailable');
                allowed(`chat-git-stash-${action}`);
                return source.chatStashMutate(target.spaceId, target.chatId, action, {
                    expectedPlace,
                    expectedHead: current.head.commit,
                    branch: stash.branch,
                    oid: stash.oid,
                });
            },
            true
        );
    register(
        'createGitBranch',
        'chat-git-branch-create',
        async (project, ref, branch, create) => {
            const current = await status();
            if (current.head.kind === 'unborn') throw new Error('A committed HEAD is required');
            const port = source.chatBranchWrites?.(target.spaceId, target.chatId, expectedPlace, current.head.commit);
            available();
            if (!port) throw new Error('Branch creation unavailable');
            return port.createGitBranch(project, ref, branch, create);
        },
        true
    );
    const dirtyChoices = new Map<string, { head: string; tip: string }>();
    register(
        'switchGitBranch',
        args => (args[4] ? 'chat-git-switch-dirty' : 'chat-git-switch-local'),
        async (_project, _ref, branch, create, dirtyPolicy) => {
            if (create) throw new TransportError('Create-and-switch is unavailable', 409);
            if (dirtyPolicy !== undefined && dirtyPolicy !== 'leave' && dirtyPolicy !== 'carry')
                throw new TransportError('Invalid dirty policy', 400);
            const current = await status();
            if (current.merging || current.rebasing || current.head.kind === 'unborn')
                throw new TransportError('Finish the current Git operation before switching', 409);
            allowed('chat-git-branches');
            const listing = await reads?.getGitBranches(target.projectId, place);
            if (!listing?.isRepository || !listing.local.some(local => local.name === branch))
                throw new Error('Select an existing local branch');
            allowed('chat-git-branch-delete-preview');
            const preview = await branches()?.deleteGitBranch(target.projectId, place, { action: 'preview', branch });
            if (preview?.state !== 'preview' || !preview.localCommit) throw new Error('Local branch tip unavailable');
            if (dirtyPolicy) {
                allowed('chat-git-switch-dirty');
                const pinned = dirtyChoices.get(branch) ?? { head: current.head.commit, tip: preview.localCommit };
                dirtyChoices.delete(branch);
                if (!source.chatSwitchDirty) throw new TransportError('Dirty switching unavailable', 501);
                return source.chatSwitchDirty(target.spaceId, target.chatId, {
                    expectedPlace,
                    branch,
                    expectedHead: pinned.head,
                    targetCommit: pinned.tip,
                    dirtyPolicy,
                });
            }
            if (current.entries.length) {
                if (!target.operations?.includes('chat-git-switch-dirty') || !source.chatSwitchDirty)
                    throw new TransportError('Commit or discard changes before switching', 409);
                dirtyChoices.clear();
                dirtyChoices.set(branch, { head: current.head.commit, tip: preview.localCommit });
                throw new TransportError(
                    'Choose what happens to your changes',
                    409,
                    `${current.entries.length} files changed`,
                    { reason: 'dirty_choice_required' }
                );
            }
            dirtyChoices.clear();
            if (!source.chatSwitchLocal) throw new TransportError('Clean switching unavailable', 501);
            allowed('chat-git-switch-local');
            return source.chatSwitchLocal(target.spaceId, target.chatId, {
                expectedPlace,
                branch,
                expectedHead: current.head.commit,
                targetCommit: preview.localCommit,
            });
        },
        true
    );
    let comparisonBase = target.place.workspace?.comparisonBase ?? null;
    methods.command = async command => {
        allowed('chat-worktree-comparison-base');
        if (
            command.type !== 'workspace.setComparisonBase' ||
            command.projectId !== target.projectId ||
            !expectedPlace.workspaceId ||
            command.workspaceId !== expectedPlace.workspaceId
        )
            throw new TransportError('Only the bound worktree comparison base can be changed', 409);
        if (busy) throw new TransportError('A Git operation is running', 409);
        if (!source.chatComparisonBase) throw new TransportError('Comparison base changes unavailable', 501);
        busy = true;
        try {
            const result = await source.chatComparisonBase(target.spaceId, target.chatId, {
                expectedPlace,
                expectedBase: comparisonBase,
                baseBranch: command.baseBranch,
            });
            available();
            if (result.ok) {
                const base = (result.data as { baseBranch?: unknown } | null)?.baseBranch;
                if (typeof base !== 'string')
                    throw new TransportError('Comparison base outcome unavailable; refresh the workspace', 502);
                comparisonBase = base;
            }
            return result;
        } catch (error) {
            if (
                !scope.isAvailable() ||
                !(error instanceof TransportError) ||
                [0, 502, 503, 504].includes(error.status ?? 0)
            )
                throw new Error('Comparison base outcome is uncertain; refresh the workspace before trying again');
            throw error;
        } finally {
            busy = false;
        }
    };
    const facade = new Proxy(methods, {
        get: (object, key) =>
            Reflect.get(object, key) ??
            (() => {
                throw new Error('Workspace operation unavailable');
            }),
    }) as Transport;
    facades.set(scope, facade);
    return facade;
}
