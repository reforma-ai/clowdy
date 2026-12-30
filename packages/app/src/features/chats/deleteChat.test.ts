// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_WORKSPACE_CHAT_ID, withFixtureWorkspace } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { RootStore } from '../../stores';
import { gitAutoSyncOf } from '../changes/gitAutoSync';
import { deleteChat, deleteMessage } from './deleteChat';

import type { Chat, ChatWorkspaceRemoval } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: vi.fn(),
}));
// A refusal or warning is a toast, which has no host here.
vi.mock('@clowdy/components/Toast', () => ({ toast: { error: vi.fn(), info: vi.fn(), warning: vi.fn() } }));

describe('deleteMessage', () => {
    it('omits the body copy when there are no threads', () => {
        expect(deleteMessage(0)).toBeUndefined();
    });

    it('says how many threads go with the chat', () => {
        expect(deleteMessage(1)).toBe('This will also delete 1 thread');
        expect(deleteMessage(5)).toBe('This will also delete 5 threads');
    });
});

const COMBINED_LABEL = 'Also remove the worktree and its branch';
const WORKTREE_ONLY_LABEL = 'Also remove the worktree';
const BRANCH_LABEL = 'Also delete the branch';

let container: HTMLElement;
let transport: FixtureTransport;
let store: RootStore;
let workspaceChat: Chat;

/** The daemon takes every delete: the commands are only watched, so the chat is still there for the next press. */
const deletes = (warning?: string) =>
    vi.spyOn(store, 'command').mockResolvedValue({
        ok: true,
        requestId: 'r',
        data: { chatId: workspaceChat.id, ...(warning && { warning }) },
    });
