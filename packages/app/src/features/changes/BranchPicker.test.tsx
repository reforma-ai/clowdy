// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_BASE_COMMIT,
    FIXTURE_PROJECT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { RootStore, RootStoreProvider } from '../../stores';
import { onFolderGitRefresh, openEffects } from '../openWith';
import { ChangesSidebar } from './ChangesSidebar';
import { type GitPlaceKey, gitFactsOf } from './gitFacts';
import { placeChangesOf } from './PlaceChanges';

import type { GitBranchDeleteResult, GitSwitchResult } from '@clowdy/protocol';
import type { FixtureBranchScript } from '../../daemon/fixtureGitBranches';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceChanges } from './PlaceChanges';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest: the parts of the picker are, to follow the model they read.
vi.mock('./BranchPicker', async importOriginal => ({
    BranchPicker: observer((await importOriginal<typeof import('./BranchPicker')>()).BranchPicker),
}));
vi.mock('./BranchList', async importOriginal => ({
    BranchList: observer((await importOriginal<typeof import('./BranchList')>()).BranchList),
}));
vi.mock('./NewBranchForm', async importOriginal => ({
    NewBranchForm: observer((await importOriginal<typeof import('./NewBranchForm')>()).NewBranchForm),
}));
vi.mock('./DirtyChoiceForm', async importOriginal => ({
    DirtyChoiceForm: observer((await importOriginal<typeof import('./DirtyChoiceForm')>()).DirtyChoiceForm),
}));
vi.mock('./BranchStash', async importOriginal => {
    const original = await importOriginal<typeof import('./BranchStash')>();

    return { ...original, BranchStashEntry: observer(original.BranchStashEntry) };
});
vi.mock('./SwitchReasons', async importOriginal => ({
    SwitchReasons: observer((await importOriginal<typeof import('./SwitchReasons')>()).SwitchReasons),
}));

const WORKTREE: GitPlaceKey = {
    projectId: FIXTURE_PROJECT_ID,
    folderId: 'fld_car_rental',
    workspaceId: 'wks_ab12cd34',
};
const CHECKOUT: GitPlaceKey = { projectId: FIXTURE_PROJECT_ID, folderId: 'fld_car_rental' };

const Sidebar = observer(ChangesSidebar);

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let transport: FixtureTransport;
let model: PlaceChanges;
let stop: () => void;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const press = (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const keyOn = (target: Element, key: string) =>
    act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        target.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true, cancelable: true }));
    });
const type = (input: HTMLInputElement, text: string) =>
    act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });

