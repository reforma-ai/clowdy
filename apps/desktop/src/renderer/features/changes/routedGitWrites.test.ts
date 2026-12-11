import { expect, it, vi } from 'vitest';

import { routedGitWrites } from './routedGitWrites';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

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
    const writes = routedGitWrites(workspace);
    expect(seam).toHaveBeenCalledWith('space', 'backend-chat', {
        projectId: 'project',
        chatId: 'native-chat',
        folderId: 'folder',
        workspaceId: null,
    });
    expect(writes.discardGit).toBeUndefined();
    await expect(writes.commitGit!('project', { folderId: 'folder' }, ['a'], 'message')).rejects.toThrow('uncertain');
    await expect(writes.commitGit!('project', { folderId: 'folder' }, ['a'], 'message')).rejects.toThrow(
        'Workspace changed'
    );
    expect(commitGit).toHaveBeenCalledTimes(1);
    expect(discardGit).not.toHaveBeenCalled();
});