const opened = () => vi.mocked(openConfirmModal).mock.calls.at(-1)![0];
const switches = () => [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const switchByLabel = (label: string) =>
    [...container.querySelectorAll('label')]
        .find(el => el.textContent?.includes(label))
        ?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;
const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
/** Waits for the inspection in the visible confirmation. */
async function show() {
    await settle();
    container = Modal.visible.at(-1)!.overlay;
}
/** Presses Delete: what the dialog's button does. */
const confirm = () => opened().onConfirm();

const safeAnswer = (overrides: Partial<ChatWorkspaceRemoval> = {}): ChatWorkspaceRemoval => ({
    removable: true,
    eligible: true,
    safe: true,
    path: workspaceChat.workspace!.path,
    branch: workspaceChat.workspace!.branch,
    changes: 0,
    submodules: false,
    missing: false,
    branchIntegrated: true,
    hasOriginBranch: false,
    unpushed: false,
    ...overrides,
});

beforeEach(async () => {
    vi.mocked(openConfirmModal).mockClear();
    const modals = await vi.importActual<typeof import('@clowdy/components/modals')>('@clowdy/components/modals');
    vi.mocked(openConfirmModal).mockImplementation((options, modalOptions) =>
        modals.openConfirmModal(options, { ...modalOptions, animate: false })
    );
    vi.mocked(toast.warning).mockClear();

    const data = withFixtureWorkspace(createFixtureData());

    transport = new FixtureTransport({ data });
    store = new RootStore(transport);
    await store.load();
    await gitAutoSyncOf(transport).save(false);
    workspaceChat = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;
});

afterEach(async () => {
    await act(async () => {
        for (const modal of Modal.opened.reverse()) await modal.close(false);
    });
    store.dispose();
    vi.restoreAllMocks();
});

describe('deleteChat', () => {
    it('deletes an unused chat with no ready worktree at once, with no dialog', async () => {
        const command = vi.spyOn(store, 'command');
        const read = vi.spyOn(transport, 'getChatWorkspaceRemoval');
        const plain = store.selectedProject!.chats.get('c-4')!;

        deleteChat(store, plain, false, 0);
        await vi.waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'chat.delete', chatId: plain.id }));
        expect(openConfirmModal).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();

        const unready: Chat = { ...workspaceChat, workspace: { ...workspaceChat.workspace!, ready: false } };
        deleteChat(store, unready, false, 0);
        await vi.waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'chat.delete', chatId: unready.id }));
        expect(openConfirmModal).not.toHaveBeenCalled();
    });

    it('opens the confirmation dialog for an unused chat when it is the last active chat in a ready Clowdy worktree', async () => {
        const command = deletes();
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue(safeAnswer());

        deleteChat(store, workspaceChat, false, 0);
        await show();
        expect(openConfirmModal).toHaveBeenCalledTimes(1);

        expect(container.textContent).toContain(COMBINED_LABEL);
        expect(switchByLabel(COMBINED_LABEL)!.checked).toBe(true);
        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: true },
        });
    });

    it('deletes an unused chat at once without a dialog when the daemon reports eligible false', async () => {
        const command = deletes();
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue({ removable: false, eligible: false });

        deleteChat(store, workspaceChat, false, 0);
        await vi.waitFor(() => expect(command).toHaveBeenCalledWith({ type: 'chat.delete', chatId: workspaceChat.id }));
        expect(openConfirmModal).not.toHaveBeenCalled();
    });

    it('opens the merge picker from the delete confirmation and keeps the chat and its worktree', async () => {
        const command = vi.spyOn(store, 'command');
        const project = store.selectedProject!;
        store.ui.forProject(project.id).openChat(workspaceChat.id);
        deleteChat(store, workspaceChat, true, 0);
        await show();

        const merge = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent === m.desktop_git_merge_into_branch()
        )!;
        await act(async () => merge.click());
        await settle();

        const picker = Modal.visible
            .at(-1)
            ?.overlay.querySelector(`button[aria-label="${m.desktop_workspace_destination_branch()}"]`);
        expect(Boolean(picker)).toBe(true);
        expect(command).not.toHaveBeenCalled();
        expect(project.chats.get(workspaceChat.id)?.workspace).toEqual(workspaceChat.workspace);
        expect(store.ui.forProject(project.id).chatId).toBe(workspaceChat.id);
    });

    it('defaults one combined switch ON when safe, and sends plain delete when turned OFF', async () => {
        const command = deletes();
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue(safeAnswer());

        deleteChat(store, workspaceChat, true, 0);
        expect(opened()).toMatchObject({
            title: 'Delete “Weekend surcharge in a worktree”?',
            confirmLabel: 'Delete chat',
            destructive: true,
            errorIn: 'dialog',
        });
        await show();

        expect(container.textContent).not.toContain('Tasks stay');
        expect(container.textContent).not.toContain('You can’t undo this');
        expect(switches()).toHaveLength(1);
        expect(switchByLabel(COMBINED_LABEL)!.checked).toBe(true);

        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: true },
        });

        await act(async () => switchByLabel(COMBINED_LABEL)!.click());
        expect(switchByLabel(COMBINED_LABEL)!.checked).toBe(false);
        await confirm();
        expect(command).toHaveBeenLastCalledWith({ type: 'chat.delete', chatId: workspaceChat.id });
    });

    it('silently requests origin deletion when Source Control Sync is enabled and origin has the branch', async () => {
        const command = deletes();
        await gitAutoSyncOf(transport).save(true);
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue(safeAnswer({ hasOriginBranch: true }));

        deleteChat(store, workspaceChat, true, 0);
        await show();
        await confirm();

        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: true, deleteOrigin: true },
        });
    });

    it('shows two OFF switches and dynamic warning alerts when obstacles exist (dirty + open PR)', async () => {
        const command = deletes();
        await gitAutoSyncOf(transport).save(true);
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue({
            removable: false,
            eligible: true,
            safe: false,
            path: workspaceChat.workspace!.path,
            branch: 'feat/billing',
            base: 'origin/main',
            changes: 3,
            submodules: false,
            missing: false,
            branchIntegrated: false,
            hasOriginBranch: true,
            unpushed: false,
            pullRequest: { number: 42, title: 'Billing', url: 'https://github.com/org/repo/pull/42', state: 'open' },
        });

        deleteChat(store, workspaceChat, true, 0);
        await show();

        expect(switches()).toHaveLength(2);
        expect(switchByLabel(WORKTREE_ONLY_LABEL)!.checked).toBe(false);
        expect(switchByLabel(BRANCH_LABEL)!.checked).toBe(false);
        expect(container.querySelector('[role="status"]')).toBeNull();

        // Removing only the worktree warns about uncommitted changes and keeps the branch + PR intact.
        await act(async () => switchByLabel(WORKTREE_ONLY_LABEL)!.click());
        expect(switchByLabel(WORKTREE_ONLY_LABEL)!.checked).toBe(true);
        expect(switchByLabel(BRANCH_LABEL)!.checked).toBe(false);
        expect(container.textContent).toContain('3 uncommitted changes will be lost');
        expect(container.textContent).not.toContain('PR #42');

        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: { discard: true, deleteBranch: false },
        });

        // Turning branch deletion ON warns that the open PR will be closed on origin when Sync is ON.
        await act(async () => switchByLabel(BRANCH_LABEL)!.click());
        expect(switchByLabel(BRANCH_LABEL)!.checked).toBe(true);
        expect(container.textContent).toContain(
            'PR #42 is still open. Deleting this branch will also remove it from origin and close the PR.'
        );

        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: { discard: true, deleteBranch: true, deleteOrigin: true },
        });

        // Turning worktree OFF clears branch deletion too.
        await act(async () => switchByLabel(WORKTREE_ONLY_LABEL)!.click());
        expect(switchByLabel(WORKTREE_ONLY_LABEL)!.checked).toBe(false);
        expect(switchByLabel(BRANCH_LABEL)!.checked).toBe(false);
        expect(container.querySelector('[role="status"]')).toBeNull();
    });

    it('auto-enables worktree removal when Delete branch is toggled ON directly, and mentions local-only PR when Sync is OFF', async () => {
        const command = deletes();
        await gitAutoSyncOf(transport).save(false);
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue({
            removable: false,
            eligible: true,
            safe: false,
            path: workspaceChat.workspace!.path,
            branch: 'feat/pr',
            base: 'origin/main',
            changes: 0,
            submodules: false,
            missing: false,
            branchIntegrated: false,
            hasOriginBranch: true,
            unpushed: false,
            pullRequest: { number: 7, title: 'PR', url: 'https://github.com/org/repo/pull/7', state: 'open' },
        });

        deleteChat(store, workspaceChat, true, 0);
        await show();

        await act(async () => switchByLabel(BRANCH_LABEL)!.click());
        expect(switchByLabel(WORKTREE_ONLY_LABEL)!.checked).toBe(true);
        expect(switchByLabel(BRANCH_LABEL)!.checked).toBe(true);
        expect(container.textContent).toContain('PR #7 is still open. Only the local branch will be deleted.');

        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: true },
        });
    });

    it('locks the branch switch when the worktree checked out a base branch while allowing worktree removal', async () => {
        const command = deletes();
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue({
            removable: false,
            eligible: true,
            safe: false,
            path: workspaceChat.workspace!.path,
            branch: 'main',
            base: 'origin/main',
            changes: 0,
            submodules: false,
            missing: false,
            branchIntegrated: true,
            isBaseBranch: true,
        });

        deleteChat(store, workspaceChat, true, 0);
        await show();

        const lockedBranch = container.querySelector('[data-locked="true"]');
        expect(lockedBranch).not.toBeNull();
        expect(lockedBranch!.textContent).toContain(BRANCH_LABEL);

        await act(async () => switchByLabel(WORKTREE_ONLY_LABEL)!.click());
        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: { deleteBranch: false },
        });
    });

    it('shows a locked switch when removal is hard-blocked or the read fails, and still deletes the chat', async () => {
        const command = deletes();

        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue({
            removable: false,
            eligible: true,
            path: workspaceChat.workspace!.path,
            branch: workspaceChat.workspace!.branch,
            blockedReason: 'The worktree is locked',
        });
        deleteChat(store, workspaceChat, true, 0);
        await show();

        expect(container.querySelector('[data-locked="true"]')).not.toBeNull();
        await confirm();
        expect(command).toHaveBeenLastCalledWith({ type: 'chat.delete', chatId: workspaceChat.id });

        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockRejectedValue(new TransportError('git did not answer', 503));
        deleteChat(store, workspaceChat, true, 0);
        await show();

        expect(container.querySelector('[data-locked="true"]')).not.toBeNull();
        await confirm();
        expect(command).toHaveBeenLastCalledWith({ type: 'chat.delete', chatId: workspaceChat.id });
    });

    it('shows a warning toast when the daemon reports a non-fatal origin deletion warning', async () => {
        deletes("The worktree and local branch were removed, but couldn't delete origin/clowdy/ab12cd34");
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue(safeAnswer());

        deleteChat(store, workspaceChat, true, 0);
        await show();
        await confirm();

        expect(toast.warning).toHaveBeenCalledWith({
            message: "The worktree and local branch were removed, but couldn't delete origin/clowdy/ab12cd34",
            timeout: 0,
        });
    });

    it('supports legacy daemons that only return removable without eligible', async () => {
        const command = deletes();
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue({
            removable: true,
            path: workspaceChat.workspace!.path,
            branch: workspaceChat.workspace!.branch,
        });

        deleteChat(store, workspaceChat, true, 0);
        await show();
        expect(switchByLabel(COMBINED_LABEL)!.checked).toBe(true);

        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
        });
    });

    it('asks nothing about a chat with no worktree, an external worktree, or a worktree shared with another active chat', async () => {
        const read = vi.spyOn(transport, 'getChatWorkspaceRemoval');
        const plain = store.selectedProject!.chats.get('c-4')!;

        deleteChat(store, plain, true, 0);
        await show();
        expect(plain.workspace).toBeUndefined();

        const external: Chat = { ...workspaceChat, workspace: { ...workspaceChat.workspace!, managed: false } };
        deleteChat(store, external, true, 0);
        await show();

        expect(read).not.toHaveBeenCalled();
        expect(switches()).toHaveLength(0);
    });

    it("keeps the dialog open with the daemon's reason when it refuses the delete, so the switch can be turned off", async () => {
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue(safeAnswer());
        vi.spyOn(store, 'command').mockResolvedValue({
            ok: false,
            requestId: 'r',
            error: { code: 'conflict', message: 'The worktree has changes that are not committed' },
        });
        deleteChat(store, workspaceChat, true, 0);
        await show();

        await expect(confirm()).rejects.toThrow('The worktree has changes that are not committed');
        expect(switchByLabel(COMBINED_LABEL)!.checked).toBe(true);
    });

    it('does not update once the dialog is gone before the read answers', async () => {
        let answer!: (value: ChatWorkspaceRemoval) => void;

        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockReturnValue(new Promise(resolve => (answer = resolve)));
        deleteChat(store, workspaceChat, true, 0);
        await show();
        await act(async () => Modal.visible.at(-1)!.close(false));
        await act(async () => answer({ removable: true, eligible: true, safe: true }));

        expect(container.isConnected).toBe(false);
        expect(switchByLabel(COMBINED_LABEL)).toBeNull();
    });

    it('pins expectedBranch when branchCommit is present and keeps user toggle changes even if autoSync resolves late to false', async () => {
        const command = deletes();
        const commit = 'a'.repeat(40);
        let resolveSync!: (enabled: boolean) => void;

        vi.spyOn(gitAutoSyncOf(transport), 'known').mockReturnValue(new Promise(resolve => (resolveSync = resolve)));
        vi.spyOn(transport, 'getChatWorkspaceRemoval').mockResolvedValue(safeAnswer({ branchCommit: commit }));

        deleteChat(store, workspaceChat, true, 0);
        await show();

        // User turns the safe switch OFF before autoSync finishes resolving.
        await act(async () => switchByLabel(COMBINED_LABEL)!.click());
        expect(switchByLabel(COMBINED_LABEL)!.checked).toBe(false);

        // Late autoSync resolution to false must not overwrite the user's OFF toggle with the old ON default.
        await act(async () => resolveSync(false));
        await confirm();
        expect(command).toHaveBeenLastCalledWith({ type: 'chat.delete', chatId: workspaceChat.id });

        // Turning it back ON pins expectedBranch with the inspected branch name and commit.
        await act(async () => switchByLabel(COMBINED_LABEL)!.click());
        await confirm();
        expect(command).toHaveBeenLastCalledWith({
            type: 'chat.delete',
            chatId: workspaceChat.id,
            removeWorkspace: true,
            workspaceRemoval: {
                deleteBranch: true,
                expectedBranch: { name: workspaceChat.workspace!.branch!, commit },
            },
        });
    });
});

