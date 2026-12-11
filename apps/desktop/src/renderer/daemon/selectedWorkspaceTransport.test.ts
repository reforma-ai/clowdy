import { expect, it, vi } from 'vitest';

import { selectedWorkspaceTransport } from './selectedWorkspaceTransport';

import type { ChatWorkspaceScope } from '../features/sidePanel/workspaceTarget';

it('pins native binding, gates operations and refuses retired scopes without replay', async () => {
    let available = true;
    const commitGit = vi.fn(async () => {
        available = false;
        return { sha: 'abc' };
    });
    const discardGit = vi.fn();
    const seam = vi.fn(() => ({ commitGit, discardGit }));
    const workspace = {
        isAvailable: () => available,
        target: {
            projectId: 'project',
            chatId: 'backend-chat',
            bindingChatId: 'native-chat',
            spaceId: 'space',
            place: { folder: { id: 'folder' } },
            operations: ['chat-git-commit'],
            transport: { chatGitSelectedWrites: seam },
        },
    } as unknown as ChatWorkspaceScope;
    const writes = selectedWorkspaceTransport(workspace);
    expect(seam).toHaveBeenCalledWith('space', 'backend-chat', {
        projectId: 'project',
        chatId: 'native-chat',
        folderId: 'folder',
        workspaceId: null,
    });
    await expect(writes.discardGit('project', { folderId: 'folder' }, ['a'])).rejects.toThrow('unavailable');
    await expect(writes.commitGit!('project', { folderId: 'folder' }, ['a'], 'message')).rejects.toThrow('uncertain');
    await expect(writes.commitGit!('project', { folderId: 'folder' }, ['a'], 'message')).rejects.toThrow(
        'Workspace changed'
    );
    expect(commitGit).toHaveBeenCalledTimes(1);
    expect(discardGit).not.toHaveBeenCalled();
});

it('inspects immutable stash state without recovery and pins HEAD for explicit stash mutations', async () => {
    const chatStashInspect = vi.fn(
        async (_space: string, _chat: string, request: import('@clowdy/protocol').BackendChatStashInspect) =>
            request.action === 'list'
                ? { stashes: [] }
                : request.action === 'file'
                  ? { sides: { state: 'binary' } }
                  : { files: ['a'], diff: 'patch' }
    );
    const chatStashMutate = vi.fn(async () => {});
    let available = true;
    const workspace = {
        isAvailable: () => available,
        target: {
            projectId: 'project',
            bindingChatId: 'native',
            spaceId: 'space',
            chatId: 'backend',
            place: { folder: { id: 'folder' } },
            operations: [
                'chat-git-stash-inspect',
                'chat-git-stash-restore',
                'chat-git-stash-delete',
                'chat-git-status',
            ],
            transport: {
                chatStashInspect,
                chatStashMutate,
                chatGitReads: () => ({
                    getGitStatus: async () => ({
                        isRepository: true,
                        head: { kind: 'branch', name: 'topic', commit: 'head' },
                        entries: [],
                    }),
                }),
            },
        },
    } as unknown as ChatWorkspaceScope;
    const transport = selectedWorkspaceTransport(workspace);
    const place = { folderId: 'folder' };
    const stash = { branch: 'topic', oid: 'snapshot' } as import('@clowdy/protocol').GitManagedStash;
    await transport.listGitStashes('project', place);
    await transport.getGitStashDiff('project', place, stash);
    await transport.getGitStashFile('project', place, stash, 'a');
    expect(chatStashInspect.mock.calls.map(call => call[2])).toEqual([
        {
            expectedPlace: { projectId: 'project', chatId: 'native', folderId: 'folder', workspaceId: null },
            action: 'list',
        },
        {
            expectedPlace: { projectId: 'project', chatId: 'native', folderId: 'folder', workspaceId: null },
            action: 'files',
            branch: 'topic',
            oid: 'snapshot',
        },
        {
            expectedPlace: { projectId: 'project', chatId: 'native', folderId: 'folder', workspaceId: null },
            action: 'file',
            branch: 'topic',
            oid: 'snapshot',
            path: 'a',
        },
    ]);
    expect(chatStashMutate).not.toHaveBeenCalled();
    await transport.restoreGitStash('project', place, stash);
    await transport.deleteGitStash('project', place, stash);
    expect(chatStashMutate.mock.calls).toEqual(
        ['restore', 'delete'].map(action => [
            'space',
            'backend',
            action,
            {
                expectedPlace: { projectId: 'project', chatId: 'native', folderId: 'folder', workspaceId: null },
                expectedHead: 'head',
                branch: 'topic',
                oid: 'snapshot',
            },
        ])
    );
    available = false;
    await expect(transport.deleteGitStash('project', place, stash)).rejects.toThrow('Workspace changed');
    expect(chatStashMutate).toHaveBeenCalledTimes(2);
});

