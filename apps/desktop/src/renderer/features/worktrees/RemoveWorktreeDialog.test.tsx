// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { ToastRegion, toast } from '@clowdy/components/Toast';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_EMPTY_PROJECT_ID,
    FIXTURE_PROJECT_ID,
    type FixtureData,
    withFixtureWorktrees,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { SettingsDialog } from '../settings/SettingsDialog';
import { openRemoveWorktree } from './RemoveWorktreeDialog';

import type { CommandResult } from '@clowdy/protocol';
import type { CommandInput, Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CAR_RENTAL = '/Users/dev/car-rental';
const CLOWDY_WORKTREE = '/Users/dev/Clowdy/workspaces/car-rental/ab12cd34/car-rental';
const FOUND_WORKTREE = '/Users/dev/worktrees/car-rental/search-filters';
const MISSING_WORKTREE = '/Users/dev/car-rental-old';
const DETACHED_MERGED = '/Users/dev/worktrees/car-rental-api/readme';
const CLEAN_MERGED = '/Users/dev/worktrees/car-rental/done';
const CLEAN_UNMERGED = '/Users/dev/worktrees/car-rental/wip';
const ONE_CHANGE = '/Users/dev/worktrees/car-rental/one';
const SUBMODULES_ONLY = '/Users/dev/worktrees/car-rental/vendor';
const STRANDED = '/Users/dev/worktrees/car-rental/scratch';

let store: RootStore;
let settingsRoot: ReturnType<typeof createRoot> | undefined;

async function mountSettings(projectId: string, folderId?: string) {
    settingsRoot = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => {
        store.ui.openWorktreeSettings(projectId, folderId);
        settingsRoot!.render(
            <RootStoreProvider value={store}>
                <SettingsDialog />
            </RootStoreProvider>
        );
    });
}

let command: ReturnType<typeof vi.fn<(input: CommandInput) => Promise<CommandResult>>>;
let getProjectWorktrees: ReturnType<typeof vi.fn<(projectId: string) => ReturnType<Transport['getProjectWorktrees']>>>;

const memoryStorage = () => {
    const data: Record<string, string> = {};

    return {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => void (data[key] = value),
    };
};

/** The windows draw on the next animation frame and their content mounts a little later. */
async function settle() {
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
    });
}

/** The fixture's worktrees, and the kinds the Manage dialog's removal has a different confirmation for. */
function dataWithKinds(): FixtureData {
    const data = withFixtureWorktrees(createFixtureData());

    data.worktrees![CAR_RENTAL]!.push(
        { path: CLEAN_MERGED, branch: 'feature/done', head: 'aaa1111' },
        { path: CLEAN_UNMERGED, branch: 'wip/pricing', head: 'bbb2222', merged: false },
        { path: ONE_CHANGE, branch: 'one-change', head: 'ccc3333', changes: 1 },
        { path: SUBMODULES_ONLY, branch: 'vendor', head: 'ddd4444', submodules: true },
        { path: STRANDED, head: 'eee5555', merged: false }
    );

    return data;
}

interface OpenOptions {
    data?: FixtureData;
    overrides?: Partial<Transport>;
    folderId?: string;
}

async function open({ data = dataWithKinds(), overrides = {}, folderId }: OpenOptions = {}) {
    const base = new FixtureTransport({ data });

    command = vi.fn((input: CommandInput) => base.command(input));
    getProjectWorktrees = vi.fn((projectId: string) => base.getProjectWorktrees(projectId));
    store = new RootStore(overrideTransport(base, { command, getProjectWorktrees, ...overrides }), {
        storage: memoryStorage(),
    });
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID);
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
    await mountSettings(FIXTURE_PROJECT_ID, folderId);
    await settle();
}

const row = (path: string) => document.body.querySelector<HTMLElement>(`li[data-worktree-path="${path}"]`);
const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
/** The confirmation is the window on top of the Manage dialog. */
const confirmation = () => [...document.body.querySelectorAll<HTMLElement>('[data-modal-window]')].at(-1)!;
const isConfirming = () => Modal.opened.length === 2;
const textButton = (parent: HTMLElement, text: string) =>
    [...parent.querySelectorAll<HTMLButtonElement>('button')].find(candidate => candidate.textContent?.trim() === text);
/** The confirmation's way out, which takes the focus when it opens. */
const cancelButton = () => textButton(confirmation(), 'Cancel')!;
const checkbox = () => confirmation().querySelector<HTMLInputElement>('input[aria-label^="Delete the branch"]');
const deleteChats = () => confirmation().querySelector<HTMLInputElement>('input[role="switch"]');
const click = (element: HTMLElement) => act(async () => element.click());
const removals = () => command.mock.calls.map(([input]) => input).filter(input => input.type === 'workspace.remove');

async function until<T>(find: () => T | null | undefined | false, message: string): Promise<T> {
    const deadline = Date.now() + 4000;
    for (;;) {
        await settle();
        const found = find();
        if (found) return found;
        if (Date.now() > deadline) throw new Error(message);
    }
}

const openTooltip = () => until(() => document.querySelector('[role="tooltip"]'), 'The tooltip did not open');

async function focusByKeyboard(target: HTMLElement) {
    await settle();
    await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        target.focus();
    });
}

/** Opens the More menu of a row, and gives its Remove item. */
async function removeItem(path: string) {
    await click(row(path)!.querySelector<HTMLElement>('button[aria-label^="More for"]')!);
    await settle();

    return menuItems().find(candidate => candidate.textContent?.startsWith('Remove'))!;
}

/** Presses Remove on a row, and waits for the confirmation it opens. */
async function askToRemove(path: string) {
    await click(await removeItem(path));
    await settle();
    expect(isConfirming()).toBe(true);
}

/** Presses the confirmation's button, which removes, and waits for it to close. */
async function confirm(label: string) {
    await click(textButton(confirmation(), label)!);
    await settle();
}

/** A failure must not open a modal until the person asks for details. */
async function checkTidyFailure(path: string) {
    expect(Modal.opened.map(modal => modal.name)).toEqual(['settings']);
    const result = toast.queue.visibleToasts.find(item => item.content.title === 'Worktree cleanup finished');
    expect(result?.content.message).toContain('refused or incomplete');
    act(() => result?.content.action?.onPress());
    await settle();
    expect(confirmation().textContent).toContain(path);
}

beforeEach(() => {
    toast.queue.clear();
    // The windows animate by themselves, whatever the motion setting; a test that ends while one moves leaves a cancelled animation behind.
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    // The confirmation opens over the Manage dialog, as its child, and closes when the window it came from is not visible: happy-dom has no layout, so every element has no size.
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 640,
        bottom: 480,
        width: 640,
        height: 480,
        toJSON: () => ({}),
    });
});

afterEach(async () => {
    await act(async () => {
        for (const modal of [...Modal.opened].reverse()) await modal.close(false);
        settingsRoot?.unmount();
        settingsRoot = undefined;
    });

    toast.queue.clear();
    vi.restoreAllMocks();
    store.dispose();
    document.body.innerHTML = '';
});