/** The button that names the branch in the sidebar header. */
const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Current branch"]');
const branchLabel = () => trigger()?.querySelector('[data-branch-name]')?.textContent;
const popover = () => document.querySelector<HTMLElement>('[data-modal-clickout-layer]');
const search = () => document.querySelector<HTMLInputElement>('input[placeholder="Filter branches"]')!;
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
const row = (name: string) => rows().find(candidate => candidate.dataset.key === name)!;
const alert = () => document.querySelector('[role="alert"]');
const fieldNamed = (label: string) => document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const buttonOf = (text: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(
        candidate => candidate.textContent?.trim() === text
    );
const radios = () => [...document.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
const stashRow = () =>
    [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(candidate =>
        candidate.textContent?.includes('Stashed changes')
    );

let currentPlace: Place;

async function draw(place = currentPlace) {
    currentPlace = place;
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Sidebar model={model} place={place} projectId={FIXTURE_PROJECT_ID} toggle={null} />
            </RootStoreProvider>
        )
    );
    await settle();
    await settle();
}

/** The sidebar of the folder's own checkout (or, with `key`, of the chat's worktree) on the fixtures, with the scripts of `&branches=` the test says. */
async function start({
    branches,
    key = CHECKOUT,
    worktree = key.workspaceId !== undefined,
    clean = false,
}: {
    branches?: FixtureBranchScript[];
    key?: GitPlaceKey;
    worktree?: boolean;
    clean?: boolean;
} = {}) {
    transport = new FixtureTransport({
        data: worktree ? withFixtureWorkspace(createFixtureData()) : createFixtureData(),
        branches,
        gitWrites: clean ? { clean: true } : undefined,
    });
    store = new RootStore(transport);
    await store.load();
    store.selectProject(FIXTURE_PROJECT_ID);

    const facts = gitFactsOf(transport);
    const project = store.selectedProject!;
    const folder = project.project.folders.find(candidate => candidate.id === key.folderId)!;
    const place: Place = key.workspaceId ? { folder, workspace: project.chats.get('c-9')!.workspace! } : { folder };

    stop = facts.observe(key);
    model = placeChangesOf(transport, facts.of(key));
    await settle();
    await draw(place);
}

async function open() {
    // A press in a window focuses the button it is on, which is where the popover gives the focus back to.
    trigger()!.focus();
    await press(trigger()!);
    await settle();
    await settle();
}

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    stop?.();
    store.dispose();
    document.body.innerHTML = '';
    toast.queue.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('deleting a branch from the branch picker', () => {
    const ask = async (name: string) => {
        await act(async () => {
            row(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
        });
        await settle();
        const item = document.querySelector('[role="menuitem"][data-key="delete"]');
        expect(item?.textContent).toContain('Delete branch…');
        await press(item!);
        await settle();
        await settle();
    };
    const confirmation = () =>
        [...document.querySelectorAll('[data-modal-window]')].find(panel =>
            panel.textContent?.includes('Delete branch')
        );
    const originSwitch = () => confirmation()?.querySelector<HTMLInputElement>('input[role="switch"]');
    const checkout = { folderId: CHECKOUT.folderId };

    it('cancels without deleting, then deletes a local branch while retaining origin by default', async () => {
        await start({ branches: ['remote'], clean: true });
        const remove = vi.spyOn(transport, 'deleteGitBranch');
        const switchTo = vi.spyOn(transport, 'switchGitBranch');
        await open();
        await ask('dev');
        expect(confirmation()?.textContent).toContain('Delete dev?');
        expect(confirmation()?.textContent).toContain('not merged');
        expect(confirmation()?.textContent).not.toContain('Delete the local branch');
        expect(originSwitch()?.checked).toBe(false);
        await press(buttonOf('Cancel')!);
        await settle();
        expect(remove.mock.calls.map(call => call[2].action)).toEqual(['preview']);

        await open();
        await ask('dev');
        await press(buttonOf('Delete branch')!);
        await settle();
        expect(remove.mock.calls.at(-1)?.[2]).toEqual({
            action: 'delete',
            branch: 'dev',
            localCommit: FIXTURE_BASE_COMMIT,
            localUnmerged: true,
        });
        expect(switchTo).not.toHaveBeenCalled();
        const listing = await transport.getGitBranches(FIXTURE_PROJECT_ID, checkout);
        expect(listing).toMatchObject({
            isRepository: true,
            local: [{ name: 'main' }],
            remote: expect.arrayContaining([{ name: 'dev' }]),
        });
    });

    it('combines warnings and includes origin in deletion when the switch is on', async () => {
        await start({ branches: ['remote', 'idle'], clean: true });
        await open();
        await press(row('dev'));
        await settle();
        expect(branchLabel()).toBe('dev');
        const remove = vi.spyOn(transport, 'deleteGitBranch');

        await open();
        await ask('dev');
        expect(confirmation()?.textContent).toContain('Switch to main');
        expect(originSwitch()?.checked).toBe(false);
        expect(confirmation()?.querySelector('[role="status"]')?.textContent).not.toContain('origin');
        await press(originSwitch()!);
        expect(originSwitch()?.checked).toBe(true);
        const warnings = confirmation()?.querySelectorAll('[role="status"]');
        expect(warnings).toHaveLength(1);
        expect(warnings?.[0]?.textContent).toContain('The local branch and the branch on origin');
        await press(buttonOf('Delete branch')!);
        await settle();

        expect(remove.mock.calls.at(-1)?.[2]).toEqual({
            action: 'delete',
            branch: 'dev',
            localCommit: FIXTURE_BASE_COMMIT,
            originCommit: FIXTURE_BASE_COMMIT,
            localUnmerged: true,
            originUnmerged: true,
            switchTo: 'main',
        });
        expect(trigger()?.textContent).toBe('main');
        const listing = await transport.getGitBranches(FIXTURE_PROJECT_ID, checkout);
        if (!listing.isRepository) throw new Error('Expected a repository');
        expect(listing.local.some(branch => branch.name === 'dev')).toBe(false);
        expect(listing.origin?.some(branch => branch.name === 'dev')).toBe(false);
    });

    it('deletes a remote-only branch with explicit confirmation and no local action', async () => {
        await start({ branches: ['remote'], clean: true });
        const remove = vi.spyOn(transport, 'deleteGitBranch');
        await open();
        await ask('feature/search');
        expect(confirmation()?.textContent).toContain('Delete origin/feature/search?');
        expect(originSwitch()).toBeNull();
        await press(buttonOf('Delete branch')!);
        await settle();
        expect(remove.mock.calls.at(-1)?.[2]).toEqual({
            action: 'delete',
            branch: 'feature/search',
            originCommit: FIXTURE_BASE_COMMIT,
            originUnmerged: true,
        });
    });

    it('does not open a stale confirmation after leaving the sidebar while a deletion preview is pending', async () => {
        await start({ branches: ['remote'], clean: true });
        let finish: (result: GitBranchDeleteResult) => void = () => undefined;
        const remove = vi.spyOn(transport, 'deleteGitBranch').mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finish = resolve;
                })
        );

        await open();
        await ask('dev');
        expect(confirmation()).toBeUndefined();
        expect(trigger()?.querySelector('[data-size]')).toBeNull();
        await act(async () => root.render(null));
        await act(async () => finish({ state: 'preview', branch: 'dev', localCommit: FIXTURE_BASE_COMMIT }));
        await settle();
        expect(confirmation()).toBeUndefined();
        expect(remove.mock.calls.map(call => call[2].action)).toEqual(['preview']);
    });

    it('disables the branch button while a deletion preview is pending', async () => {
        await start({ branches: ['remote'], clean: true });
        let finish: (result: GitBranchDeleteResult) => void = () => undefined;
        vi.spyOn(transport, 'deleteGitBranch').mockImplementationOnce(
            () =>
                new Promise(resolve => {
                    finish = resolve;
                })
        );

        await open();
        await ask('dev');
        expect(trigger()?.disabled).toBe(true);
        await press(trigger()!);
        expect(popover()).toBeNull();
        await act(async () => finish({ state: 'preview', branch: 'dev', localCommit: FIXTURE_BASE_COMMIT }));
        await settle();
        expect(confirmation()).toBeDefined();
        expect(trigger()?.disabled).toBe(false);
    });

    it('closes confirmation while deletion is pending and reports success', async () => {
        await start({ branches: ['remote'], clean: true });
        await open();
        await ask('dev');

        const deleteBranch = transport.deleteGitBranch.bind(transport);
        let finish = () => {};
        vi.spyOn(transport, 'deleteGitBranch').mockImplementationOnce(
            (...args) =>
                new Promise(resolve => {
                    finish = () => void deleteBranch(...args).then(resolve);
                })
        );

        await press(buttonOf('Delete branch')!);
        await settle();
        expect(confirmation()).toBeUndefined();
        expect(toast.queue.visibleToasts.some(item => item.content.title === 'Deleting dev')).toBe(true);
        expect(trigger()?.querySelector('[data-size]')).toBeNull();
        expect(trigger()?.textContent).toBe('main');
        expect(trigger()?.disabled).toBe(true);

        await act(async () => finish());
        await settle();
        expect(confirmation()).toBeUndefined();
        expect(trigger()?.disabled).toBe(false);
        expect(toast.queue.visibleToasts.some(item => item.content.message === 'Deleted dev')).toBe(true);
    });

    it('notifies folder Git listeners after deleting a branch', async () => {
        await start({ branches: ['remote'], clean: true });
        await open();
        await ask('dev');

        const refreshed = vi.fn();
        const stop = onFolderGitRefresh((projectId, folderId) => refreshed(projectId, folderId));
        try {
            await press(buttonOf('Delete branch')!);
            await settle();
            expect(refreshed).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, CHECKOUT.folderId);
        } finally {
            stop();
        }
    });

    it('reports a deletion refusal after closing the confirmation', async () => {
        await start({ branches: ['remote'], clean: true });
        await open();
        await ask('dev');
        vi.spyOn(transport, 'deleteGitBranch').mockRejectedValueOnce(new Error('Branch changed'));
        await press(buttonOf('Delete branch')!);
        await settle();
        expect(confirmation()).toBeUndefined();
        expect(toast.queue.visibleToasts.some(item => item.content.message?.includes('Branch changed'))).toBe(true);
    });

    it('opens branch actions with the keyboard for the highlighted branch', async () => {
        await start({ branches: ['remote'], clean: true });
        await open();
        await type(search(), 'dev');
        await settle();
        await keyOn(search(), 'ArrowDown');
        await act(async () => {
            search().dispatchEvent(
                new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true, cancelable: true })
            );
        });
        await settle();
        const item = document.querySelector('[role="menuitem"][data-key="delete"]');
        expect(item?.textContent).toContain('Delete branch…');
        await press(item!);
        await settle();
        expect(confirmation()?.textContent).toContain('Delete dev?');
    });
});