it.each(['leave', 'carry'] as const)(
    'uses native dirty choice and pins both revisions for %s without retrying partial failure',
    async policy => {
        const { BranchSwitch } = await import('../features/changes/BranchSwitch');
        const { PlaceFacts } = await import('../features/changes/gitFacts');
        const { TransportError } = await import('./transport');
        let head = 'original';
        const chatSwitchDirty = vi.fn(async () => {
            throw new TransportError('Switch failed after saving', 409, undefined, {
                reason: 'stash_switch_failed',
                branch: 'source',
            });
        });
        const chatSwitchLocal = vi.fn();
        const workspace = {
            isAvailable: () => true,
            target: {
                projectId: 'project',
                bindingChatId: 'native',
                spaceId: 'space',
                chatId: 'backend',
                place: { folder: { id: 'folder' } },
                operations: [
                    'chat-git-status',
                    'chat-git-branches',
                    'chat-git-branch-delete-preview',
                    'chat-git-switch-local',
                    'chat-git-switch-dirty',
                ],
                transport: {
                    chatSwitchDirty,
                    chatSwitchLocal,
                    chatGitReads: () => ({
                        getGitStatus: async () => ({
                            isRepository: true,
                            head: { kind: 'branch', name: 'source', commit: head },
                            entries: [{ path: 'a' }],
                        }),
                        getGitBranches: async () => ({ isRepository: true, local: [{ name: 'target' }], remote: [] }),
                    }),
                    chatBranchWrites: () => ({
                        deleteGitBranch: async () => ({ state: 'preview', branch: 'target', localCommit: 'tip' }),
                    }),
                },
            },
        } as unknown as ChatWorkspaceScope;
        const transport = selectedWorkspaceTransport(workspace);
        const facts = new PlaceFacts({ projectId: 'project', folderId: 'folder' }, transport);
        const model = new BranchSwitch(facts, transport, vi.fn());
        const first = await model.switchTo('target');
        expect(first.ok).toBe(false);
        expect(model.choice?.branch).toBe('target');
        expect(chatSwitchDirty).not.toHaveBeenCalled();
        expect(chatSwitchLocal).not.toHaveBeenCalled();
        head = 'changed-during-confirmation';
        const outcome = await model.choose(policy);
        expect(chatSwitchDirty.mock.calls).toEqual([
            [
                'space',
                'backend',
                {
                    expectedPlace: { projectId: 'project', chatId: 'native', folderId: 'folder', workspaceId: null },
                    branch: 'target',
                    expectedHead: 'original',
                    targetCommit: 'tip',
                    dirtyPolicy: policy,
                },
            ],
        ]);
        expect(outcome).toMatchObject({ ok: false, failure: { hint: 'Your changes are kept in the stash of source' } });
    }
);

it('changes only the bound worktree comparison base with the last confirmed metadata precondition', async () => {
    const chatComparisonBase = vi.fn(
        async (_space: string, _chat: string, request: import('@clowdy/protocol').BackendChatComparisonBase) => ({
            ok: true,
            requestId: 'request',
            data: { baseBranch: request.baseBranch },
        })
    );
    let available = true;
    const scope = {
        isAvailable: () => available,
        target: {
            projectId: 'project',
            bindingChatId: 'native',
            spaceId: 'space',
            chatId: 'backend',
            place: { folder: { id: 'folder' }, workspace: { id: 'tree', comparisonBase: 'main' } },
            operations: ['chat-worktree-comparison-base'],
            transport: { chatComparisonBase },
        },
    } as unknown as ChatWorkspaceScope;
    const transport = selectedWorkspaceTransport(scope);
    await expect(
        transport.command({
            type: 'workspace.setComparisonBase',
            projectId: 'project',
            workspaceId: 'wrong',
            baseBranch: 'next',
        })
    ).rejects.toThrow('bound worktree');
    const change = (baseBranch: string) =>
        transport.command({
            type: 'workspace.setComparisonBase',
            projectId: 'project',
            workspaceId: 'tree',
            baseBranch,
        });
    await change('next');
    await change('release');
    expect(chatComparisonBase.mock.calls.map(call => call[2])).toEqual([
        {
            expectedPlace: { projectId: 'project', chatId: 'native', folderId: 'folder', workspaceId: 'tree' },
            expectedBase: 'main',
            baseBranch: 'next',
        },
        {
            expectedPlace: { projectId: 'project', chatId: 'native', folderId: 'folder', workspaceId: 'tree' },
            expectedBase: 'next',
            baseBranch: 'release',
        },
    ]);
    available = false;
    await expect(change('other')).rejects.toThrow('Workspace changed');
    expect(chatComparisonBase).toHaveBeenCalledTimes(2);
});