describe("the fixture transport's answer", () => {
    it('is eligible for the fixture worktree Clowdy made (reporting its dirty changes) and false for plain/missing chats', async () => {
        await expect(transport.getChatWorkspaceRemoval(workspaceChat.id)).resolves.toMatchObject({
            eligible: true,
            safe: false,
            path: workspaceChat.workspace!.path,
            branch: workspaceChat.workspace!.branch,
        });
        await expect(transport.getChatWorkspaceRemoval('c-4')).resolves.toEqual({ removable: false });
        await expect(transport.getChatWorkspaceRemoval('c-missing')).rejects.toMatchObject({ status: 404 });
    });

    it('is not eligible while another active chat uses the worktree, and allows archived sibling chats and threads below', async () => {
        const data = withFixtureWorkspace(createFixtureData());
        const source = data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!;

        data.chats.push({ ...source, id: 'c-archived', title: 'Archived sibling', archivedAt: 1 });
        data.chats.push({ ...source, id: 'c-thread', title: 'Thread', parentChatId: source.id });
        const withArchived = new FixtureTransport({ data });

        await expect(withArchived.getChatWorkspaceRemoval(source.id)).resolves.toMatchObject({
            eligible: true,
        });

        data.chats.push({ ...source, id: 'c-shared', title: 'Shares the worktree' });
        const shared = new FixtureTransport({ data });

        await expect(shared.getChatWorkspaceRemoval(source.id)).resolves.toMatchObject({
            removable: false,
            eligible: false,
        });
        await expect(
            shared.command({ type: 'chat.delete', chatId: source.id, removeWorkspace: true })
        ).resolves.toMatchObject({ ok: false, error: { code: 'conflict' } });
        await expect(shared.command({ type: 'chat.delete', chatId: source.id })).resolves.toMatchObject({ ok: true });
    });
});