describe('copying a branch from the branch picker', () => {
    it.each([
        ['dev', 'dev', false],
        ['feature/search', 'origin/feature/search', false],
        ['main', 'main', true],
        ['clowdy/ab12cd34', 'clowdy/ab12cd34', true],
    ])('copies %s without switching or deleting it', async (name, expected, deleteDisabled) => {
        const write = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } });
        await start({ branches: ['remote', 'held'], clean: true });
        const remove = vi.spyOn(transport, 'deleteGitBranch');
        const switchTo = vi.spyOn(transport, 'switchGitBranch');
        await open();
        if (!row(name)) await press(buttonOf('Show unavailable branches')!);

        await act(async () => {
            row(name).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
        });
        await settle();
        const copy = document.querySelector('[role="menuitem"][data-key="copy"]')!;
        const removeItem = document.querySelector('[role="menuitem"][data-key="delete"]')!;
        expect(copy.textContent).toContain('Copy branch name');
        expect(copy.getAttribute('aria-disabled')).not.toBe('true');
        expect(removeItem.getAttribute('aria-disabled') === 'true').toBe(deleteDisabled);

        await press(copy);
        await settle();
        expect(write).toHaveBeenCalledExactlyOnceWith(expected);
        expect(remove).not.toHaveBeenCalled();
        expect(switchTo).not.toHaveBeenCalled();
        expect(trigger()?.textContent).toBe('main');
        expect(document.querySelector('[data-branch-context-menu]')).toBeNull();
    });

    it('opens the row actions menu from the hover ellipsis button without switching branches', async () => {
        const write = vi.fn().mockResolvedValue(undefined);
        vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: write } });
        await start({ branches: ['remote'], clean: true });
        await open();

        const mainRow = row('main');
        expect(mainRow.querySelector('[data-show="item-rest"]')).toBeTruthy();
        const moreButton = mainRow.querySelector<HTMLButtonElement>('button[aria-label="Branch actions"]')!;
        expect(moreButton.closest('[data-show="item-hover"]')).toBeTruthy();

        await press(moreButton);
        await settle();
        expect(document.querySelector('[data-branch-context-menu]')).toBeTruthy();
        expect(mainRow.querySelector('[data-menu-open]')).toBeTruthy();

        await press(document.querySelector('[role="menuitem"][data-key="copy"]')!);
        await settle();
        expect(write).toHaveBeenCalledExactlyOnceWith('main');
        expect(trigger()?.textContent).toBe('main');
    });
});

