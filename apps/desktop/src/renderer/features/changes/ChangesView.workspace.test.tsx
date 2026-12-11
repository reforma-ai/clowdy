// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { ChangesView } from './ChangesView';

import type { ChatWorkspaceScope } from '../sidePanel/workspaceTarget';

vi.mock('./useBoxWidth', () => ({ useBoxWidth: () => [() => undefined, 900] }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it.each([undefined, [], ['chat-git-viewed-set'], ['chat-git-viewed-set', 'chat-git-viewed-clear']])(
    'gates viewed writes by negotiated operations %j without a local project',
    async operations => {
        const status = vi.fn(async () => ({ isRepository: false }));
        const changes = vi.fn(async () => ({ isRepository: false }));
        const reads = { getGitStatus: status, getGitChanges: changes, getGitViewed: async () => [] };
        const chatGitReads = vi.fn(() => reads);
        const chatGitViewedWrites = vi.fn(() => ({ setGitViewed: vi.fn(), clearGitViewed: vi.fn() }));
        const workspace = {
            isAvailable: () => true,
            target: {
                projectId: 'remote-project',
                bindingChatId: 'native-chat',
                operations: ['chat-git-status', 'chat-git-changes', 'chat-git-viewed', ...(operations ?? [])],
                spaceId: 'space',
                chatId: 'backend-chat',
                machineId: 'remote-machine',
                place: { folder: { id: 'remote-folder', path: '/remote' } },
                transport: { chatGitReads, chatGitViewedWrites },
            },
        } as unknown as ChatWorkspaceScope;
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        try {
            await act(async () => {
                root.render(
                    <ChangesView
                        workspace={workspace}
                        projectId={workspace.target.projectId}
                        place={workspace.target.place}
                    />
                );
            });
            if (operations?.includes('chat-git-viewed-clear'))
                expect(chatGitViewedWrites).toHaveBeenCalledWith('space', 'backend-chat', {
                    projectId: 'remote-project',
                    chatId: 'native-chat',
                    folderId: 'remote-folder',
                    workspaceId: null,
                });
            else expect(chatGitViewedWrites).not.toHaveBeenCalled();
            expect(chatGitReads).toHaveBeenCalledWith('space', 'backend-chat');
            expect(status).toHaveBeenCalledWith('remote-project', { folderId: 'remote-folder' });
            expect(container.textContent).not.toContain('remote-machine');
            expect(container.querySelector('[aria-label="Source control"]')).not.toBeNull();
        } finally {
            await act(async () => root.unmount());
            container.remove();
        }
    }
);
