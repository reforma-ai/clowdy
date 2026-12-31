import { describe, expect, it, vi } from 'vitest';

import { UiStore } from '../../stores/UiStore';
import { newChatDefaults } from '../chats/newChatDefaults';
import { openNewChat, startNewChat } from './openNewChat';

import type { ProjectState } from '../../stores/ProjectState';
import type { DaemonProjectBinding } from '../../stores/RootStore';

describe('folder new chat', () => {
    it('uses the new worktree default before the project has loaded and preserves an open draft', () => {
        const ui = new UiStore().forProject('p');
        newChatDefaults.setWorktree('new');
        try {
            openNewChat(undefined, ui);
            expect(ui.draftWorkspace).toEqual({ mode: 'new' });
            ui.setDraftWorkspace(null);
            openNewChat(undefined, ui);
            expect(ui.draftWorkspace).toBeNull();
        } finally {
            newChatDefaults.setWorktree('last');
        }
    });

    it('opens the folder checkout while preserving the worktree draft', () => {
        const ui = new UiStore().forProject('p');
        const project = { project: { folders: [{ id: 'main', path: '/project' }] } } as ProjectState;
        ui.openDraft([], null, { mode: 'existing', path: '/worktree' });
        const worktreeDraft = ui.draftId;

        openNewChat(project, ui, 'main');

        expect(ui.draftWorkspace).toBeNull();
        expect(ui.draftId).not.toBe(worktreeDraft);
        expect(ui.newChatDrafts.get(worktreeDraft!)?.workspace).toEqual({ mode: 'existing', path: '/worktree' });

        const checkoutDraft = ui.draftId;
        openNewChat(project, ui, 'main');
        expect(ui.draftId).toBe(checkoutDraft);
    });

    it('falls back to New worktree when a project has no chats unless Folder checkout is selected', () => {
        const emptyProject = {
            project: { folders: [{ id: 'main', path: '/project' }] },
            chats: new Map(),
            chatList: [],
            runs: new Map(),
        } as unknown as ProjectState;
        const previous = newChatDefaults.worktree;
        try {
            for (const mode of ['last', 'current', 'new'] as const) {
                const ui = new UiStore().forProject('p');
                newChatDefaults.setWorktree(mode);
                openNewChat(emptyProject, ui);
                expect(ui.draftWorkspace).toEqual({ mode: 'new' });
                expect(ui.draftWorkspaceAutomatic).toBe(true);
            }

            const mainUi = new UiStore().forProject('p');
            newChatDefaults.setWorktree('main');
            openNewChat(emptyProject, mainUi);
            expect(mainUi.draftWorkspace).toBeNull();
            expect(mainUi.draftWorkspaceAutomatic).toBe(false);
        } finally {
            newChatDefaults.setWorktree(previous);
        }
    });
});

describe('startNewChat with Last used', () => {
    const project = {
        project: {
            id: 'p',
            folders: [
                { id: 'main', path: '/project' },
                { id: 'api', path: '/project/api' },
            ],
        },
        chats: new Map(),
        chatList: [],
        runs: new Map(),
    } as unknown as ProjectState;

    const makeRoot = (
        uiStore: UiStore,
        remembered: ReturnType<NonNullable<Parameters<typeof startNewChat>[0]['lastSpaceChatPlace']>>
    ) => {
        const localBinding = { daemonId: 'local', state: project } as unknown as DaemonProjectBinding;
        return {
            selectedProjectId: 'p',
            selectedProject: project,
            ui: uiStore,
            activePlaceBinding: vi.fn(() => localBinding),
            requestedDaemonId: vi.fn(() => 'local'),
            lastSpaceChatPlace: vi.fn(() => remembered),
        };
    };

    it('reopens the remembered remote device, folder, and new worktree mode', () => {
        const uiStore = new UiStore();
        const remoteBinding = {
            daemonId: 'enrolled:cloud:m_server',
            state: project,
        } as unknown as DaemonProjectBinding;
        newChatDefaults.setWorktree('last');
        startNewChat(
            makeRoot(uiStore, {
                binding: remoteBinding,
                daemonId: remoteBinding.daemonId,
                folderId: 'api',
                workspace: { mode: 'new' as const },
            })
        );

        const ui = uiStore.forProject('p');
        expect(ui.draft).toBe(true);
        expect(ui.draftDaemonId).toBe('enrolled:cloud:m_server');
        expect(ui.draftFolderId).toBe('api');
        expect(ui.draftWorkspace).toEqual({ mode: 'new' });
    });

    it('reopens the remembered existing worktree or main checkout', () => {
        const uiStore = new UiStore();
        const localBinding = { daemonId: 'local', state: project } as unknown as DaemonProjectBinding;
        newChatDefaults.setWorktree('last');

        startNewChat(
            makeRoot(uiStore, {
                binding: localBinding,
                daemonId: 'local',
                folderId: null,
                workspace: { mode: 'existing', path: '/wt/feat' },
            })
        );
        expect(uiStore.forProject('p').draftWorkspace).toEqual({ mode: 'existing', path: '/wt/feat' });

        uiStore.forProject('p').openChat(null);
        startNewChat(
            makeRoot(uiStore, {
                binding: localBinding,
                daemonId: 'local',
                folderId: null,
                workspace: null,
            })
        );
        expect(uiStore.forProject('p').draftWorkspace).toBeNull();
    });

    it('keeps new worktree mode on the fallback device when the remembered device is unavailable', () => {
        const uiStore = new UiStore();
        newChatDefaults.setWorktree('last');

        startNewChat(
            makeRoot(uiStore, {
                binding: undefined,
                daemonId: undefined,
                folderId: null,
                workspace: { mode: 'new' as const },
            })
        );

        const ui = uiStore.forProject('p');
        expect(ui.draftDaemonId).toBe('local');
        expect(ui.draftFolderId).toBeNull();
        expect(ui.draftWorkspace).toEqual({ mode: 'new' });
    });

    it('handles an empty backend-only project shell when the remembered device is unavailable', () => {
        const uiStore = new UiStore();
        newChatDefaults.setWorktree('last');
        const emptyShell = {
            project: { id: 'p', folders: [] },
            chats: new Map(),
            chatList: [],
            runs: new Map(),
        } as unknown as ProjectState;

        startNewChat({
            selectedProjectId: 'p',
            selectedProject: emptyShell,
            ui: uiStore,
            activePlaceBinding: vi.fn(() => undefined),
            requestedDaemonId: vi.fn(() => undefined),
            lastSpaceChatPlace: vi.fn(() => ({
                binding: undefined,
                daemonId: undefined,
                folderId: null,
                workspace: { mode: 'new' as const },
            })),
        });

        const ui = uiStore.forProject('p');
        expect(ui.draftFolderId).toBeNull();
        expect(ui.draftWorkspace).toEqual({ mode: 'new' });
    });
});
