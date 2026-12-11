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