describe("the branch of the Changes sidebar, for the folder's own checkout", () => {
    it('is a button that names the branch the checkout is on, and opens nothing until it is pressed', async () => {
        await start();

        expect(trigger()?.tagName).toBe('BUTTON');
        expect(trigger()?.textContent).toBe('main');
        expect(trigger()?.getAttribute('aria-label')).toBe('Current branch: main');
        expect(popover()).toBeNull();
    });

    it('opens with search, the default branch, and the current branch checked, and reads the branches when it opens', async () => {
        await start({ branches: ['remote'] });

        const read = vi.spyOn(transport, 'getGitBranches');

        await open();

        expect(read).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, { folderId: 'fld_car_rental' });
        expect(search()).not.toBeNull();
        // The list is drawn while the branches are read, so the search field takes focus after its 50 ms, as in every picker.
        await vi.waitFor(() => expect(document.activeElement).toBe(search()));
        expect(rows().map(candidate => candidate.dataset.key)).toEqual([
            'main',
            'dev',
            'feature/search',
            'release/2.1',
            'chore/deps',
        ]);
        expect(popover()?.textContent).not.toMatch(/Default|Local|Remote/);
        expect(popover()?.textContent).toMatch(/main.*Recent.*dev.*Other branches.*origin\/feature\/search/s);
        expect(row('main').querySelector('[aria-label="Current"]')).not.toBeNull();
        expect(row('main').hasAttribute('data-highlighted')).toBe(true);
        expect(row('main').getAttribute('aria-label')).toBe('main, current');
        expect(row('dev').querySelector('[aria-label="Current"]')).toBeNull();
        expect(row('dev').hasAttribute('data-highlighted')).toBe(false);
        expect(buttonOf('New branch…')).toBeDefined();
    });

    it('shows a branch that a worktree has as a row that is off and says where, and picks nothing from it', async () => {
        await start({ branches: ['held'] });

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();

        expect(row('clowdy/ab12cd34')).toBeUndefined();
        await press(buttonOf('Show unavailable branches')!);
        const held = row('clowdy/ab12cd34');

        expect(held.getAttribute('aria-disabled')).toBe('true');
        expect(held.textContent).toContain('Checked out in ~/…/ab12cd34/car-rental');
        expect(held.closest('[role="group"]')?.getAttribute('aria-label')).toBe('Unavailable');
        expect(rows().map(candidate => candidate.getAttribute('aria-disabled') === 'true')).toEqual([
            false,
            false,
            true,
            true,
        ]);
        expect(row('feature/payments').getAttribute('aria-disabled')).toBe('true');

        await press(held);
        await settle();
        expect(switchTo).not.toHaveBeenCalled();

        // Enter on a filter that leaves only that row does not switch to it either.
        await type(search(), 'ab12cd');
        await keyOn(search(), 'Enter');
        await settle();
        expect(switchTo).not.toHaveBeenCalled();
        expect(popover()).not.toBeNull();
    });

    it('finds unavailable branches while filtering and hides them again when the filter is cleared', async () => {
        await start({ branches: ['held'] });
        await open();
        await type(search(), 'ab12cd');
        expect(row('clowdy/ab12cd34').getAttribute('aria-disabled')).toBe('true');
        await type(search(), '');
        expect(row('clowdy/ab12cd34')).toBeUndefined();
        expect(buttonOf('Show unavailable branches')).toBeDefined();
    });

    it('filters as the person types, on every word in any order', async () => {
        await start({ branches: ['remote'] });
        await open();

        await type(search(), 'search origin/feat');
        expect(rows().map(candidate => candidate.dataset.key)).toEqual(['feature/search']);

        await type(search(), 'zzz');
        expect(rows()).toHaveLength(0);
        expect(popover()?.textContent).toContain('Nothing found');
    });

    it("switches on a press: the popover shuts, the button names the new branch, and the status, the changes and the folder's branch are read again", async () => {
        await start();

        const info = vi.spyOn(transport, 'getProjectsInfo');
        const status = vi.spyOn(transport, 'getGitStatus');

        await open();
        info.mockClear();
        status.mockClear();
        await press(row('dev'));
        await settle();
        await settle();

        expect(popover()).toBeNull();
        expect(branchLabel()).toBe('dev');
        expect(container.querySelector('button[aria-label="Comparison base: main"]')).toBeTruthy();
        expect(status).toHaveBeenCalled();
        expect(info).toHaveBeenCalled();
    });

    it('shows the origin prefix until checkout creates the local branch', async () => {
        await start({ branches: ['remote'] });

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();
        expect(row('feature/search').textContent).toBe('origin/feature/search');
        await press(row('feature/search'));
        await settle();
        await settle();

        expect(switchTo).toHaveBeenCalledExactlyOnceWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            'feature/search',
            undefined,
            undefined
        );
        expect(branchLabel()).toBe('feature/search');

        await open();
        expect(row('feature/search').textContent).toBe('feature/search');
        expect(row('feature/search').querySelector('[aria-label="Current"]')).not.toBeNull();
        expect(rows().map(candidate => candidate.dataset.key)).not.toContain('release/2.1-gone');
    });

    it('picks with the arrows and Enter', async () => {
        await start();
        await open();
        await keyOn(search(), 'ArrowDown');
        await keyOn(search(), 'ArrowDown');
        await keyOn(search(), 'Enter');
        await settle();
        await settle();

        expect(branchLabel()).toBe('dev');
        expect(popover()).toBeNull();
    });

    it('shuts on Escape without switching', async () => {
        await start();

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();
        await keyOn(search(), 'Escape');
        await settle();

        expect(popover()).toBeNull();
        expect(switchTo).not.toHaveBeenCalled();
    });

    it('asks what happens to the changes of a dirty tree before switching, and sends nothing more until the person chooses', async () => {
        await start({ branches: ['dirty'] });

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();
        await press(row('dev'));
        await settle();
        await settle();

        expect(popover()).not.toBeNull();
        expect(alert()).toBeNull();
        expect(popover()?.textContent).toContain('Switch to dev');
        expect(popover()?.textContent).toContain('3 files changed on main');
        expect(radios().map(radio => radio.closest('label')?.textContent)).toEqual([
            'Leave my changes on mainThey are saved as its stash, ready to restore when you come back',
            'Bring my changes to devThey come along and stay uncommitted',
        ]);
        // Nothing is chosen for the person.
        expect(radios().map(radio => radio.checked)).toEqual([false, false]);
        expect(buttonOf('Switch branch')?.disabled).toBe(true);
        expect(switchTo).toHaveBeenCalledTimes(1);
        expect(trigger()?.textContent).toBe('main');
    });

    it('goes back to the list without switching when the choice is cancelled, and Escape sends nothing', async () => {
        await start({ branches: ['dirty'] });

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();
        await press(row('dev'));
        await settle();
        await settle();
        await press(document.querySelector('button[aria-label="Back without switching"]')!);
        await settle();

        expect(search()).not.toBeNull();
        expect(radios()).toHaveLength(0);
        expect(trigger()?.textContent).toBe('main');

        await press(row('dev'));
        await settle();
        await settle();
        await keyOn(radios()[0]!, 'Escape');
        await settle();

        expect(popover()).toBeNull();
        expect(switchTo).toHaveBeenCalledTimes(2);
        expect(switchTo.mock.calls.every(call => call[4] === undefined)).toBe(true);
        expect(trigger()?.textContent).toBe('main');
    });

    it('leaves the changes on the branch as its stash: the checkout is clean on the new branch, and the stash shows on the way back', async () => {
        await start({ branches: ['dirty'] });

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();
        await press(row('dev'));
        await settle();
        await settle();
        await press(radios()[0]!);
        await press(buttonOf('Switch branch')!);
        await settle();
        await settle();

        expect(switchTo).toHaveBeenLastCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            'dev',
            undefined,
            'leave'
        );
        expect(popover()).toBeNull();
        expect(branchLabel()).toBe('dev');
        expect(await transport.getGitStatus(FIXTURE_PROJECT_ID, { folderId: 'fld_car_rental' })).toMatchObject({
            entries: [],
        });
        expect(stashRow()).toBeUndefined();

        await open();
        await press(row('main'));
        await settle();
        await settle();
        await settle();

        expect(trigger()?.textContent).toBe('main');
        expect(stashRow()?.textContent).toContain('Stashed changes');
    });

    it('brings the changes along: the new branch has them and no stash is left', async () => {
        await start({ branches: ['dirty'] });
        await open();
        await press(row('dev'));
        await settle();
        await settle();
        await press(radios()[1]!);
        await press(buttonOf('Switch branch')!);
        await settle();
        await settle();

        expect(branchLabel()).toBe('dev');
        const status = await transport.getGitStatus(FIXTURE_PROJECT_ID, { folderId: 'fld_car_rental' });
        expect(status.isRepository && status.entries).toHaveLength(3);
        expect(await transport.listGitStashes(FIXTURE_PROJECT_ID, { folderId: 'fld_car_rental' })).toEqual([]);
    });

    it('never replaces a stash: leaving changes on a branch that has one is refused, with what to do', async () => {
        await start({ branches: ['dirty', 'stashed'] });
        await open();
        await press(row('dev'));
        await settle();
        await settle();
        await press(radios()[0]!);
        await press(buttonOf('Switch branch')!);
        await settle();
        await settle();

        expect(popover()).not.toBeNull();
        expect(alert()?.textContent).toBe(
            'This branch already has saved changesRestore or delete the stash of main first'
        );
        expect(trigger()?.textContent).toBe('main');
    });

    it('refuses a dirty switch from a detached head without offering a choice', async () => {
        await start();
        vi.spyOn(transport, 'switchGitBranch').mockRejectedValue(
            new TransportError('Save changes on a branch before switching', 409, undefined, {
                reason: 'dirty_detached_head',
            })
        );
        await open();
        await press(row('dev'));
        await settle();
        await settle();

        expect(alert()?.textContent).toBe('Save changes on a branch before switching');
        expect(radios()).toHaveLength(0);
    });

    it('says the chats working there as the daemon says them', async () => {
        await start({ branches: ['refused'] });
        await open();
        await press(row('dev'));
        await settle();
        await settle();

        expect(alert()?.textContent).toBe('2 chats are working hereStop them or wait until they finish');
    });

    it('spins on the target row and the button while a switch runs, keeps the check on the current branch, and no second press goes out', async () => {
        await start({ branches: ['slow'] });

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();
        // The switch the fixture takes 2.5 s over is waited for with a clock the test moves.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await press(row('dev'));
        await act(async () => {
            await vi.advanceTimersByTimeAsync(500);
        });

        expect(trigger()?.querySelector('[data-size]')).not.toBeNull();
        expect(trigger()?.disabled).toBe(false);
        expect(row('dev').querySelector('[aria-label="Switching to dev"]')).not.toBeNull();
        expect(row('main').querySelector('[aria-label="Current"]')).not.toBeNull();
        expect(row('main').querySelector('[aria-label^="Switching"]')).toBeNull();
        // No line under the list says it as well.
        expect(popover()?.textContent).not.toContain('Switching to');

        await press(row('dev'));
        expect(switchTo).toHaveBeenCalledTimes(1);

        await act(async () => {
            await vi.advanceTimersByTimeAsync(3000);
        });
        vi.useRealTimers();
        await settle();
        expect(popover()).toBeNull();
        expect(branchLabel()).toBe('dev');
    });

    it("keeps the popover open on a hook's complaint after a switch that was made, and says both", async () => {
        await start();

        const result: GitSwitchResult = {
            head: { kind: 'branch', name: 'dev', commit: 'a'.repeat(40) },
            warning: 'post-checkout: the install failed',
        };

        vi.spyOn(transport, 'switchGitBranch').mockResolvedValue(result);
        await open();
        await press(row('dev'));
        await settle();
        await settle();

        expect(popover()).not.toBeNull();
        expect(popover()?.querySelector('[role="status"]')?.textContent).toBe(
            'Switched to devpost-checkout: the install failed'
        );
    });

    it('says why the branches could not be read, and offers no list', async () => {
        await start();
        vi.spyOn(transport, 'getGitBranches').mockRejectedValue(new TransportError('git did not answer', 503));
        await open();

        expect(alert()?.textContent).toBe('git did not answer');
        expect(rows()).toHaveLength(0);
        expect(buttonOf('New branch…')?.disabled).toBe(true);
    });
});