describe('Remove in Manage worktrees', () => {
    it('opens a safe loading dialog while the worktree read is delayed', async () => {
        await open();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        getProjectWorktrees.mockImplementationOnce(async projectId => {
            await gate;
            return new FixtureTransport({ data: dataWithKinds() }).getProjectWorktrees(projectId);
        });
        const item = await removeItem(CLEAN_MERGED);
        await click(item);
        await settle();
        expect(isConfirming()).toBe(true);
        expect(confirmation().querySelector('[role=status][aria-label="Updating"]')).toBeNull();
        expect(confirmation().textContent).toContain('feature/done');
        expect(textButton(confirmation(), 'Checking worktree…')?.disabled).toBe(true);
        await act(async () => checkbox()!.click());
        expect(checkbox()!.checked).toBe(false);
        expect(removals()).toEqual([]);
        await act(async () => release());
        await settle();
        expect(checkbox()!.checked).toBe(false);
        await confirm('Remove worktree');
        expect(removals()[0]).not.toHaveProperty('deleteBranch');
    });

    it('clears a branch choice when the verified branch changed', async () => {
        await open();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        getProjectWorktrees.mockImplementationOnce(async projectId => {
            await gate;
            const groups = await new FixtureTransport({ data: dataWithKinds() }).getProjectWorktrees(projectId);
            const row = groups.flatMap(group => group.worktrees).find(tree => tree.path === CLEAN_UNMERGED)!;
            row.branch = 'wip/other';
            return groups;
        });
        await click(await removeItem(CLEAN_UNMERGED));
        await settle();
        await act(async () => checkbox()!.click());
        expect(checkbox()!.checked).toBe(true);
        await act(async () => release());
        await settle();
        expect(checkbox()!.checked).toBe(false);
        expect(confirmation().textContent).not.toContain('Review your choices again');
        expect(removals()).toEqual([]);
    });

    it('clears a chat deletion choice if the full affected set changes', async () => {
        await open();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        getProjectWorktrees.mockImplementationOnce(async projectId => {
            await gate;
            return new FixtureTransport({ data: dataWithKinds() }).getProjectWorktrees(projectId);
        });
        const readSnapshot = store.transport.getProjectSnapshot.bind(store.transport);
        vi.spyOn(store.transport, 'getProjectSnapshot').mockImplementation(async projectId => {
            const snapshot = await readSnapshot(projectId);
            const linked = snapshot.chats.find(chat => chat.id === 'c-9')!;
            return { ...snapshot, chats: [...snapshot.chats, { ...linked, id: 'c-new', title: 'New chat' }] };
        });
        act(() => {
            void openRemoveWorktree({
                root: store,
                projectId: FIXTURE_PROJECT_ID,
                folderId: 'fld_car_rental',
                path: CLOWDY_WORKTREE,
            });
        });
        await settle();
        expect(deleteChats()).not.toBeNull();
        await click(deleteChats()!);
        expect(deleteChats()!.checked).toBe(true);
        await act(async () => release());
        await settle();
        expect(deleteChats()!.checked).toBe(false);
        expect(confirmation().textContent).not.toContain('Review your choices again');
        expect(removals()).toEqual([]);
    });

    it('finishes a forgotten worktree with the confirmed chat deletion', async () => {
        const data = dataWithKinds();
        await open({ data });
        data.worktreeEdits = { [CAR_RENTAL]: { created: [], removed: [CLOWDY_WORKTREE], deleted: [], kept: [] } };
        act(() => {
            void openRemoveWorktree({
                root: store,
                projectId: FIXTURE_PROJECT_ID,
                folderId: 'fld_car_rental',
                path: CLOWDY_WORKTREE,
            });
        });
        await settle();
        expect(confirmation().textContent).toContain('remaining files and the branch will be kept');
        await click(deleteChats()!);
        await confirm('Finish removal');
        expect(removals()).toEqual([
            expect.objectContaining({
                path: CLOWDY_WORKTREE,
                forgetMissing: true,
                chatDisposition: 'delete',
                expectedChatIds: ['c-9', 'c-10'],
            }),
        ]);
        const snapshot = await store.transport.getProjectSnapshot(FIXTURE_PROJECT_ID);
        expect(snapshot.chats.filter(chat => ['c-9', 'c-10'].includes(chat.id))).toEqual([]);
    });

    it('opens only one confirmation for repeated requests', async () => {
        await open();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        getProjectWorktrees.mockImplementationOnce(async projectId => {
            await gate;
            return new FixtureTransport({ data: dataWithKinds() }).getProjectWorktrees(projectId);
        });
        const target = { root: store, projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', path: CLEAN_MERGED };
        act(() => {
            void openRemoveWorktree(target);
            void openRemoveWorktree(target);
        });
        await settle();
        expect(Modal.opened).toHaveLength(2);
        await click(cancelButton());
        await act(async () => release());
        await settle();
        expect(Modal.opened).toHaveLength(1);
        expect(removals()).toEqual([]);
    });

    it('does not offer removal when the read fails, and shows the reason in the Remove button tooltip', async () => {
        await open();
        getProjectWorktrees.mockRejectedValueOnce(new Error('Read failed'));
        await click(await removeItem(CLEAN_MERGED));
        await settle();
        expect(confirmation().querySelector('[role=alert]')).toBeNull();
        const removeBtn = textButton(confirmation(), 'Remove worktree')!;
        expect(removeBtn.disabled).toBe(true);
        await focusByKeyboard(removeBtn.closest<HTMLElement>('[role="button"][aria-disabled="true"]')!);
        const tip = (await openTooltip()).textContent;
        expect(tip).toContain('Read failed');
        expect(tip).not.toContain('close and reopen');
        expect(removals()).toEqual([]);
    });

    it('stays closed when a delayed read completes after cancellation', async () => {
        await open();
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        getProjectWorktrees.mockImplementationOnce(async projectId => {
            await gate;
            return new FixtureTransport({ data: dataWithKinds() }).getProjectWorktrees(projectId);
        });
        await click(await removeItem(CLEAN_MERGED));
        await settle();
        await click(cancelButton());
        await settle();
        await act(async () => {
            release();
        });
        await settle();
        expect(isConfirming()).toBe(false);
        expect(removals()).toEqual([]);
    });

    describe('a clean worktree', () => {
        it('shows the worktree and selects its merged branch by default', async () => {
            await open();
            await askToRemove(CLEAN_MERGED);

            const window = confirmation();
            const heading = window.querySelector<HTMLElement>(
                `#${CSS.escape(window.getAttribute('aria-labelledby')!)}`
            );

            expect(window.textContent).toContain('Remove worktree feature/done');
            expect([window.getAttribute('role'), heading?.textContent]).toEqual([
                'alertdialog',
                'Remove worktree feature/done',
            ]);
            expect(window.textContent).toContain('Delete the branch');
            expect(window.textContent).toContain('worktrees/car-rental/done');
            expect(window.textContent).not.toContain('The worktree folder will be deleted');
            expect(checkbox()!.checked).toBe(true);
            expect(checkbox()!.getAttribute('aria-label')).toBe('Delete the branch feature/done');
            expect(document.activeElement).toBe(cancelButton());
            expect(window.textContent).not.toContain('Not merged');
            expect(textButton(window, 'Remove worktree')!.dataset.color).toBe('danger');
            // Nothing is sent until the person presses it.
            expect(removals()).toEqual([]);

            await confirm('Remove worktree');

            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: CLEAN_MERGED,
                    deleteBranch: true,
                    expectedBranch: { name: 'feature/done', commit: 'aaa1111000000000000000000000000000000000' },
                },
            ]);
            expect(removals()[0]).not.toHaveProperty('discard');
        });

        it('keeps the branch when its switch is disabled', async () => {
            await open();
            await askToRemove(CLEAN_MERGED);
            await act(async () => checkbox()!.click());

            expect(checkbox()!.checked).toBe(false);

            await confirm('Remove worktree');

            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: CLEAN_MERGED,
                },
            ]);
        });

        it('reads the list again after the removal, closes the confirmation, and the row is gone', async () => {
            await open();

            expect(getProjectWorktrees).toHaveBeenCalledTimes(1);

            await askToRemove(CLEAN_MERGED);
            await confirm('Remove worktree');

            expect(getProjectWorktrees).toHaveBeenCalledTimes(4);
            expect(isConfirming()).toBe(false);
            expect(Modal.opened).toHaveLength(1);
            expect(row(CLEAN_MERGED)).toBeNull();
            // The rest of the list is still there.
            expect(row(FOUND_WORKTREE)).not.toBeNull();
        });
    });

    describe('while the command runs', () => {
        it('closes while removal is pending and reports its completion', async () => {
            let answer!: () => void;
            const slow = vi.fn(
                () =>
                    new Promise<CommandResult>(resolve => {
                        answer = () =>
                            resolve({ ok: true, requestId: 'r', data: { path: CLEAN_MERGED, branchDeleted: false } });
                    })
            );
            await open({ overrides: { command: slow } });
            await askToRemove(CLEAN_MERGED);
            await confirm('Remove worktree');
            expect(isConfirming()).toBe(false);
            expect(toast.queue.visibleToasts.some(item => item.content.title?.includes('Removing'))).toBe(true);
            await click(await removeItem(CLEAN_MERGED));
            await settle();
            expect(isConfirming()).toBe(false);
            expect(slow).toHaveBeenCalledTimes(1);
            await act(async () => answer());
            await settle();
            expect(toast.queue.visibleToasts.some(item => item.content.message?.includes('Removed worktree'))).toBe(
                true
            );
        });
    });

    describe('a branch that is not merged', () => {
        it('keeps an unmerged branch by default and warns when deletion is enabled', async () => {
            await open();
            await askToRemove(CLEAN_UNMERGED);

            const window = confirmation();

            expect(checkbox()!.getAttribute('aria-label')).toBe('Delete the branch wip/pricing');
            expect(window.textContent).not.toContain('Not merged');
            expect(window.textContent).not.toContain('Unmerged commits may be lost if you delete this branch');
            expect(checkbox()!.checked).toBe(false);
            await click(checkbox()!);
            expect(window.textContent).toContain('Unmerged commits may be lost if you delete this branch');
            // The warning is the box's description, so a screen reader hears it with the box.
            expect(
                window.querySelector(`#${CSS.escape(checkbox()!.getAttribute('aria-describedby')!)}`)?.textContent
            ).toBe('Unmerged commits may be lost if you delete this branch');

            await click(checkbox()!);

            await confirm('Remove worktree');

            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: CLEAN_UNMERGED,
                },
            ]);
        });

        it('deletes the branch too once the person ticks it', async () => {
            await open();
            await askToRemove(CLEAN_UNMERGED);
            await act(async () => checkbox()!.click());
            await confirm('Remove worktree');

            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: CLEAN_UNMERGED,
                    deleteBranch: true,
                    expectedBranch: { name: 'wip/pricing', commit: 'bbb2222000000000000000000000000000000000' },
                },
            ]);
        });

        it('keeps branch deletion off when merge status is unknown', async () => {
            await open();
            const read = getProjectWorktrees.getMockImplementation()!;
            getProjectWorktrees.mockImplementationOnce(async projectId => {
                const groups = await read(projectId);
                const worktree = groups.flatMap(group => group.worktrees).find(row => row.path === CLEAN_MERGED)!;
                worktree.merged = undefined;
                return groups;
            });
            await askToRemove(CLEAN_MERGED);
            expect(checkbox()!.checked).toBe(false);
        });

        it('leaves the box off for the base branch itself, whose work is "in the base" by being it, and says so', async () => {
            const data = dataWithKinds();

            // The fixture's base is `origin/main`: a worktree on the local `main` is merged into it, and deleting `main` keeps nothing of it anywhere else.
            data.worktrees![CAR_RENTAL]!.push({
                path: '/Users/dev/worktrees/car-rental/trunk',
                branch: 'main',
                head: 'fff7777',
            });
            await open({ data });
            await askToRemove('/Users/dev/worktrees/car-rental/trunk');

            expect(checkbox()!.getAttribute('aria-label')).toBe('Delete the branch main');
            expect(confirmation().textContent).not.toContain('Not merged');
            expect(checkbox()!.checked).toBe(false);
            await click(checkbox()!);
            expect(confirmation().textContent).toContain('This is the base branch');
            await click(checkbox()!);

            await confirm('Remove worktree');

            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: '/Users/dev/worktrees/car-rental/trunk',
                },
            ]);
        });

        it('offers the branch whatever it is called, one the person made as well as the one Clowdy named', async () => {
            const data = dataWithKinds();

            data.worktrees![CAR_RENTAL]!.push({
                path: '/Users/dev/worktrees/car-rental/release',
                branch: 'release/1.0',
                head: 'fff6666',
            });
            await open({ data });
            await askToRemove('/Users/dev/worktrees/car-rental/release');

            expect(checkbox()!.getAttribute('aria-label')).toBe('Delete the branch release/1.0');
            expect(checkbox()!.checked).toBe(true);
        });
    });

    describe('a worktree with changes', () => {
        it('asks in red, says how many changes go, and is not sent until the red button is pressed', async () => {
            await open();
            await askToRemove(FOUND_WORKTREE);

            const window = confirmation();
            const red = textButton(window, 'Remove worktree')!;

            expect(red.dataset.color).toBe('danger');
            expect(checkbox()!.checked).toBe(false);
            expect(window.textContent).toContain('Remove worktree');
            expect(window.textContent).toContain('2 uncommitted changes will be lost');
            // An initialised submodule is said as well.
            expect(window.textContent).toContain(
                'Checked-out submodules and any uncommitted changes in them will be removed'
            );
            expect(removals()).toEqual([]);

            await click(red);
            await settle();

            // The branch of the worktree is not merged, so it stays unless it is ticked.
            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: FOUND_WORKTREE,
                    discard: true,
                },
            ]);
            expect(row(FOUND_WORKTREE)).toBeNull();
        });

        it('counts one change in the singular, since an untracked folder is one entry and not a number of files', async () => {
            await open();
            await askToRemove(ONE_CHANGE);
            expect(checkbox()!.checked).toBe(false);

            expect(textButton(confirmation(), 'Remove worktree')).not.toBeUndefined();
            expect(confirmation().textContent).toContain('1 uncommitted change will be lost');
            expect(confirmation().textContent).not.toContain('files');

            await confirm('Remove worktree');

            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: ONE_CHANGE,
                    discard: true,
                },
            ]);
        });

        it('asks in red for a clean worktree with an initialised submodule, with no number of changes in it', async () => {
            await open();
            await askToRemove(SUBMODULES_ONLY);

            const red = textButton(confirmation(), 'Remove worktree')!;

            expect(red.dataset.color).toBe('danger');
            expect(checkbox()!.checked).toBe(false);
            expect(confirmation().textContent).toContain(
                'Checked-out submodules and any uncommitted changes in them will be removed'
            );
            expect(confirmation().textContent).not.toContain('0 uncommitted');

            await click(red);
            await settle();

            expect(removals()[0]).toMatchObject({ path: SUBMODULES_ONLY, discard: true });
        });
    });

    describe('a detached HEAD', () => {
        it('offers no branch to delete, and says nothing is lost when its commits are in the base', async () => {
            await open({ folderId: 'fld_api' });
            await askToRemove(DETACHED_MERGED);

            expect(checkbox()).toBeNull();
            expect(confirmation().textContent).not.toContain('Not merged');
            expect(confirmation().textContent).not.toContain('Delete the branch');

            await confirm('Remove worktree');

            expect(removals()).toEqual([
                { type: 'workspace.remove', projectId: FIXTURE_PROJECT_ID, folderId: 'fld_api', path: DETACHED_MERGED },
            ]);
        });

        it('warns that its commits are not in the base and may be in no branch, with no branch box either', async () => {
            await open();
            await askToRemove(STRANDED);

            expect(checkbox()).toBeNull();
            expect(confirmation().textContent).not.toContain('Not merged');
            expect(confirmation().textContent).toContain('Commits that aren’t on a branch may be lost');

            await confirm('Remove worktree');

            expect(removals()).toEqual([
                { type: 'workspace.remove', projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental', path: STRANDED },
            ]);
        });

        it('shows both warnings for a detached worktree with local changes and keeps the confirmation label short', async () => {
            const data = dataWithKinds();

            data.worktrees![CAR_RENTAL]!.find(worktree => worktree.path === STRANDED)!.changes = 12;
            await open({ data });
            await askToRemove(STRANDED);

            const window = confirmation();

            expect(textButton(window, 'Remove worktree')!.dataset.color).toBe('danger');
            expect(window.textContent).toContain('12 uncommitted changes will be lost');
            expect(window.textContent).toContain('Commits that aren’t on a branch may be lost');
            expect(window.textContent).not.toContain('Not merged');
            expect(checkbox()).toBeNull();

            await confirm('Remove worktree');

            expect(removals()[0]).toMatchObject({ path: STRANDED, discard: true });
        });
    });

    describe('a worktree whose folder is gone', () => {
        it('removes its record, in the same command with no discard, and offers its branch as the others', async () => {
            await open();
            await askToRemove(MISSING_WORKTREE);

            const window = confirmation();

            expect(window.textContent).toContain('Remove worktree record old-pricing');
            expect(window.textContent).toContain('The worktree folder is missing. This removes its record from Git.');
            expect(checkbox()!.getAttribute('aria-label')).toBe('Delete the branch old-pricing');
            expect(checkbox()!.checked).toBe(false);
            expect(textButton(window, 'Remove record')).not.toBeUndefined();

            await confirm('Remove record');

            expect(removals()).toEqual([
                {
                    type: 'workspace.remove',
                    projectId: FIXTURE_PROJECT_ID,
                    folderId: 'fld_car_rental',
                    path: MISSING_WORKTREE,
                },
            ]);
            expect(row(MISSING_WORKTREE)).toBeNull();
        });
    });

    describe('a worktree that cannot be removed', () => {
        it('refuses a working chat in the Remove tooltip, cleans multiline chat titles, and unlocks once finished', async () => {
            const data = dataWithKinds();
            const runningChat = data.chats.find(chat => chat.id === 'c-9')!;
            runningChat.title = 'Implement the plan from here\n`chat:cht_01M9QVV8EWDAXPYSB7RQ`';
            const runningRun = data.runs.find(run => run.chatId === 'c-9')!;
            runningRun.status = 'running';
            await open({ data });
            await click(await removeItem(CLOWDY_WORKTREE));
            await settle();
            expect(confirmation().querySelector('[role=alert]')).toBeNull();
            const removeBtn = textButton(confirmation(), 'Remove worktree')!;
            expect(removeBtn.disabled).toBe(true);
            await focusByKeyboard(removeBtn.closest<HTMLElement>('[role="button"][aria-disabled="true"]')!);
            const tip = (await openTooltip()).textContent;
            expect(tip).toBe('The chat "Implement the plan from here" is still working');
            expect(removals()).toEqual([]);

            // When the active run completes, the dialog re-checks and enables the Remove button.
            runningRun.status = 'succeeded';
            await act(async () => {
                const state = store.projectState(FIXTURE_PROJECT_ID);
                if (state && state.status === 'ready') {
                    runInAction(() => {
                        state.runs.set(runningRun.id, { ...runningRun, status: 'succeeded' });
                    });
                }
            });
            await until(
                () => textButton(confirmation(), 'Remove worktree')?.disabled === false,
                'Remove button did not re-enable'
            );
        });

        it('identifies an already archived linked thread and describes both removal choices', async () => {
            const data = dataWithKinds();
            const archived = data.chats.find(chat => chat.id === 'c-10')!;
            archived.workspace = {
                id: 'archived-only',
                path: CLEAN_MERGED,
                folderId: 'fld_car_rental',
                ready: true,
                managed: false,
            };
            await open({ data });
            await askToRemove(CLEAN_MERGED);
            expect(confirmation().textContent).not.toContain(archived.title);
            expect(confirmation().textContent).not.toContain('will be archived');
            expect(confirmation().textContent).not.toContain('already archived');
            expect(confirmation().textContent).not.toContain('Checking');
            await click(deleteChats()!);
            expect(confirmation().textContent).toContain('1 chat will be permanently deleted');
        });

        it('refuses removal when an archived linked chat is brought back after confirmation', async () => {
            const data = dataWithKinds();
            const archived = data.chats.find(chat => chat.id === 'c-10')!;
            archived.workspace = {
                id: 'archived-only',
                path: CLEAN_MERGED,
                folderId: 'fld_car_rental',
                ready: true,
                managed: false,
            };
            await open({ data });
            await askToRemove(CLEAN_MERGED);
            archived.archivedAt = undefined;
            await confirm('Remove worktree');
            expect(removals()).toEqual([]);
            expect(
                toast.queue.visibleToasts.some(item => item.content.message?.includes('The linked chats changed'))
            ).toBe(true);
        });

        it('still removes when a linked chat is only renamed after confirmation', async () => {
            const data = dataWithKinds();
            const archived = data.chats.find(chat => chat.id === 'c-10')!;
            archived.workspace = {
                id: 'archived-only',
                path: CLEAN_MERGED,
                folderId: 'fld_car_rental',
                ready: true,
                managed: false,
            };
            await open({ data });
            await askToRemove(CLEAN_MERGED);
            archived.title = 'Renamed chat';
            await confirm('Remove worktree');
            expect(removals().some(input => input.type === 'workspace.remove')).toBe(true);
        });

        it('explains that linked chats will be archived, and updates that consequence when deletion is chosen', async () => {
            await open();
            await askToRemove(CLOWDY_WORKTREE);

            expect(confirmation().textContent).toContain('1 chat will be archived');
            expect(confirmation().textContent).not.toContain('already archived');
            expect(confirmation().textContent).not.toContain('including');
            const summaryAlerts = confirmation().querySelectorAll('[role="status"]');
            expect(summaryAlerts).toHaveLength(1);
            expect(
                deleteChats()!.compareDocumentPosition(summaryAlerts[0]!) & Node.DOCUMENT_POSITION_FOLLOWING
            ).toBeTruthy();
            expect(deleteChats()!.checked).toBe(false);
            expect(deleteChats()!.getAttribute('role')).toBe('switch');
            await click(deleteChats()!);
            expect(confirmation().textContent).toContain('2 chats will be permanently deleted');
            expect(deleteChats()!.checked).toBe(true);
            await click(deleteChats()!);
            expect(confirmation().textContent).toContain('1 chat will be archived');
        });

        it.each(['archive', 'delete'] as const)(
            'removes linked chats with %s, including archived chats and an outside thread',
            async disposition => {
                const data = dataWithKinds();
                const child = {
                    ...data.chats.find(chat => chat.id === 'c-9')!,
                    id: 'c-outside',
                    parentChatId: 'c-9',
                    workspace: undefined,
                    orchestratorRunId: undefined,
                };
                data.chats.push(child);
                await open({ data });
                store.ui.forProject(FIXTURE_PROJECT_ID).openChat('c-9');
                await askToRemove(CLOWDY_WORKTREE);
                expect(confirmation().textContent).toContain(
                    '1 chat and 1 thread will be archived, including 1 in another worktree'
                );
                expect(confirmation().textContent).not.toContain('already archived');
                expect(confirmation().textContent).not.toContain('Not archived');
                expect(confirmation().textContent).toContain('Delete the chats and threads permanently');
                if (disposition === 'delete') {
                    await click(deleteChats()!);
                    expect(confirmation().textContent).toContain('2 chats and 1 thread will be permanently deleted');
                    expect(confirmation().textContent).not.toContain('including');
                }
                await confirm('Remove worktree');
                const snapshot = await store.transport.getProjectSnapshot(FIXTURE_PROJECT_ID);
                expect({
                    commands: removals().map(input => ({
                        ...input,
                        expectedChatIds: input.type === 'workspace.remove' ? input.expectedChatIds?.sort() : undefined,
                    })),
                    remaining: snapshot.chats
                        .filter(chat => ['c-9', 'c-10', 'c-outside'].includes(chat.id))
                        .map(chat => [chat.id, Boolean(chat.archivedAt)]),
                    selected: store.ui.forProject(FIXTURE_PROJECT_ID).chatId,
                }).toEqual({
                    commands: [
                        {
                            type: 'workspace.remove',
                            projectId: FIXTURE_PROJECT_ID,
                            folderId: 'fld_car_rental',
                            path: CLOWDY_WORKTREE,
                            chatDisposition: disposition,
                            expectedChatIds: ['c-10', 'c-9', 'c-outside'],
                            discard: true,
                        },
                    ],
                    remaining:
                        disposition === 'archive'
                            ? [
                                  ['c-9', true],
                                  ['c-10', true],
                                  ['c-outside', true],
                              ]
                            : [],
                    selected: null,
                });
            }
        );
    });

    describe('cancelling', () => {
        it('closes with the keyboard without removing anything', async () => {
            await open();
            await askToRemove(CLEAN_MERGED);

            const button = cancelButton();
            await act(async () => {
                button.focus();
                button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
                button.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true }));
            });
            await settle();

            expect(isConfirming()).toBe(false);
            expect(removals()).toEqual([]);
        });

        it('sends nothing and leaves the list as it was, for each kind of confirmation', async () => {
            await open();

            for (const path of [
                CLEAN_MERGED,
                CLEAN_UNMERGED,
                FOUND_WORKTREE,
                STRANDED,
                MISSING_WORKTREE,
                SUBMODULES_ONLY,
            ]) {
                await askToRemove(path);
                await click(cancelButton());
                await settle();

                expect(isConfirming(), path).toBe(false);
                expect(row(path), path).not.toBeNull();
            }

            expect(removals()).toEqual([]);
            expect(getProjectWorktrees).toHaveBeenCalledTimes(7);
        });
    });

    describe('a refusal', () => {
        it("shows the daemon's refusal and requires reopening", async () => {
            const refuse = vi.fn(
                async (): Promise<CommandResult> => ({
                    ok: false,
                    requestId: 'r',
                    error: { code: 'conflict', message: 'The chat "Fix the login" works in this worktree' },
                })
            );

            await open({ overrides: { command: refuse } });
            await askToRemove(CLEAN_MERGED);
            await confirm('Remove worktree');

            expect(refuse).toHaveBeenCalledTimes(1);
            expect(
                toast.queue.visibleToasts.some(item =>
                    item.content.message?.includes('The chat "Fix the login" works in this worktree')
                )
            ).toBe(true);
            expect(isConfirming()).toBe(false);
            expect(getProjectWorktrees).toHaveBeenCalledTimes(4);
            expect(row(CLEAN_MERGED)).not.toBeNull();
        });

        it('shows a refusal and reads changed state after reopening', async () => {
            const data = dataWithKinds();

            await open({ data });
            // The tree got a change after the list was read: the plain confirmation is refused, as the daemon does.
            await askToRemove(CLEAN_MERGED);
            data.worktrees![CAR_RENTAL]!.find(worktree => worktree.path === CLEAN_MERGED)!.changes = 2;
            await confirm('Remove worktree');

            expect(
                toast.queue.visibleToasts.some(item =>
                    item.content.message?.includes('The worktree has changes that are not committed')
                )
            ).toBe(true);
            expect(isConfirming()).toBe(false);
            expect(row(CLEAN_MERGED)!.textContent).toContain('2 changes');

            await askToRemove(CLEAN_MERGED);

            expect(textButton(confirmation(), 'Remove worktree')!.dataset.color).toBe('danger');
            expect(confirmation().textContent).toContain('2 uncommitted changes will be lost');
            expect(removals()).toHaveLength(1);
        });
    });

    it('refuses a new descendant added after the chat disposition was confirmed', async () => {
        const data = dataWithKinds();
        await open({ data });
        await askToRemove(CLOWDY_WORKTREE);
        data.chats.push({
            ...data.chats.find(chat => chat.id === 'c-9')!,
            id: 'late-thread',
            parentChatId: 'c-9',
            workspace: undefined,
            orchestratorRunId: undefined,
        });
        await confirm('Remove worktree');
        const snapshot = await store.transport.getProjectSnapshot(FIXTURE_PROJECT_ID);
        expect({
            present: !!row(CLOWDY_WORKTREE),
            archived: snapshot.chats.find(chat => chat.id === 'c-9')?.archivedAt,
            expected: removals()[0]?.type === 'workspace.remove' && removals()[0].expectedChatIds,
        }).toEqual({ present: true, archived: undefined, expected: ['c-9', 'c-10'] });
    });

    it('does not reset a different chat selected during removal', async () => {
        await open();
        store.ui.forProject(FIXTURE_PROJECT_ID).openChat('c-9');
        await askToRemove(CLOWDY_WORKTREE);
        store.ui.forProject(FIXTURE_PROJECT_ID).openChat('c-4');
        await confirm('Remove worktree');
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).chatId).toBe('c-4');
    });

    it('does not remove a previously unused worktree if an archived chat was attached after preview', async () => {
        const data = dataWithKinds();
        await open({ data });
        await askToRemove(CLEAN_MERGED);
        data.chats.push({
            ...data.chats.find(chat => chat.id === 'c-10')!,
            id: 'late-archive',
            workspace: {
                id: 'late-workspace',
                folderId: 'fld_car_rental',
                path: CLEAN_MERGED,
                ready: true,
                managed: false,
            },
            orchestratorRunId: undefined,
        });
        await confirm('Remove worktree');
        expect({ commands: removals(), present: Boolean(row(CLEAN_MERGED)) }).toEqual({ commands: [], present: true });
    });

    it('never deletes a different branch that was checked out after the deletion checkbox was shown', async () => {
        const data = dataWithKinds();
        await open({ data });
        await askToRemove(CLEAN_MERGED);
        expect(checkbox()?.checked).toBe(true);
        data.worktrees![CAR_RENTAL]!.find(worktree => worktree.path === CLEAN_MERGED)!.branch = 'another-branch';
        await confirm('Remove worktree');
        expect({ commands: removals(), present: Boolean(row(CLEAN_MERGED)) }).toEqual({ commands: [], present: true });
    });

    it('does not discard a newly added change without another preview', async () => {
        const data = dataWithKinds();
        await open({ data });
        await askToRemove(ONE_CHANGE);
        data.worktrees![CAR_RENTAL]!.find(worktree => worktree.path === ONE_CHANGE)!.changes = 2;
        await confirm('Remove worktree');
        expect({ commands: removals(), present: Boolean(row(ONE_CHANGE)) }).toEqual({ commands: [], present: true });
    });

    it('keeps the existing rows and data when entering and leaving cleanup', async () => {
        await open({ data: dataWithKinds() });
        const existing = row(CLEAN_MERGED);
        const before = getProjectWorktrees.mock.calls.length;
        await click(textButton(confirmation(), 'Tidy up')!);
        expect(row(CLEAN_MERGED)).toBe(existing);
        expect(existing?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
        await click(textButton(confirmation(), 'Exit tidy up')!);
        expect(row(CLEAN_MERGED)).toBe(existing);
        expect(existing?.querySelector('input[type="checkbox"]')).toBeNull();
        expect(getProjectWorktrees.mock.calls.length).toBe(before);
    });

    it('cleans eligible selections across folders and reports a worktree that changed', async () => {
        const data = dataWithKinds();
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const main = confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove main: ${CAR_RENTAL}"]`)!;
        const clean = confirmation().querySelector<HTMLInputElement>(
            `input[aria-label="Remove feature/done: ${CLEAN_MERGED}"]`
        )!;
        const api = confirmation().querySelector<HTMLInputElement>(
            `input[aria-label^="Remove "][aria-label$="${DETACHED_MERGED}"]`
        )!;
        expect([main.disabled, clean.checked, api.checked]).toEqual([true, true, true]);
        data.worktrees![CAR_RENTAL]!.find(row => row.path === CLEAN_MERGED)!.changes = 1;
        await click(textButton(confirmation(), 'Remove 2 worktrees…')!);
        await settle();
        await confirm('Remove 2 worktrees');
        expect(removals()).toEqual([
            expect.objectContaining({ folderId: 'fld_api', path: DETACHED_MERGED, tidy: true }),
        ]);
        await checkTidyFailure(CLEAN_MERGED);
    });

    it('cleans dependent worktrees before deleting their selected base branches', async () => {
        const data = dataWithKinds();
        const child = '/Users/dev/worktrees/car-rental/child';
        const grandchild = '/Users/dev/worktrees/car-rental/grandchild';
        data.worktrees![CAR_RENTAL]!.push(
            { path: child, branch: 'feature/child', base: 'feature/done', head: 'fff1111' },
            { path: grandchild, branch: 'feature/grandchild', base: 'feature/child', head: 'fff2222' }
        );
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await click(textButton(confirmation(), 'Remove 4 worktrees…')!);
        await settle();
        await confirm('Remove 4 worktrees');
        expect(removals()).toEqual([
            expect.objectContaining({ path: grandchild, tidy: true, deleteBranch: true }),
            expect.objectContaining({ path: child, tidy: true, deleteBranch: true }),
            expect.objectContaining({ path: CLEAN_MERGED, tidy: true, deleteBranch: true }),
            expect.objectContaining({ path: DETACHED_MERGED, tidy: true }),
        ]);
        expect(data.worktreeEdits?.[CAR_RENTAL]?.deleted).toEqual([
            'feature/grandchild',
            'feature/child',
            'feature/done',
        ]);
        expect(toast.queue.visibleToasts.some(item => item.content.message === 'Removed 4 worktrees')).toBe(true);
    });

    it('keeps each folder’s dependency order when branch names in separate repositories form a cycle', async () => {
        const data = dataWithKinds();
        const child = '/Users/dev/worktrees/car-rental/child';
        const apiBase = '/Users/dev/worktrees/car-rental-api/base';
        const apiChild = '/Users/dev/worktrees/car-rental-api/child';
        data.worktrees![CAR_RENTAL]!.push({
            path: child,
            branch: 'feature/child',
            base: 'feature/done',
            head: 'fff1111',
        });
        data.worktrees!['/Users/dev/car-rental-api']!.push(
            { path: apiBase, branch: 'feature/child', head: 'fff2222' },
            { path: apiChild, branch: 'feature/done', base: 'feature/child', head: 'fff3333' }
        );
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await click(textButton(confirmation(), 'Remove 5 worktrees…')!);
        await settle();
        await confirm('Remove 5 worktrees');
        expect(data.worktreeEdits?.[CAR_RENTAL]?.deleted).toEqual(['feature/child', 'feature/done']);
        expect(data.worktreeEdits?.['/Users/dev/car-rental-api']?.deleted).toEqual(['feature/done', 'feature/child']);
        expect(toast.queue.visibleToasts.some(item => item.content.message === 'Removed 5 worktrees')).toBe(true);
    });

    it.each(['another space', 'another folder'] as const)('protects archived chats linked from %s', async owner => {
        const data = dataWithKinds();
        const project = data.projects.find(
            candidate => candidate.id === (owner === 'another space' ? FIXTURE_EMPTY_PROJECT_ID : FIXTURE_PROJECT_ID)
        )!;
        const folder =
            owner === 'another space'
                ? project.folders[0]
                : project.folders.find(candidate => candidate.id === 'fld_api')!;
        const chat = data.chats.find(item => item.id === 'c-10')!;
        data.chats.push({
            ...chat,
            id: 'foreign-chat',
            projectId: project.id,
            title: 'Foreign archive history',
            parentChatId: undefined,
            orchestratorRunId: undefined,
            archivedAt: 1234,
            workspace: {
                id: 'foreign-workspace',
                path: CLEAN_MERGED,
                folderId: folder.id,
                ready: true,
                managed: false,
            },
        });
        await open({ data });
        expect(row(CLEAN_MERGED)?.textContent).toContain('Used elsewhere');
        expect(row(CLEAN_MERGED)?.textContent).not.toContain('Foreign archive history');
        const remove = await removeItem(CLEAN_MERGED);
        expect(remove.getAttribute('aria-disabled')).toBe('true');
        expect(remove.textContent).toContain('Another space or folder has chats in this worktree');
        await click(row(CLEAN_MERGED)!.querySelector<HTMLElement>('button[aria-label^="More for"]')!);
        await click(textButton(confirmation(), 'Tidy up')!);
        const selected = row(CLEAN_MERGED)?.querySelector<HTMLInputElement>('input[type="checkbox"]');
        expect([selected?.disabled, selected?.checked]).toEqual([true, false]);
        await click(textButton(confirmation(), 'Remove 1 worktree…')!);
        await settle();
        await confirm('Remove 1 worktree');
        expect(removals()).toEqual([expect.objectContaining({ path: DETACHED_MERGED, tidy: true })]);
        expect(data.chats.find(item => item.id === 'foreign-chat')?.archivedAt).toBe(1234);
    });

    it('lets the person select changed and unmerged worktrees after showing their consequences', async () => {
        await open({ data: dataWithKinds() });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const choices = [
            ...confirmation().querySelectorAll<HTMLInputElement>(
                'input[type="checkbox"][aria-label^="Remove "]:checked'
            ),
        ];
        for (const choice of choices) await click(choice);
        const dirty = confirmation().querySelector<HTMLInputElement>(
            `input[aria-label="Remove one-change: ${ONE_CHANGE}"]`
        )!;
        const unmerged = confirmation().querySelector<HTMLInputElement>(
            `input[aria-label="Remove wip/pricing: ${CLEAN_UNMERGED}"]`
        )!;
        expect([dirty.disabled, dirty.checked, unmerged.disabled, unmerged.checked]).toEqual([
            false,
            false,
            false,
            false,
        ]);
        await click(dirty);
        await click(unmerged);
        await click(textButton(confirmation(), 'Remove 2 worktrees…')!);
        await settle();
        expect(confirmation().textContent).toContain('Uncommitted changes will be lost');
        await confirm('Remove 2 worktrees');
        expect(removals()).toEqual([
            expect.objectContaining({ path: CLEAN_UNMERGED }),
            expect.objectContaining({ path: ONE_CHANGE, discard: true }),
        ]);
        expect(removals().every(command => !('deleteBranch' in command))).toBe(true);
    });

    it('preselects and archives an idle linked chat and its thread in another worktree', async () => {
        const data = dataWithKinds();
        const chat = data.chats.find(item => item.id === 'c-10')!;
        chat.archivedAt = undefined;
        chat.workspace = { id: 'linked', path: CLEAN_MERGED, folderId: 'fld_car_rental', ready: true, managed: false };
        const thread = {
            ...chat,
            id: 'linked-thread',
            parentChatId: chat.id,
            workspace: undefined,
            orchestratorRunId: undefined,
        };
        data.chats.push(thread);
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const linked = confirmation().querySelector<HTMLInputElement>(
            `input[aria-label="Remove feature/done: ${CLEAN_MERGED}"]`
        )!;
        expect([linked.checked, linked.disabled]).toEqual([true, false]);
        const api = confirmation().querySelector<HTMLInputElement>(
            `input[aria-label^="Remove "][aria-label$="${DETACHED_MERGED}"]`
        )!;
        await click(api);
        await click(textButton(confirmation(), 'Remove 1 worktree…')!);
        await settle();
        expect(confirmation().textContent).toContain('Linked chats and their threads will be archived');
        await confirm('Remove 1 worktree');
        expect(removals()).toEqual([
            expect.objectContaining({
                path: CLEAN_MERGED,
                tidy: true,
                chatDisposition: 'archive',
                expectedChatIds: expect.arrayContaining([chat.id, thread.id]),
            }),
        ]);
        const snapshot = await store.transport.getProjectSnapshot(FIXTURE_PROJECT_ID);
        expect(
            snapshot.chats
                .filter(item => item.id === chat.id || item.id === thread.id)
                .every(item => item.archivedAt !== undefined)
        ).toBe(true);
    });

    it('does not preselect worktrees with a running descendant, changes or unmerged commits', async () => {
        const data = dataWithKinds();
        const chat = data.chats.find(item => item.id === 'c-10')!;
        chat.archivedAt = undefined;
        chat.workspace = { id: 'linked', path: CLEAN_MERGED, folderId: 'fld_car_rental', ready: true, managed: false };
        const thread = {
            ...chat,
            id: 'running-child',
            parentChatId: chat.id,
            workspace: undefined,
            orchestratorRunId: 'running-child-run',
        };
        data.chats.push(thread);
        data.worktrees!['/Users/dev/car-rental-api']![0]!.active = true;
        const template = data.runs.find(run => run.id === 'r-orch-10')!;
        data.runs.push({
            ...template,
            id: 'running-child-run',
            rootRunId: 'running-child-run',
            chatId: thread.id,
            status: 'running',
        });
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        const checked = (label: string, path: string) =>
            confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove ${label}: ${path}"]`)!.checked;
        expect([
            checked('feature/done', CLEAN_MERGED),
            checked('one-change', ONE_CHANGE),
            checked('wip/pricing', CLEAN_UNMERGED),
            confirmation().querySelector<HTMLInputElement>(
                `input[aria-label^="Remove "][aria-label$="${DETACHED_MERGED}"]`
            )!.checked,
        ]).toEqual([false, false, false, false]);
    });

    it('removes two selected worktrees when the first archives a thread linked to the second', async () => {
        const data = dataWithKinds();
        const chat = data.chats.find(item => item.id === 'c-10')!;
        chat.archivedAt = undefined;
        chat.workspace = {
            id: 'linked-parent',
            path: CLEAN_MERGED,
            folderId: 'fld_car_rental',
            ready: true,
            managed: false,
        };
        const thread = {
            ...chat,
            id: 'linked-thread',
            parentChatId: chat.id,
            workspace: {
                id: 'linked-child',
                path: CLEAN_UNMERGED,
                folderId: 'fld_car_rental',
                ready: true,
                managed: false,
            },
            orchestratorRunId: undefined,
        };
        data.chats.push(thread);
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const choices = [
            ...confirmation().querySelectorAll<HTMLInputElement>(
                'input[type="checkbox"][aria-label^="Remove "]:checked'
            ),
        ];
        for (const choice of choices) await click(choice);
        await click(
            confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove feature/done: ${CLEAN_MERGED}"]`)!
        );
        await click(
            confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove wip/pricing: ${CLEAN_UNMERGED}"]`)!
        );
        await click(textButton(confirmation(), 'Remove 2 worktrees…')!);
        await settle();
        await confirm('Remove 2 worktrees');
        expect(removals()).toEqual([
            expect.objectContaining({ path: CLEAN_MERGED, chatDisposition: 'archive' }),
            expect.objectContaining({ path: CLEAN_UNMERGED, chatDisposition: 'archive' }),
        ]);
    });

    it('refuses a selected worktree while a linked chat is working', async () => {
        const data = dataWithKinds();
        const chat = data.chats.find(item => item.id === 'c-10')!;
        chat.archivedAt = undefined;
        chat.workspace = { id: 'linked', path: CLEAN_MERGED, folderId: 'fld_car_rental', ready: true, managed: false };
        data.runs.find(run => run.id === chat.orchestratorRunId)!.status = 'running';
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const choices = [
            ...confirmation().querySelectorAll<HTMLInputElement>(
                'input[type="checkbox"][aria-label^="Remove "]:checked'
            ),
        ];
        for (const choice of choices) await click(choice);
        await click(
            confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove feature/done: ${CLEAN_MERGED}"]`)!
        );
        await click(textButton(confirmation(), 'Remove 1 worktree…')!);
        await settle();
        expect(confirmation().textContent).toContain('Worktrees with running chats will be skipped');
        await confirm('Remove 1 worktree');
        expect(removals()).toEqual([]);
        await checkTidyFailure(CLEAN_MERGED);
    });

    it('refuses a changed workspace identity during the final safety check', async () => {
        const data = dataWithKinds();
        const base = new FixtureTransport({ data });
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const choices = [
            ...confirmation().querySelectorAll<HTMLInputElement>(
                'input[type="checkbox"][aria-label^="Remove "]:checked'
            ),
        ];
        for (const choice of choices) await click(choice);
        await click(
            confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove one-change: ${ONE_CHANGE}"]`)!
        );
        await click(textButton(confirmation(), 'Remove 1 worktree…')!);
        await settle();
        getProjectWorktrees.mockImplementationOnce(projectId => base.getProjectWorktrees(projectId));
        getProjectWorktrees.mockImplementationOnce(async projectId => {
            const groups = await base.getProjectWorktrees(projectId);
            groups
                .find(group => group.folderId === 'fld_car_rental')!
                .worktrees.find(row => row.path === ONE_CHANGE)!.workspaceId = 'replacement';
            return groups;
        });
        await confirm('Remove 1 worktree');
        expect(removals()).toEqual([]);
        await checkTidyFailure(ONE_CHANGE);
    });

    it('refuses to discard changes added after the selection preview', async () => {
        const data = dataWithKinds();
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const choices = [
            ...confirmation().querySelectorAll<HTMLInputElement>(
                'input[type="checkbox"][aria-label^="Remove "]:checked'
            ),
        ];
        for (const choice of choices) await click(choice);
        await click(
            confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove one-change: ${ONE_CHANGE}"]`)!
        );
        await click(textButton(confirmation(), 'Remove 1 worktree…')!);
        await settle();
        data.worktrees![CAR_RENTAL]!.find(row => row.path === ONE_CHANGE)!.changes = 2;
        await confirm('Remove 1 worktree');
        expect(removals()).toEqual([]);
        await checkTidyFailure(ONE_CHANGE);
    });

    it('keeps already archived chats archived with a compact cleanup confirmation', async () => {
        const data = dataWithKinds();
        const archived = data.chats.find(chat => chat.id === 'c-10')!;
        archived.workspace = {
            id: 'archived-only',
            path: CLEAN_MERGED,
            folderId: 'fld_car_rental',
            ready: true,
            managed: false,
        };
        data.worktrees!['/Users/dev/car-rental-api'] = [];
        await open({ data });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        expect(
            confirmation().querySelector<HTMLInputElement>(`input[aria-label="Remove feature/done: ${CLEAN_MERGED}"]`)
                ?.checked
        ).toBe(true);
        await click(textButton(confirmation(), 'Remove 1 worktree…')!);
        await settle();
        expect(confirmation().textContent).toContain('Remove 1 worktree?');
        expect(confirmation().textContent).toContain('Also delete merged branches');
        expect(confirmation().textContent).not.toContain(archived.title);
        expect(confirmation().textContent).not.toContain(CLEAN_MERGED);
        await confirm('Remove 1 worktree');
        const snapshot = await store.transport.getProjectSnapshot(FIXTURE_PROJECT_ID);
        expect(snapshot.chats.find(chat => chat.id === archived.id)?.archivedAt).toBe(archived.archivedAt);
    });

    it('sends a pinned origin deletion only after the bulk removal switch is enabled', async () => {
        const data = dataWithKinds();
        const workspaceId = 'archived-only';
        data.chats.find(chat => chat.id === 'c-10')!.workspace = {
            id: workspaceId,
            path: CLEAN_MERGED,
            folderId: 'fld_car_rental',
            ready: true,
            managed: false,
        };
        data.worktrees!['/Users/dev/car-rental-api'] = [];
        const branch = { name: 'feature/done', commit: 'aaa1111'.padEnd(40, '0') };
        const origin = { branch: branch.name, commit: 'b'.repeat(40), url: 'https://example.test/org/repo.git' };
        const getWorktreeRemovalOptions = vi.fn(async () => ({
            removable: true,
            path: CLEAN_MERGED,
            workspaceId,
            folderId: 'fld_car_rental',
            confirmation: { dirty: false, contentPin: 'c'.repeat(64), branch, origin },
        }));
        const base = new FixtureTransport({ data });
        const send = vi.fn<Transport['command']>(async input => {
            if (input.type === 'workspace.remove') throw new Error('Lost removal response');
            return base.command(input);
        });
        const getWorktreeRemovalStatus = vi.fn(async () => ({ originOutcome: 'deleted' }));
        await open({ data, overrides: { getWorktreeRemovalOptions, getWorktreeRemovalStatus, command: send } });
        await click(textButton(confirmation(), 'Tidy up')!);
        await click(textButton(confirmation(), 'Remove 1 worktree…')!);
        await settle();
        const originSwitch = [...confirmation().querySelectorAll<HTMLInputElement>('input[role="switch"]')].at(-1)!;
        expect(originSwitch.checked).toBe(false);
        expect(getWorktreeRemovalOptions).not.toHaveBeenCalled();
        await click(originSwitch);
        await settle();
        expect(confirmation().textContent).toContain('origin/feature/done');
        await confirm('Remove 1 worktree');
        expect(send.mock.calls.filter(([input]) => input.type === 'workspace.remove')).toEqual([
            [
                expect.objectContaining({
                    deleteBranch: true,
                    expectedBranch: branch,
                    expectedOrigin: origin,
                    expectedContentPin: 'c'.repeat(64),
                }),
            ],
        ]);
        const requestId = send.mock.calls.find(([input]) => input.type === 'workspace.remove')?.[0].requestId;
        expect(requestId).toBeTruthy();
        expect(getWorktreeRemovalStatus).toHaveBeenCalledExactlyOnceWith(
            FIXTURE_PROJECT_ID,
            `native-worktree:${requestId}`
        );
    });

    it('keeps Settings open and reports progress while cleanup is running', async () => {
        const data = dataWithKinds();
        const base = new FixtureTransport({ data });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const delayed = vi.fn<Transport['command']>(async input => {
            if (input.type === 'workspace.remove' && input.path === DETACHED_MERGED) await gate;
            return base.command(input);
        });
        await open({ data, overrides: { command: delayed } });
        const host = document.createElement('div');
        document.body.append(host);
        const region = createRoot(host);
        act(() => region.render(<ToastRegion />));
        try {
            await click(textButton(confirmation(), 'Tidy up')!);
            await click(textButton(confirmation(), 'Remove 2 worktrees…')!);
            await settle();
            const branch = confirmation().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
            await click(branch);
            expect(branch.checked).toBe(false);
            await confirm('Remove 2 worktrees');
            expect(Modal.opened.map(modal => modal.name)).toEqual(['settings']);
            expect(document.body.textContent).toContain('1 of 2 processed');
            expect(document.body.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('1');
            await act(async () => release());
            await settle();
            expect(Modal.opened.map(modal => modal.name)).toEqual(['settings']);
            expect(document.body.textContent).toContain('Removed 2 worktrees');
            expect(document.body.querySelector('[role="progressbar"]')).toBeNull();
            expect(delayed.mock.calls.filter(([input]) => input.type === 'workspace.remove')).toEqual([
                [expect.not.objectContaining({ deleteBranch: true })],
                [expect.not.objectContaining({ deleteBranch: true })],
            ]);
        } finally {
            await act(async () => release());
            act(() => region.unmount());
            host.remove();
        }
    });

    it('prevents overlapping cleanup and refreshes a reopened selection after completion', async () => {
        const data = dataWithKinds();
        const base = new FixtureTransport({ data });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const delayed = vi.fn<Transport['command']>(async input => {
            if (input.type === 'workspace.remove' && input.path === DETACHED_MERGED) await gate;
            return base.command(input);
        });
        await open({ data, overrides: { command: delayed } });
        try {
            await click(textButton(confirmation(), 'Tidy up')!);
            await click(textButton(confirmation(), 'Remove 2 worktrees…')!);
            await confirm('Remove 2 worktrees');
            expect(confirmation().querySelector('input[aria-label^="Remove "]')).toBeNull();
            expect(textButton(confirmation(), 'Tidy up')).toBeDefined();
            expect(Modal.opened.map(modal => modal.name)).toEqual(['settings']);
            act(() => store.ui.showSettingsPage('chat'));
            await settle();
            act(() => store.ui.openWorktreeSettings(FIXTURE_PROJECT_ID));
            await settle();
            await click(textButton(confirmation(), 'Tidy up')!);
            await click(textButton(confirmation(), 'Remove 1 worktree…')!);
            expect(Modal.opened).toHaveLength(1);
            expect(
                toast.queue.visibleToasts.some(item => item.content.message === 'Worktree cleanup is already running')
            ).toBe(true);
            await act(async () => release());
            await settle();
            expect(row(DETACHED_MERGED)).toBeNull();
            expect(confirmation().querySelector('input[aria-label^="Remove "]')).toBeNull();
            expect(textButton(confirmation(), 'Tidy up')).toBeDefined();
        } finally {
            await act(async () => release());
        }
    });

    it('clears cleanup selection after an individual removal', async () => {
        await open();
        await click(textButton(confirmation(), 'Tidy up')!);
        expect(confirmation().querySelector('input[aria-label^="Remove "]')).not.toBeNull();
        await askToRemove(ONE_CHANGE);
        await confirm('Remove worktree');
        expect(row(ONE_CHANGE)).toBeNull();
        expect(confirmation().querySelector('input[aria-label^="Remove "]')).toBeNull();
        expect(textButton(confirmation(), 'Tidy up')).toBeDefined();
    });

    it('does not remove anything when the selection is cleared', async () => {
        await open({ data: dataWithKinds() });
        await click(textButton(confirmation(), 'Tidy up')!);
        await settle();
        const choices = [
            ...confirmation().querySelectorAll<HTMLInputElement>(
                'input[type="checkbox"][aria-label^="Remove "]:checked'
            ),
        ];
        for (const choice of choices) await click(choice);
        expect(textButton(confirmation(), 'Remove 0 worktrees…')?.disabled).toBe(true);
        const toggle = textButton(confirmation(), 'Exit tidy up')!;
        act(() => toggle.focus());
        await click(toggle);
        expect(textButton(confirmation(), 'Remove 0 worktrees…')).toBeUndefined();
        expect(document.activeElement).toBe(textButton(confirmation(), 'Tidy up'));
        expect(removals()).toEqual([]);
    });

    describe('a list that cannot be read after the removal', () => {
        it('says so beside a Try again, so the removed row does not stay on screen unmarked', async () => {
            const data = dataWithKinds();
            const base = new FixtureTransport({ data });
            const read = vi.fn(async (projectId: string) => {
                if (read.mock.calls.length === 4) throw new Error('git did not answer');

                return base.getProjectWorktrees(projectId);
            });

            await open({
                data,
                overrides: { getProjectWorktrees: read, command: (input: CommandInput) => base.command(input) },
            });
            await askToRemove(CLEAN_MERGED);
            await confirm('Remove worktree');

            const manage = document.body.querySelector<HTMLElement>('[data-modal-window]')!;

            expect(manage.textContent).toContain("Couldn't refresh the list");
            // The list on screen is the earlier one: the row it still shows is the one that was removed.
            expect(row(CLEAN_MERGED)).not.toBeNull();

            await click(textButton(manage, 'Try again')!);
            await settle();

            expect(manage.textContent).not.toContain("Couldn't refresh the list");
            expect(row(CLEAN_MERGED)).toBeNull();
        });
    });
});