describe('the form of a new branch in the popover', () => {
    async function openForm(branches?: FixtureBranchScript[]) {
        await start({ branches });
        await open();
        await press(buttonOf('New branch…')!);
        await settle();
    }

    it('asks only for a name when both branches start at the same commit', async () => {
        await openForm();

        expect(popover()?.textContent).toContain('Create a branch');
        expect(radios()).toHaveLength(0);
        expect(buttonOf('Create branch')?.disabled).toBe(true);
    });

    it('makes the branch from the default branch with the name typed, shuts, and names it in the button', async () => {
        await openForm(['slow']);

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await type(fieldNamed('Name'), 'feature/weekend');
        expect(buttonOf('Create branch')?.disabled).toBe(false);
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        await press(buttonOf('Create branch')!);
        expect(buttonOf('Create branch')?.hasAttribute('data-pending')).toBe(true);
        expect(buttonOf('Create branch')?.querySelector('[role="status"]')).not.toBeNull();
        expect(trigger()?.hasAttribute('data-pending')).toBe(false);
        expect(popover()?.querySelector('[role="status"]:not([aria-hidden="true"])')).toBeNull();
        await act(async () => {
            await vi.advanceTimersByTimeAsync(3000);
        });
        vi.useRealTimers();
        await settle();
        await settle();

        expect(switchTo).toHaveBeenCalledExactlyOnceWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            'feature/weekend',
            { start: 'default' },
            undefined
        );
        expect(popover()).toBeNull();
        expect(branchLabel()).toBe('feature/weekend');
    });

    it('makes it from the current branch when that is chosen, and Enter in the field creates it', async () => {
        await start();
        const listing = await transport.getGitBranches(FIXTURE_PROJECT_ID, { folderId: CHECKOUT.folderId });
        expect(listing.isRepository).toBe(true);
        if (!listing.isRepository) throw new Error('Expected a git repository');
        vi.spyOn(transport, 'getGitBranches').mockResolvedValue({
            ...listing,
            defaultStart: { name: 'origin/main', commit: '4'.repeat(40) },
        });
        await open();
        await press(buttonOf('New branch…')!);
        expect(popover()?.textContent).toContain('The default branch (origin/main)');
        expect(popover()?.textContent).toContain('The current branch (main)');
        expect(radios().map(radio => radio.checked)).toEqual([true, false]);
        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await press(radios()[1]!);
        await settle();
        expect(radios().map(radio => radio.checked)).toEqual([false, true]);
        await type(fieldNamed('Name'), 'wip');
        await act(async () => {
            fieldNamed('Name').form!.requestSubmit();
        });
        await settle();
        await settle();

        expect(switchTo).toHaveBeenCalledExactlyOnceWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            'wip',
            { start: 'current' },
            undefined
        );
        expect(branchLabel()).toBe('wip');
    });

    it('shows what the daemon refused under the choices, keeps what was typed and shuts nothing', async () => {
        await openForm();
        await type(fieldNamed('Name'), 'dev');
        await press(buttonOf('Create branch')!);
        await settle();
        await settle();

        expect(popover()).not.toBeNull();
        expect(alert()?.textContent).toBe('A branch called dev exists already');
        expect(fieldNamed('Name').value).toBe('dev');

        await type(fieldNamed('Name'), 'a b');
        await press(buttonOf('Create branch')!);
        await settle();
        await settle();
        expect(alert()?.textContent).toBe('a b is not a branch name');
    });

    it('goes back to the list with the arrow, and the reason of the form does not follow it there', async () => {
        await openForm(['refused']);
        await type(fieldNamed('Name'), 'x');
        await press(buttonOf('Create branch')!);
        await settle();
        await settle();
        expect(alert()?.textContent).toContain('2 chats are working here');

        await press(document.querySelector('button[aria-label="Back to the branches"]')!);
        await settle();
        expect(search()).not.toBeNull();
        expect(alert()).toBeNull();
    });

    it('asks about the changes of a dirty tree for a new branch too, keeps the name on the way back, and creates it with the choice', async () => {
        await openForm(['dirty']);

        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await type(fieldNamed('Name'), 'feature/x');
        await press(buttonOf('Create branch')!);
        await settle();
        await settle();

        expect(popover()?.textContent).toContain('Create feature/x');
        await press(document.querySelector('button[aria-label="Back without switching"]')!);
        await settle();
        expect(fieldNamed('Name').value).toBe('feature/x');

        await press(buttonOf('Create branch')!);
        await settle();
        await settle();
        await press(radios().find(radio => radio.value === 'carry')!);
        await press(
            [...document.querySelectorAll<HTMLButtonElement>('button[type="submit"]')].find(
                button => button.textContent === 'Create branch' && button.closest('form[aria-label="Your changes"]')
            )!
        );
        await settle();
        await settle();

        expect(switchTo).toHaveBeenLastCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            'feature/x',
            { start: 'default' },
            'carry'
        );
        expect(popover()).toBeNull();
        expect(branchLabel()).toBe('feature/x');
    });

    it('shuts on Escape from the form', async () => {
        await openForm();
        await keyOn(fieldNamed('Name'), 'Escape');
        await settle();

        expect(popover()).toBeNull();
    });
});

describe('the stash of the current branch in the Changes sidebar', () => {
    const CHECKOUT_PLACE = { folderId: 'fld_car_rental' };
    const dialog = () =>
        [...document.querySelectorAll<HTMLElement>('[data-modal-window]')].find(panel =>
            panel.textContent?.includes('Stash of main')
        );
    const confirmation = () =>
        [...document.querySelectorAll<HTMLElement>('[data-modal-window]')].find(panel =>
            panel.textContent?.includes('Delete the stash of main?')
        );
    const inDialog = (text: string) =>
        [...(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
            button => button.textContent?.trim() === text
        );
    // A confirmation opened from the dialog is anchored to it and shuts when its anchor has no box, which every element is under happy-dom: the dialog gets one here.
    beforeEach(() => {
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(
            () => [new DOMRect(0, 0, 100, 100)] as unknown as DOMRectList
        );
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 100, 100));
    });
    const openStash = async () => {
        await press(stashRow()!);
        await settle();
        await settle();
        await settle();
    };

    it('shows no stash row for a branch that has none', async () => {
        await start();

        expect(stashRow()).toBeUndefined();
    });

    it('opens the stash with its files and the diff of the one chosen', async () => {
        await start({ branches: ['stashed'] });

        expect(stashRow()?.textContent).toBe('Stashed changesSaved on main');
        await openStash();

        expect(dialog()?.textContent).toContain('3 files saved on main, not committed');
        const files = [...dialog()!.querySelectorAll<HTMLElement>('[aria-label="Stashed files"] [role="option"]')];
        expect(files.map(file => file.textContent)).toEqual(['notes.md', 'src/booking/price.ts', 'src/limits.ts']);
        expect(files[0]?.getAttribute('aria-selected')).toBe('true');
        // The highlighter is a lazy chunk: its first draw comes in a moment.
        await vi.waitFor(() => expect(dialog()?.textContent).toContain('Ask about weekend prices'));

        await press(files[2]!);
        await vi.waitFor(() => expect(dialog()?.textContent).toContain('export const MAX_DAYS = 45;'));
        expect(dialog()?.textContent).not.toContain('Ask about weekend prices');
    });

    it('restores the changes into a clean checkout: the stash goes and the files are back', async () => {
        await start({ branches: ['stashed'] });

        const restore = vi.spyOn(transport, 'restoreGitStash');

        await openStash();
        await press(inDialog('Restore')!);
        await settle();
        await settle();
        await settle();

        expect(restore).toHaveBeenCalledOnce();
        expect(dialog()).toBeUndefined();
        expect(stashRow()).toBeUndefined();
        const status = await transport.getGitStatus(FIXTURE_PROJECT_ID, CHECKOUT_PLACE);
        expect(status.isRepository && status.entries).toHaveLength(3);
    });

    it('keeps Restore off while the checkout has changes, and says why', async () => {
        await start({ branches: ['stashed', 'dirty'] });
        await openStash();

        expect(inDialog('Restore')?.disabled).toBe(true);
        expect(dialog()?.textContent).not.toContain('Restored');
    });

    it('keeps the stash and says so when a restore fails, and reads the checkout again', async () => {
        await start({ branches: ['stashed', 'restore-fails'] });

        const status = vi.spyOn(transport, 'getGitStatus');

        await openStash();
        status.mockClear();
        await press(inDialog('Restore')!);
        await settle();
        await settle();
        await settle();

        expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
            'Saved changes could not be fully restoredThe stash of main is kept until you delete it'
        );
        expect(status).toHaveBeenCalled();
        expect(stashRow()).not.toBeUndefined();
        expect(await transport.listGitStashes(FIXTURE_PROJECT_ID, CHECKOUT_PLACE)).toHaveLength(1);
        // The conflicted files are in the checkout now, so another restore is off.
        expect(inDialog('Restore')?.disabled).toBe(true);
    });

    it('deletes the stash only after a confirmation, and leaves the files of the checkout alone', async () => {
        await start({ branches: ['stashed'] });

        const remove = vi.spyOn(transport, 'deleteGitStash');

        await openStash();
        await press(inDialog('Delete stash…')!);
        await settle();
        expect(confirmation()?.textContent).toContain('The saved changes are deleted for good');

        const cancel = [...confirmation()!.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent?.trim() === 'Cancel'
        )!;
        await press(cancel);
        await settle();
        expect(remove).not.toHaveBeenCalled();
        expect(dialog()).not.toBeUndefined();

        await press(inDialog('Delete stash…')!);
        await settle();
        const confirm = [...confirmation()!.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent?.trim() === 'Delete stash'
        )!;
        await press(confirm);
        await settle();
        await settle();
        await settle();

        expect(remove).toHaveBeenCalledOnce();
        expect(dialog()).toBeUndefined();
        expect(stashRow()).toBeUndefined();
        const status = await transport.getGitStatus(FIXTURE_PROJECT_ID, CHECKOUT_PLACE);
        expect(status.isRepository && status.entries).toHaveLength(0);
    });

    it('says in the confirmation why a delete failed and keeps the stash in view', async () => {
        await start({ branches: ['stashed'] });
        vi.spyOn(transport, 'deleteGitStash').mockRejectedValue(
            new TransportError('The saved changes changed, refresh and try again', 409, undefined, {
                reason: 'stash_changed',
                branch: 'main',
            })
        );

        await openStash();
        await press(inDialog('Delete stash…')!);
        await settle();
        const confirm = [...confirmation()!.querySelectorAll<HTMLButtonElement>('button')].find(
            button => button.textContent?.trim() === 'Delete stash'
        )!;
        await press(confirm);
        await settle();
        await settle();

        expect(confirmation()?.textContent).toContain('The saved changes changed, refresh and try again');
        expect(stashRow()).not.toBeUndefined();
    });
});

describe("the branch of the Changes sidebar, for a chat's worktree", () => {
    it('switches an available branch in a clean merged worktree and keeps the main checkout on its branch', async () => {
        await start({ key: WORKTREE, branches: ['merged'], clean: true });
        const switchTo = vi.spyOn(transport, 'switchGitBranch');

        await open();
        await press(buttonOf('Show unavailable branches')!);
        expect(row('main').getAttribute('aria-disabled')).toBe('true');
        expect(row('main').textContent).toContain('Checked out in the main worktree');
        await press(row('dev'));
        await settle();
        await settle();

        expect(switchTo).toHaveBeenCalledExactlyOnceWith(
            FIXTURE_PROJECT_ID,
            { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId },
            'dev',
            undefined,
            undefined
        );
        expect(branchLabel()).toBe('dev');
        expect(popover()).toBeNull();
        expect(await transport.getGitStatus(FIXTURE_PROJECT_ID, { folderId: WORKTREE.folderId })).toMatchObject({
            head: { name: 'main' },
        });
    });

    it('keeps the picker open with the reason a clean worktree cannot switch', async () => {
        await start({ key: WORKTREE, clean: true });
        await open();
        await press(row('dev'));
        await settle();
        await settle();

        expect(alert()?.textContent).toContain('Merge this branch into origin/main before switching');
        expect(branchLabel()).toBe('clowdy/ab12cd34');
        expect(popover()).not.toBeNull();
    });

    it('asks what happens to the changes of a dirty worktree, and switches nothing yet', async () => {
        await start({ key: WORKTREE, clean: false });
        await open();
        await press(row('dev'));
        await settle();
        await settle();

        expect(popover()?.textContent).toContain('Leave my changes on clowdy/ab12cd34');
        expect(branchLabel()).toBe('clowdy/ab12cd34');
    });
});

describe('the title of the Changes sidebar where there is no branch to change', () => {
    it('is the name alone for a branch that has no commit, and nothing to press', async () => {
        await start();
        vi.spyOn(transport, 'getGitStatus').mockResolvedValue({
            isRepository: true,
            head: { kind: 'unborn', name: 'main' },
            origin: false,
            entries: [],
            base: { state: 'unborn' },
        });
        await act(async () => gitFactsOf(transport).refresh(CHECKOUT));
        await settle();
        await settle();

        expect(trigger()).toBeNull();
        expect(container.textContent).toContain('main');
    });
});
