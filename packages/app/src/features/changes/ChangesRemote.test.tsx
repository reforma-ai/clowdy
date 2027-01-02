// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { plainTextToDoc } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import { getLocale, setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { MergeInto } from '@clowdy/icons/14';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { setInteractionModality } from 'react-aria';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    type FixtureData,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport, type FixtureTransportOptions } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { RootStore, RootStoreProvider } from '../../stores';
import { registerComposer } from '../chats/composerBridge';
import { openEffects, refreshFolderGit } from '../openWith';
import { openBranchMergeDialog } from './BranchMergeDialog';
import { branchSwitchOf } from './BranchSwitch';
import { branchPullRequestsOf } from './branchPullRequests';
import { ChangesSidebar } from './ChangesSidebar';
import { gitAutoSyncOf } from './gitAutoSync';
import { type GitPlaceKey, gitFactsOf } from './gitFacts';
import { gitSmartModeOf } from './gitSmartMode';
import { placeChangesOf } from './PlaceChanges';
import { remoteActionsOf } from './RemoteActions';

import type {
    ChatCiRun,
    GitBranchMergeResult,
    GitPullRequestInfo,
    GitPullRequestSummary,
    GitRemoteResult,
    GitSyncProgress,
    GitSyncResult,
} from '@clowdy/protocol';
import type { FixtureGitWritesOptions } from '../../daemon/fixtureGitWrites';
import type { Place } from '../sidePanel/currentPlace';
import type { PlaceChanges } from './PlaceChanges';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest: the parts of the sidebar are, to follow the models they read.
vi.mock('./RemoteMenu', async importOriginal => ({
    RemoteMenu: observer((await importOriginal<typeof import('./RemoteMenu')>()).RemoteMenu),
}));
vi.mock('./CommitBox', async importOriginal => ({
    CommitBox: observer((await importOriginal<typeof import('./CommitBox')>()).CommitBox),
}));
vi.mock('./PullRequestChip', async importOriginal => ({
    PullRequestChip: observer((await importOriginal<typeof import('./PullRequestChip')>()).PullRequestChip),
}));
vi.mock('./BranchPicker', async importOriginal => ({
    BranchPicker: observer((await importOriginal<typeof import('./BranchPicker')>()).BranchPicker),
}));
vi.mock('./BranchList', async importOriginal => ({
    BranchList: observer((await importOriginal<typeof import('./BranchList')>()).BranchList),
}));

const CAR_RENTAL = '/Users/dev/car-rental';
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
let opened: string[];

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

const sidebar = () => container.querySelector('[aria-label="Changes sidebar"]')!;
const buttonOf = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(
        candidate => candidate.getAttribute('aria-label') === label || candidate.textContent?.trim() === label
    );
const isDisabled = (row: HTMLElement | undefined) => row && row.getAttribute('aria-disabled') === 'true';
const syncButton = () => container.querySelector<HTMLButtonElement>('[data-sync] button')!;
/** What the sync button offers (`push`, `blocked`, …), which its group carries. */
const syncKind = () => syncButton().closest('[data-sync]')?.getAttribute('data-sync');
const syncCopy = () => syncButton().querySelector('[data-sync-copy]')?.textContent;
const syncDetail = () => document.getElementById(syncButton().getAttribute('aria-describedby') ?? '')?.textContent;
/** The dropdown beside it, which keeps every action. */
const dropdown = () => container.querySelector<HTMLButtonElement>('button[aria-label="More source control actions"]')!;
const items = () => [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
const item = (label: string) => items().find(candidate => candidate.textContent?.startsWith(label))!;
const isOff = (label: string) => item(label).getAttribute('aria-disabled') === 'true';
const alert = () => container.querySelector('[role="alert"]') ?? document.querySelector('[role="alertdialog"]');
const status = () => container.querySelector('[role="status"]:not([aria-label])');
const updateLabel = 'Update from main';
const mergeLabels = ['Merge from branch…', 'Merge into branch…'];

async function openMenu() {
    await press(dropdown());
    await settle();
}

async function openRequestMenu() {
    const trigger = dropdown();
    if (!trigger || trigger.disabled) return;
    if (trigger.getAttribute('aria-expanded') !== 'true') await openMenu();
    const create = items().find(candidate => ['github', 'create-pull-request'].includes(candidate.dataset.key ?? ''));
    if (create && create.getAttribute('aria-expanded') !== 'true') {
        await act(async () => {
            create.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        });
        await settle();
    }
}

async function requestAction(label: string) {
    await openRequestMenu();
    return items().find(candidate => {
        const name = candidate.getAttribute('aria-label') ?? candidate.textContent;
        return name === label || name?.startsWith(`${label},`);
    });
}

const generatePR = () => requestAction('Generate PR');

async function pressRequest(label: string) {
    await press((await requestAction(label))!);
}

/** The sidebar of the chat in a worktree (or of the checkout, with `key`) on the fixtures, `tweak` having its say about them first. */
/** The choice of the device whose folder is shown. */
const setAutoSync = (enabled: boolean) => act(() => gitAutoSyncOf(transport).save(enabled));
const setSmartMode = (enabled: boolean) => act(() => gitSmartModeOf(transport).saveEnabled(enabled));

async function start({
    tweak,
    gitWrites,
    branches,
    key = WORKTREE,
    chatId,
}: {
    tweak?: (data: FixtureData) => void;
    gitWrites?: FixtureGitWritesOptions;
    branches?: FixtureTransportOptions['branches'];
    key?: GitPlaceKey;
    chatId?: string;
} = {}) {
    const data = withFixtureWorkspace(createFixtureData());

    tweak?.(data);
    transport = new FixtureTransport({ data, gitWrites, branches });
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
    await draw(place, chatId);
}

let currentPlace: Place;
let currentChatId: string | undefined;

async function draw(place = currentPlace, chatId = currentChatId) {
    currentPlace = place;
    currentChatId = chatId;
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <Sidebar model={model} place={place} projectId={FIXTURE_PROJECT_ID} chatId={chatId} toggle={null} />
            </RootStoreProvider>
        )
    );
    await settle();
    await settle();
}

/** The worktree's branch has no pull request. */
const noPullRequest = (data: FixtureData) => {
    data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'none' };
};

/** The daemon verified that every origin push URL is this GitHub.com repository. */
function markPushVerified() {
    act(() =>
        runInAction(() => {
            const current = model.facts.pullRequest.value;
            if (!current?.isRepository) throw new Error('Expected a repository');
            model.facts.pullRequest.value = { ...current, gitHubCreate: true };
        })
    );
}

type ComparisonBranch = NonNullable<Extract<GitPullRequestInfo, { isRepository: true }>['comparisonBranch']>;

function setComparisonBranch(target: ComparisonBranch, ahead = 1) {
    act(() =>
        runInAction(() => {
            const status = model.facts.status.value;
            const info = model.facts.pullRequest.value;
            if (!status?.isRepository || status.base.state !== 'ready' || !info?.isRepository)
                throw new Error('Expected a repository with a comparison base');

            model.facts.status.value = {
                ...status,
                base: { ...status.base, name: `origin/${target.name}`, ahead, behind: 0 },
            };
            model.facts.pullRequest.value = { ...info, comparisonBranch: target };
        })
    );
}

/** The states of the checks that a pull request's card draws. */
const barsOf = (row: Element | null | undefined) => {
    const scope = row?.closest('[data-pull-request-card]') ?? row;
    return [...(scope?.querySelectorAll<HTMLElement>('button[aria-expanded] [data-state]') ?? [])].map(
        bar => bar.dataset.state
    );
};

const historyBranch = 'clowdy/ab12cd34';
const historyPr = (number: number, state: GitPullRequestSummary['state'], title: string): GitPullRequestSummary => ({
    number,
    state,
    title,
    url: `https://github.com/acme/car-rental/pull/${number}`,
    head: historyBranch,
    base: 'main',
    updatedAt: Date.UTC(2026, 10, 22, 9, 30),
});

beforeEach(() => {
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    opened = [];
    vi.spyOn(openEffects, 'openUrl').mockImplementation(url => {
        opened.push(url);
    });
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
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

describe('the sync button in the sidebar', () => {
    const place = { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId };
    const branch = 'clowdy/ab12cd34';
    const read = () => transport.getGitStatus(FIXTURE_PROJECT_ID, place);
    const openBaseTab = async () => {
        await press(container.querySelector<HTMLButtonElement>('button[aria-label^="Comparison base:"]')!);
        await settle();
    };

    it('keeps the default branch and excludes the current feature branch from comparison choices', async () => {
        await start();
        await openBaseTab();
        const option = (name: string) => document.querySelector(`[role="option"][data-key="${name}"]`);
        expect(option('main')).not.toBeNull();
        expect(option(branch)).toBeNull();
    });

    it('changes the comparison to a branch held elsewhere without switching the worktree', async () => {
        await start({ branches: ['held', 'remote'] });
        const switchBranch = vi.spyOn(transport, 'switchGitBranch');
        await openBaseTab();
        const held = document.querySelector<HTMLElement>('[role="option"][data-key="feature/payments"]')!;
        expect(held.getAttribute('aria-disabled')).not.toBe('true');
        await press(held);
        await settle();
        await settle();
        expect(await read()).toMatchObject({
            head: { kind: 'branch', name: branch },
            base: { name: 'feature/payments' },
        });
        expect(switchBranch).not.toHaveBeenCalled();
    });

    it('offers one local choice for a branch also on origin', async () => {
        await start({ branches: ['remote'] });
        const command = vi.spyOn(store.transport, 'command');
        await openBaseTab();
        expect(document.querySelector('[role="option"][data-key="origin/dev"]')).toBeNull();
        await press(document.querySelector('[role="option"][data-key="dev"]')!);
        await settle();
        expect(command).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'workspace.setComparisonBase', baseBranch: 'dev' })
        );
    });

    it('offers remote-only branches as comparison bases', async () => {
        await start({ branches: ['remote'] });
        await openBaseTab();
        await press(document.querySelector('[role="option"][data-key="origin/feature/search"]')!);
        await settle();
        expect(await read()).toMatchObject({
            head: { kind: 'branch', name: branch },
            base: { name: 'origin/feature/search' },
        });
    });

    it('shows base change progress on the main button while the picker is closed', async () => {
        await start({ branches: ['held'] });
        const original = store.command.bind(store);
        const gate = Promise.withResolvers<void>();
        vi.spyOn(store.transport, 'command').mockImplementationOnce(async input => {
            await gate.promise;
            return original(input);
        });
        await openBaseTab();
        await press(document.querySelector('[role="option"][data-key="feature/payments"]')!);
        expect(document.querySelector('input[placeholder="Filter branches"]')).toBeNull();
        expect(buttonOf('Changing base')).toBeDefined();
        expect(container.querySelector<HTMLButtonElement>('button[aria-label^="Comparison base:"]')?.disabled).toBe(
            false
        );
        expect(container.querySelector<HTMLButtonElement>('button[aria-label^="Current branch:"]')?.disabled).toBe(
            true
        );
        expect(dropdown().disabled).toBe(true);
        await act(async () => gate.resolve());
        await settle();
        expect(await read()).toMatchObject({ base: { name: 'feature/payments' } });
        expect(buttonOf('Changing base')).toBeUndefined();
    });

    it('reports a failed base update and allows retrying', async () => {
        await start({ branches: ['held'] });
        const command = vi.spyOn(store.transport, 'command');
        command.mockResolvedValueOnce({
            ok: false,
            requestId: 'failure',
            error: { code: 'unavailable', message: 'Could not save' },
        });
        await openBaseTab();
        await press(document.querySelector('[role="option"][data-key="feature/payments"]')!);
        await settle();
        expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Could not save');
        expect(await read()).toMatchObject({ base: { name: 'origin/main' } });
        await press([...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Close')!);
        await openBaseTab();
        await press(document.querySelector('[role="option"][data-key="feature/payments"]')!);
        await settle();
        expect(await read()).toMatchObject({ base: { name: 'feature/payments' } });
    });

    it('changes the folder base from the main checkout without switching branches', async () => {
        await start({ key: CHECKOUT, branches: ['held'] });
        await transport.switchGitBranch(FIXTURE_PROJECT_ID, CHECKOUT, 'dev');
        await act(() => gitFactsOf(transport).refresh(CHECKOUT));
        await settle();
        const before = await transport.getGitStatus(FIXTURE_PROJECT_ID, CHECKOUT);
        await openBaseTab();
        await press(document.querySelector('[role="option"][data-key="feature/payments"]')!);
        await settle();
        const after = await transport.getGitStatus(FIXTURE_PROJECT_ID, CHECKOUT);
        expect(after).toMatchObject({
            head: before.isRepository ? before.head : {},
            base: { name: 'feature/payments' },
        });
        expect(
            store.selectedProject!.project.folders.find(folder => folder.id === CHECKOUT.folderId)?.settings?.baseBranch
        ).toBe('feature/payments');
    });

    it('chooses GitHub access in the source control menu and refreshes the grant card', async () => {
        await start({ gitWrites: { github: 'not_signed_in' } });
        const change = vi.spyOn(transport, 'setGitHubRepositoryAccessMode');
        await openRequestMenu();
        const github = item('GitHub');
        const popup = document.getElementById(github.getAttribute('aria-controls')!)!;
        expect(github.getAttribute('aria-haspopup')).toBe('dialog');
        expect(popup.getAttribute('role')).toBe('dialog');
        expect([...popup.querySelectorAll('[role="menuitem"]')].map(row => row.textContent)).toEqual([
            m.desktop_connections_open_in_github(),
            'Open PR #128',
        ]);
        expect(document.activeElement).toBe(popup);
        const choice = (label: string) =>
            popup.querySelector<HTMLElement>(`[role="radiogroup"] [role="radio"][aria-label="${label}"]`)!;
        expect(choice('GitHub CLI').getAttribute('aria-checked')).toBe('true');
        expect(choice('GitHub CLI').textContent).toBe('CLI');
        expect(choice('GitHub App').textContent).toBe('App');
        await act(async () => {
            const cli = choice('GitHub CLI');
            cli.focus();
            cli.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        });
        expect(document.activeElement).toBe(choice('GitHub App'));
        await act(async () => {
            const app = choice('GitHub App');
            app.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
            app.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await settle();
        expect(change).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId },
            'app',
            expect.objectContaining({ owner: 'acme', name: 'car-rental' })
        );
        expect(dropdown().getAttribute('aria-expanded')).toBe('true');
        expect(item('GitHub').getAttribute('aria-expanded')).toBe('true');
        expect(choice('GitHub App').getAttribute('aria-checked')).toBe('true');
        expect(container.textContent).toContain('Connect GitHub App');
        await press(item(m.desktop_connections_open_in_github()));
        expect(opened).toEqual(['https://github.com/acme/car-rental']);
    });

    it('opens the existing PR from the GitHub submenu of Sync', async () => {
        await start({ gitWrites: { remote: 'ahead' } });
        await openRequestMenu();
        const github = item('GitHub');
        const popup = document.getElementById(github.getAttribute('aria-controls')!)!;
        const rows = [...popup.querySelectorAll('[role="menuitem"]')];
        expect(rows.map(row => row.textContent)).toEqual([m.desktop_connections_open_in_github(), 'Open PR #128']);
        await press(item('Open PR #128'));
        expect(opened).toEqual(['https://github.com/acme/car-rental/pull/128']);
    });

    it('holds PR actions during a GitHub access change and shows a failure in the menu', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        markPushVerified();
        const pending = Promise.withResolvers<Awaited<ReturnType<FixtureTransport['setGitHubRepositoryAccessMode']>>>();
        vi.spyOn(transport, 'setGitHubRepositoryAccessMode').mockReturnValueOnce(pending.promise);

        await openRequestMenu();
        // The access card in the sidebar has the same choice once a switch was refused.
        const submenu = document.querySelector('[role="radiogroup"]')!.closest('[data-trigger="SubmenuTrigger"]')!;
        const choice = (label: string) => submenu.querySelector<HTMLElement>(`[role="radio"][aria-label="${label}"]`)!;
        expect(isOff('Generate PR')).toBe(false);
        expect(isOff('Create PR on GitHub')).toBe(false);
        await act(async () => choice('GitHub App').focus());
        await press(choice('GitHub App'));

        expect(document.activeElement).toBe(choice('GitHub App'));
        expect(choice('GitHub App').closest('[aria-busy]')?.getAttribute('aria-busy')).toBe('true');
        expect(isOff('Generate PR')).toBe(true);
        expect(isOff('Create PR on GitHub')).toBe(true);
        expect(submenu.querySelector('[role="status"]')).toBeNull();

        await act(async () => pending.reject(new Error('Could not change GitHub access')));
        expect(submenu.querySelector('[role="alert"]')?.textContent).toBe('Could not change GitHub access');
        expect(choice('GitHub CLI').getAttribute('aria-checked')).toBe('true');
        expect(document.activeElement).toBe(choice('GitHub App'));
        expect(isOff('Generate PR')).toBe(false);
        expect(isOff('Create PR on GitHub')).toBe(false);
    });

    it('uses Sync to publish an unpublished branch and keeps Update from the base available', async () => {
        await start();
        const sync = vi.spyOn(transport, 'syncGit');

        expect(syncCopy()).toBe('Publish branchPublish this branch to origin');
        expect(syncButton().disabled).toBe(false);
        expect(buttonOf(updateLabel)).toBeUndefined();
        await openMenu();
        expect(items().map(candidate => candidate.textContent)).toEqual([
            'Fetch origin',
            'Pull origin',
            'Push origin',
            'GitHub',
            ...mergeLabels,
        ]);
        expect(item('GitHub').nextElementSibling?.getAttribute('role')).toBe('separator');
        expect(isOff('Fetch origin')).toBe(false);
        expect(isOff('Pull origin')).toBe(true);
        await press(dropdown());
        await settle();

        await press(syncButton());
        await settle();
        expect(sync).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, place, { branch }, expect.any(Function));
        expect(await read()).toMatchObject({ upstream: { name: `origin/${branch}`, ahead: 0, behind: 0 } });
        expect(status()).toBeNull();
        expect(syncButton()).toBe(buttonOf(updateLabel));
    });

    it('fetches when the branch is even and refreshes the clock without a separate success notice', async () => {
        await start({ key: CHECKOUT });

        expect(syncCopy()).toBe('Fetch originLast fetched 3 minutes ago');
        expect(syncDetail()).toBe('Last fetched 3 minutes ago');
        await press(syncButton());
        await settle();

        expect(status()).toBeNull();
        expect(syncCopy()).toBe('Fetch originLast fetched just now');
        expect(syncDetail()).toBe('Last fetched just now');

        act(() => root.unmount());
        stop();
        store.dispose();
        root = createRoot(container);
        await start({ key: CHECKOUT, gitWrites: { remote: 'never' } });
        expect(syncCopy()).toBe('Fetch originNever fetched');
    });

    it('moves its line while the window stays open without a new read', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });

        try {
            await start({ key: CHECKOUT });
            const reads = vi.spyOn(transport, 'getGitStatus');

            expect(syncCopy()).toBe('Fetch originLast fetched 3 minutes ago');
            act(() => {
                vi.advanceTimersByTime(29_000);
            });
            expect(syncCopy()).toBe('Fetch originLast fetched 3 minutes ago');
            act(() => {
                vi.advanceTimersByTime(2 * 60_000);
            });
            expect(syncCopy()).toBe('Fetch originLast fetched 5 minutes ago');
            expect(reads).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });

    it('syncs a branch that tracks another name with its own name on origin', async () => {
        await start({ gitWrites: { remote: 'renamed' } });

        expect(syncCopy()).toBe('Publish branchTracks origin/main');
        expect(syncDetail()).toBe(`Publish as origin/${branch}`);
        await openMenu();
        expect(isOff('Pull origin')).toBe(true);
        await press(dropdown());
        await settle();

        await press(syncButton());
        await settle();
        expect(await read()).toMatchObject({ upstream: { name: `origin/${branch}`, ahead: 0, behind: 0 } });
    });

    it.each([
        ['behind', 'Pull 2 commits', 0, 2, 'Last fetched 3 minutes ago'],
        ['diverged', 'Pull 2 & Push 1 commit', 1, 2, '2 commits to pull and 1 commit to push'],
    ] as const)(
        'recommends the upstream action before updating the base for a branch that is %s',
        async (remote, label, ahead, behind, detail) => {
            await start({ gitWrites: { clean: true, remote } });
            const sync = vi.spyOn(transport, 'syncGit');
            const pull = vi.spyOn(transport, 'pullGit');
            const pr = vi.spyOn(transport, 'getGitPullRequest');

            const subtitle = remote === 'diverged' ? '' : 'Last fetched 3 minutes ago';
            expect(syncCopy()).toBe(`${label}${subtitle}`);
            expect(syncButton().getAttribute('aria-label')).toBe(label);
            expect(syncButton().querySelector('svg')).toBeNull();
            expect(syncDetail()).toBe(detail);
            expect(buttonOf(updateLabel)).toBeUndefined();

            await press(syncButton());
            await settle();

            expect(sync).toHaveBeenCalledTimes(1);
            expect(await sync.mock.results[0]?.value).toMatchObject({
                state: 'done',
                pulled: behind,
                pushed: ahead > 0,
            });
            expect(pull).not.toHaveBeenCalled();
            expect(await read()).toMatchObject({ upstream: { ahead: 0, behind: 0 } });
            expect(syncButton()).toBe(buttonOf(updateLabel));
            expect(pr).toHaveBeenCalled();
            expect(status()).toBeNull();
        }
    );

    it('recommends Update from the base before pushing unpushed commits and syncs once after merging', async () => {
        await start({ gitWrites: { clean: true, remote: 'ahead' } });
        const update = vi.spyOn(transport, 'updateGit');
        const sync = vi.spyOn(transport, 'syncGit');
        const pr = vi.spyOn(transport, 'getGitPullRequest');

        expect(syncButton()).toBe(buttonOf(updateLabel));
        expect(syncCopy()).toBe(`${updateLabel}Last fetched 3 minutes ago`);
        expect(buttonOf('Push 2 commits')).toBeUndefined();

        await press(syncButton());
        await settle();

        expect(update).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, place, true);
        expect(sync).toHaveBeenCalledTimes(1);
        expect(await read()).toMatchObject({ upstream: { ahead: 0, behind: 0 }, base: { behind: 0 } });
        expect(pr).toHaveBeenCalled();
        expect(status()).toBeNull();
    });

    it('keeps the explicit Pull and its incoming count in the menu', async () => {
        await start({ gitWrites: { clean: true, remote: 'behind' } });
        const pull = vi.spyOn(transport, 'pullGit');
        const sync = vi.spyOn(transport, 'syncGit');

        await openMenu();
        expect(item('Pull origin').textContent).toBe('Pull origin2 commits');
        await press(item('Pull origin'));
        await settle();

        expect(pull).toHaveBeenCalledTimes(1);
        expect(sync).not.toHaveBeenCalled();
        expect(await read()).toMatchObject({ upstream: { behind: 0 } });
    });

    it.each(['ahead', undefined] as const)('pushes directly for %s', async remote => {
        await start({ gitWrites: { clean: true, remote } });
        const push = vi.spyOn(transport, 'pushGit');
        const sync = vi.spyOn(transport, 'syncGit');
        const before = await read();
        expect(before.isRepository && before.head.kind === 'branch').toBe(true);
        if (!before.isRepository || before.head.kind !== 'branch') throw new Error('Expected a branch');

        await openMenu();
        expect(isOff('Push origin')).toBe(false);
        await press(item('Push origin'));
        await settle();

        expect(push).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, place, {
            branch: before.head.name,
            commit: before.head.commit,
        });
        expect(sync).not.toHaveBeenCalled();
        expect(await read()).toMatchObject({ upstream: { name: `origin/${branch}`, ahead: 0, behind: 0 } });
    });

    it('shows a direct push failure and keeps the primary action unchanged', async () => {
        await start({ gitWrites: { clean: true, remote: 'ahead' } });
        vi.spyOn(transport, 'pushGit').mockRejectedValueOnce(new TransportError('Push rejected', 409, 'Fetch first'));
        const sync = vi.spyOn(transport, 'syncGit');

        await openMenu();
        await press(item('Push origin'));
        await settle();
        expect(alert()?.textContent).toContain('Push rejected');
        expect(alert()?.textContent).toContain('Fetch first');
        expect(syncButton().getAttribute('aria-label')).toBe(updateLabel);
        expect(sync).not.toHaveBeenCalled();
    });

    it('disables direct push while another remote operation is pending', async () => {
        await start({ gitWrites: { clean: true, remote: 'ahead' } });
        const pending = Promise.withResolvers<GitRemoteResult>();
        vi.spyOn(transport, 'fetchGit').mockReturnValueOnce(pending.promise);
        const push = vi.spyOn(transport, 'pushGit');

        await openMenu();
        await press(item('Fetch origin'));
        await openMenu();
        expect(isOff('Push origin')).toBe(true);
        expect(push).not.toHaveBeenCalled();
        pending.resolve({ state: 'done', action: 'fetch' });
        await settle();
    });

    it('holds direct push until the status refresh succeeds', async () => {
        await start({ gitWrites: { clean: true, remote: 'ahead' } });
        const pending = Promise.withResolvers<Awaited<ReturnType<typeof transport.getGitStatus>>>();
        vi.spyOn(transport, 'getGitStatus').mockReturnValueOnce(pending.promise);

        await openMenu();
        await press(item('Push origin'));
        await settle();
        await openMenu();
        expect(isOff('Push origin')).toBe(true);
        pending.reject(new Error('Status unavailable'));
        await settle();
        expect(isOff('Push origin')).toBe(true);
    });

    it('shows conflicts as a warning while the status refresh catches up', async () => {
        await start({ gitWrites: { clean: true, remote: 'diverged' } });
        vi.spyOn(transport, 'syncGit').mockResolvedValue({
            state: 'conflicts',
            branch,
            path: currentPlace.workspace!.path,
            conflicts: 2,
        });

        await press(syncButton());
        await settle();

        expect(status()?.textContent).toBe('2 conflicts');
        expect(alert()).toBeNull();
    });

    it.each([
        ['detached', 'blocked', 'HEAD is detached', 'Check out a branch before syncing'],
        ['unborn', 'blocked', 'No commits yet', 'Make your first commit before syncing'],
    ] as const)(
        'holds Sync where it cannot run (%s) with an accessible reason and no tooltip',
        async (script, kind, line, reason) => {
            await start({ gitWrites: { remote: script } });

            expect(syncKind()).toBe(kind);
            expect(syncButton().disabled).toBe(true);
            expect(syncCopy()).toContain(line);
            expect(syncButton().getAttribute('aria-label')).toBe('Sync');
            expect(syncDetail()).toBe(reason);
            expect(syncButton().closest('[role="button"][aria-disabled="true"]')).toBeNull();
            await act(async () => {
                syncButton().dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
                setInteractionModality('keyboard');
                syncButton().focus();
            });
            await settle();
            expect(document.querySelector('[role="tooltip"]')).toBeNull();
            await openMenu();
            expect(isOff('Fetch origin')).toBe(false);
        }
    );

    it('shows Resolve N conflicts with danger tone, attention icon, and no second line when merging has conflicts', async () => {
        await start({ gitWrites: { remote: 'level' } });
        act(() =>
            runInAction(() => {
                const current = model.facts.status.value;
                if (current?.isRepository) model.facts.status.value = { ...current, merging: { conflicts: 2 } };
            })
        );

        expect(syncKind()).toBe('blocked');
        expect(syncButton().closest('[data-sync]')?.getAttribute('data-sync-tone')).toBe('danger');
        expect(syncButton().disabled).toBe(false);
        expect(syncCopy()).toBe('Resolve 2 conflicts');
        expect(syncButton().getAttribute('aria-label')).toBe('Resolve 2 conflicts');
        expect(syncButton().querySelector('svg')).not.toBeNull();
        expect(syncDetail()).toBeUndefined();
        expect(sidebar().textContent).not.toContain('Merge has conflicts');
        await act(async () => {
            syncButton().dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        });
        await settle();
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
    });

    it('asks the agent to resolve conflicts on press, and aborts the merge from its menu', async () => {
        await start({ gitWrites: { remote: 'level' } });
        const abort = vi.spyOn(transport, 'abortGit').mockResolvedValue({ state: 'done', action: 'abort' });
        await openMenu();
        expect(item('Abort merge')).toBeUndefined();
        await press(dropdown());
        act(() =>
            runInAction(() => {
                const current = model.facts.status.value;
                if (current?.isRepository)
                    model.facts.status.value = {
                        ...current,
                        merging: { conflicts: 2, subject: "Merge branch 'next' into feat" },
                        entries: [
                            { path: 'src/a.ts', unstaged: 'conflicted' },
                            { path: 'src/clean.ts', unstaged: 'modified' },
                            { path: 'src/b.ts', unstaged: 'conflicted' },
                        ],
                    };
            })
        );

        const appendText = vi.fn(() => true);
        const unregister = registerComposer(vi.fn(), undefined, appendText);
        try {
            await press(syncButton());
            expect(appendText).toHaveBeenCalledExactlyOnceWith(
                "Resolve the merge conflicts (Merge branch 'next' into feat):\n- src/a.ts\n- src/b.ts"
            );
        } finally {
            unregister();
        }

        await openMenu();
        await press(item('Abort merge'));
        await settle();
        expect(abort).not.toHaveBeenCalled();
        const confirm = [...document.querySelectorAll<HTMLButtonElement>('[data-modal-window] button')].find(
            candidate => candidate.textContent === 'Abort merge'
        )!;
        await press(confirm);
        await settle();
        expect(abort).toHaveBeenCalledOnce();
    });

    it('does not show a tooltip when hovering or focusing an enabled Sync button with counts or recommendation', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'diverged' } });

        expect(syncKind()).toBe('sync');
        expect(syncDetail()).toBe('2 commits to pull and 1 commit to push');
        await act(async () => {
            syncButton().dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
            setInteractionModality('keyboard');
            syncButton().focus();
        });
        await settle();
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
    });

    it('offers Publish repository where there is no origin, with the menu actions that need one held', async () => {
        await start({ gitWrites: { remote: 'no_origin' } });

        expect(syncKind()).toBe('publish_repository');
        expect(syncButton().disabled).toBe(false);
        expect(syncCopy()).toBe('Publish repositoryPublish this repository to GitHub');
        expect(syncButton().getAttribute('aria-label')).toBe('Publish repository');
        expect(syncDetail()).toBe('Create a repository on GitHub and publish this branch');
        await openMenu();
        expect(isOff('Fetch origin')).toBe(true);
        expect(isOff('Pull origin')).toBe(true);
        expect(isOff('Push origin')).toBe(true);
    });

    it("shows git's own line and hint when Sync fails", async () => {
        await start({ gitWrites: { remote: 'signing' } });

        await press(syncButton());
        await settle();
        expect(alert()?.textContent).toContain('error: No private key found for public key');
        expect(alert()?.textContent).toContain("The signing agent couldn't be reached");

        await press([...alert()!.querySelectorAll('button')].find(button => button.textContent === 'Close')!);
        await openMenu();
        await press(item('Fetch origin'));
        await settle();
        expect(alert()).toBeNull();
        expect(status()).toBeNull();
    });

    it('offers to retry the whole Sync when a push is rejected because origin moved', async () => {
        await start({ gitWrites: { remote: 'ahead' } });
        const sync = vi
            .spyOn(transport, 'syncGit')
            .mockRejectedValueOnce(new TransportError(`! [rejected] ${branch} -> ${branch} (fetch first)`, 409));

        await press(syncButton());
        await settle();
        expect(alert()?.textContent).toContain('(fetch first)');
        const retry = [...alert()!.querySelectorAll('button')].find(button => button.textContent === 'Retry Sync');
        expect(retry).toBeDefined();

        await press(retry!);
        await settle();

        expect(sync).toHaveBeenCalledTimes(2);
        expect(alert()).toBeNull();
        expect(await read()).toMatchObject({ upstream: { ahead: 0, behind: 0 } });
    });

    it('shows a new failure when a sync retry also fails', async () => {
        await start({ gitWrites: { remote: 'ahead' } });
        vi.spyOn(transport, 'syncGit')
            .mockRejectedValueOnce(new TransportError('! [rejected] (fetch first)', 409))
            .mockRejectedValueOnce(new TransportError('Network offline', 503));
        await press(syncButton());
        await settle();
        const retry = [...alert()!.querySelectorAll('button')].find(button => button.textContent === 'Retry Sync');
        await press(retry!);
        await settle();
        expect(alert()?.textContent).toContain('Network offline');
    });

    it('shows a failed operation after returning to Changes', async () => {
        await start({ gitWrites: { remote: 'ahead' } });
        const pending = Promise.withResolvers<GitSyncResult>();
        vi.spyOn(transport, 'syncGit').mockReturnValueOnce(pending.promise);

        await press(syncButton());
        act(() => root.render(null));
        await act(async () => pending.reject(new TransportError('Connection lost', 503)));
        await draw();
        expect(alert()?.textContent).toContain('Connection lost');
        await press([...alert()!.querySelectorAll('button')].find(button => button.textContent === 'Close')!);
        await draw();
        expect(alert()).toBeNull();
    });

    it('retries the branch that failed even if the checkout changes', async () => {
        await start({ gitWrites: { remote: 'ahead' } });
        const pending = Promise.withResolvers<GitSyncResult>();
        const sync = vi.spyOn(transport, 'syncGit').mockReturnValueOnce(pending.promise);

        await press(syncButton());
        act(() =>
            runInAction(() => {
                const current = model.facts.status.value;
                if (!current?.isRepository || current.head.kind !== 'branch') throw new Error('Expected branch');
                model.facts.status.value = { ...current, head: { ...current.head, name: 'other' } };
            })
        );
        await act(async () => pending.reject(new TransportError('! [rejected] (fetch first)', 409)));
        await settle();
        const retry = [...alert()!.querySelectorAll('button')].find(button => button.textContent === 'Retry Sync');
        await press(retry!);
        expect(sync.mock.calls[1]?.[2]).toEqual({ branch });
    });

    it('explains why a retry cannot run while the branch is changing', async () => {
        await start({ gitWrites: { remote: 'ahead' } });
        const sync = vi
            .spyOn(transport, 'syncGit')
            .mockRejectedValueOnce(new TransportError('! [rejected] (fetch first)', 409));
        await press(syncButton());
        await settle();
        act(() =>
            runInAction(() => {
                model.facts.switching = true;
            })
        );
        const retry = [...alert()!.querySelectorAll('button')].find(button => button.textContent === 'Retry Sync');
        await press(retry!);
        await settle();
        expect(sync).toHaveBeenCalledTimes(1);
        expect(alert()?.textContent).toContain('checkout is busy');
    });

    it('shows each phase without replacing the button or blocking merge choices', async () => {
        await start({ key: CHECKOUT, gitWrites: { remote: 'ahead' } });
        const reply = Promise.withResolvers<GitSyncResult>();
        let progress: (step: GitSyncProgress) => void = () => undefined;

        vi.spyOn(transport, 'syncGit').mockImplementationOnce((_project, _place, _target, onProgress) => {
            progress = onProgress ?? progress;
            progress({ phase: 'fetch' });
            return reply.promise;
        });
        const button = syncButton();
        await press(button);

        expect(syncButton()).toBe(button);
        expect(syncCopy()).toBe('Fetching origin');
        expect(button.hasAttribute('data-pending')).toBe(true);
        await openMenu();
        expect(isOff('Merge from branch…')).toBe(false);
        expect(isOff('Merge into branch…')).toBe(false);

        act(() => progress({ phase: 'merge' }));
        expect(syncCopy()).toBe('Merging from origin');
        act(() => progress({ phase: 'push', commit: 'a'.repeat(40) }));
        expect(syncCopy()).toBe('Pushing origin');
        reply.resolve({ state: 'done', branch: 'main', pulled: 1, pushed: true });
        await settle();

        expect(syncButton()).toBe(button);
        expect(button.hasAttribute('data-pending')).toBe(false);
        expect(syncKind()).toBe('push');
        expect(status()).toBeNull();
    });

    it('disables only actions that require origin when the repository has none', async () => {
        await start({ gitWrites: { remote: 'no_origin' } });
        await openMenu();

        expect(items().map(candidate => candidate.textContent)).toEqual([
            'Fetch origin',
            'Pull origin',
            'Push origin',
            ...mergeLabels,
        ]);
        expect(items().map(candidate => candidate.getAttribute('aria-disabled') === 'true')).toEqual([
            true,
            true,
            true,
            false,
            false,
        ]);
    });

    it('prefers Update from the base over Push and recommends merging into an unprotected base after syncing', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'ahead' } });
        await press(container.querySelector<HTMLButtonElement>('button[aria-label^="Comparison base:"]')!);
        await settle();
        await press(document.querySelector('[role="option"][data-key="dev"]')!);
        await settle();
        await settle();
        const sync = vi.spyOn(transport, 'syncGit');
        const applySync = transport.syncGit.bind(transport);
        const update = vi.spyOn(transport, 'updateGit');
        const primary = syncButton();

        expect(syncButton()).toBe(primary);
        expect(primary.getAttribute('aria-label')).toBe('Update from dev');
        expect(buttonOf('Push 2 commits')).toBeUndefined();
        expect(primary.querySelector('svg')).toBeNull();
        expect(
            container.querySelector('button[aria-label="Comparison base: dev"]')?.previousElementSibling?.textContent
        ).toBe('is 2 ahead, 1 behind');
        expect(syncDetail()).toBe('1 commit to merge from dev');

        const release = Promise.withResolvers<void>();
        sync.mockImplementationOnce(async (project, place, target, progress) => {
            progress?.({ phase: 'fetch' });
            await release.promise;
            return applySync(project, place, target, progress);
        });
        await press(primary);
        await settle();

        expect(update).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, place, true);
        const result = await update.mock.results[0]?.value;
        expect(result).toMatchObject({ state: 'done', updatedHead: { branch, commit: expect.any(String) } });
        expect(sync).toHaveBeenCalledTimes(1);
        expect(sync).toHaveBeenLastCalledWith(
            FIXTURE_PROJECT_ID,
            place,
            result.state === 'done' ? result.updatedHead : undefined,
            expect.any(Function)
        );
        expect(syncCopy()).toBe('Fetching origin');
        await openMenu();
        expect(isOff('Fetch origin')).toBe(false);

        release.resolve();
        await settle();
        setComparisonBranch({ name: 'dev', local: true, protection: 'unprotected' });
        await settle();
        expect(syncButton()).toBe(primary);
        expect(primary.getAttribute('aria-label')).toBe('Merge into dev…');
        expect(await read()).toMatchObject({ upstream: { ahead: 0 } });
        expect(alert()).toBeNull();
    });

    it('leaves the update local when automatic sync is off', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        await setAutoSync(false);
        const sync = vi.spyOn(transport, 'syncGit');

        expect(syncButton().getAttribute('aria-label')).toBe(updateLabel);
        await press(syncButton());
        await settle();

        expect(sync).not.toHaveBeenCalled();
        expect(syncButton().getAttribute('aria-label')).toBe('Push 1 commit');
    });

    it('keeps the local update and recommends Push when its sync fails', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        vi.spyOn(transport, 'syncGit').mockRejectedValueOnce(new TransportError('Network is offline', 503));

        await press(syncButton());
        await settle();

        expect(await read()).toMatchObject({ upstream: { ahead: 1 }, base: { behind: 0 } });
        expect(syncButton().getAttribute('aria-label')).toBe('Push 1 commit');
        expect(alert()?.textContent).toContain('Updated locally, sync failed: Network is offline');
    });

    it.each([false, true])('keeps the base warning when follow-up sync fails: %s', async fails => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const applyUpdate = transport.updateGit.bind(transport);
        vi.spyOn(transport, 'updateGit').mockImplementationOnce(async (...args) => {
            const result = await applyUpdate(...args);
            return result.state === 'done'
                ? { ...result, baseWarning: { branch: 'main', reason: 'checked_out' } }
                : result;
        });
        if (fails) vi.spyOn(transport, 'syncGit').mockRejectedValueOnce(new TransportError('Network is offline', 503));

        await press(syncButton());
        await settle();

        expect((fails ? alert() : status())?.textContent).toContain("Couldn't update local main");
        if (fails) expect(alert()?.textContent).toContain('Network is offline');
    });

    it.each([
        { state: 'conflicts', action: 'update', conflicts: 2 },
        { state: 'done', action: 'update', pulled: 0 },
    ] as const)('does not sync an update that never made a commit ($state)', async outcome => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        vi.spyOn(transport, 'updateGit').mockResolvedValueOnce(outcome);
        const sync = vi.spyOn(transport, 'syncGit');

        await press(syncButton());
        await settle();

        expect(sync).not.toHaveBeenCalled();
    });
});

describe('merging branches from the sync menu', () => {
    it('names both merge directions in Russian without changing their order', async () => {
        const previous = getLocale();
        try {
            setLocale('ru');
            await start();
            await openMenu();
            expect(
                items()
                    .map(candidate => candidate.textContent)
                    .filter(label => label?.startsWith('Влить изменения'))
            ).toEqual(['Влить изменения из ветки…', 'Влить изменения в ветку…']);
        } finally {
            act(() => setLocale(previous));
        }
    });

    const dialog = () => document.querySelector<HTMLElement>('[data-modal-window][role="dialog"]')!;
    const heading = () => dialog().querySelector('h2')?.textContent;
    const modeTrigger = () => dialog().querySelector<HTMLButtonElement>('button[aria-label="Choose merge mode"]')!;
    const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const option = (name: string) => options().find(candidate => candidate.textContent?.trim() === name)!;
    const openPicker = async () => {
        const trigger = dialog().querySelector<HTMLButtonElement>(
            'button[aria-label="Source branch"], button[aria-label="Destination branch"]'
        )!;
        await press(trigger);
        await settle();
    };
    const choose = async (name: string) => {
        await openPicker();
        await press(option(name));
        await settle();
    };
    const button = (name: string) =>
        [...dialog().querySelectorAll<HTMLButtonElement>('button')].find(candidate => candidate.textContent === name)!;
    /** The window's own close button: Cancel and Done are gone, since it, Escape and the cross do the same. */
    const closeButton = () => dialog().querySelector<HTMLButtonElement>('button[aria-label="Close"]')!;
    const open = async (label: string) => {
        await openMenu();
        await press(item(label));
        await settle();
    };

    const readPublishedDestination = (
        protection: 'protected' | 'unprotected',
        version?: string,
        freshVersion?: string
    ) => {
        const read = transport.getGitPullRequest.bind(transport);
        const preview = transport.branchMergeGit.bind(transport);
        vi.spyOn(transport, 'branchMergeGit').mockImplementation(async (project, place, selection) => {
            const result = await preview(project, place, selection);
            if (result.state !== 'preview' || selection.action !== 'preview' || selection.direction !== 'into')
                return result;
            const status = await transport.getGitStatus(project, place);
            return status.isRepository && status.head.kind === 'branch'
                ? { ...result, sourceCommit: status.head.commit }
                : result;
        });
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (project, place, destination, fresh) => {
            const info = await read(project, place);
            if (!info.isRepository || !destination) return info;
            const target = await preview(project, place, {
                action: 'preview',
                direction: 'into',
                current: 'clowdy/ab12cd34',
                branch: destination,
            });
            return target.state === 'preview'
                ? {
                      ...info,
                      ...(info.provider !== 'gitlab' && { gitHubCreate: true as const }),
                      requestDestination: {
                          name: destination,
                          commit: (fresh ? freshVersion : undefined) ?? version ?? target.targetCommit,
                          protection,
                      },
                  }
                : info;
        });
    };

    it.each(['PR', 'MR'] as const)(
        'generates a %s against the protected destination from the main button',
        async request => {
            await start({
                tweak: data => {
                    noPullRequest(data);
                    if (request === 'MR') data.git[CAR_RENTAL]!.remoteUrl = 'git@gitlab.acme.dev:acme/car-rental.git';
                },
                gitWrites: { clean: true, remote: 'level' },
            });
            readPublishedDestination('protected');
            const create = vi.spyOn(transport, 'createGitPullRequest');
            const merge = vi.spyOn(transport, 'branchMergeGit');
            await open('Merge into branch…');
            await choose('dev');
            await vi.waitFor(() => expect(button(`Generate ${request}`)?.disabled).toBe(false));
            await press(button(`Generate ${request}`));
            await vi.waitFor(() =>
                expect(create).toHaveBeenCalledExactlyOnceWith(
                    FIXTURE_PROJECT_ID,
                    { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId },
                    expect.objectContaining({
                        destination: true,
                        base: { name: 'dev', commit: expect.any(String) },
                        expectedRepository: expect.objectContaining({
                            host: request === 'MR' ? 'gitlab.acme.dev' : 'github.com',
                        }),
                    }),
                    expect.any(AbortSignal)
                )
            );
            expect(merge.mock.calls.every(([, , selection]) => selection.action === 'preview')).toBe(true);
            expect(model.facts.status.value).toMatchObject({ base: { name: 'origin/main' } });
        }
    );

    it.each([
        ['PR #', 'github.com'],
        ['MR !', 'gitlab.acme.dev'],
    ])('opens the %s that already takes the branch into a protected destination', async (reference, host) => {
        await start({
            tweak: data => {
                if (host !== 'github.com') data.git[CAR_RENTAL]!.remoteUrl = `git@${host}:acme/car-rental.git`;
            },
            gitWrites: { clean: true, remote: 'level' },
        });
        readPublishedDestination('protected');
        await open('Merge into branch…');
        await choose('dev');
        const openRequest = () =>
            [...document.querySelectorAll('button')].find(item => item.textContent?.startsWith(`Open ${reference}`));
        await vi.waitFor(() => expect(openRequest()?.disabled).toBe(false));
        const number = openRequest()!.textContent!.slice(`Open ${reference}`.length);
        await press(openRequest()!);

        expect(openEffects.openUrl).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(new RegExp(`^https://${host}/.*/${number}$`))
        );
        await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    });

    it('offers request generation as an alternative to merging into a regular destination', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        readPublishedDestination('unprotected');
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await open('Merge into branch…');
        await choose('dev');
        expect(button('Generate PR')).toBeUndefined();
        await press(modeTrigger());
        await press(document.querySelector('[role="menuitem"][data-key="generate-request"]')!);
        await vi.waitFor(() =>
            expect(create).toHaveBeenCalledExactlyOnceWith(
                FIXTURE_PROJECT_ID,
                expect.anything(),
                expect.objectContaining({ destination: true, base: expect.objectContaining({ name: 'dev' }) }),
                expect.any(AbortSignal)
            )
        );
    });

    it('blocks generation into a protected destination when the published tip differs from the preview', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        readPublishedDestination('protected', 'f'.repeat(40));
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await open('Merge into branch…');
        await choose('dev');
        await vi.waitFor(() => expect(button('Generate PR')?.disabled).toBe(true));
        expect(modeTrigger()).toBeNull();
        expect(create).not.toHaveBeenCalled();
    });

    it('checks the fresh target before publishing the source for an explicit request', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true } });
        readPublishedDestination('protected', undefined, 'f'.repeat(40));
        const push = vi.spyOn(transport, 'pushGit');
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await open('Merge into branch…');
        await choose('dev');
        await press(button('Generate PR'));

        await vi.waitFor(() => expect(document.body.textContent).toContain('comparison base, or destination changed'));
        expect(push).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
    });

    const conflict = async () => {
        const warning = vi.spyOn(toast, 'warning');
        await open('Merge from branch…');
        await choose('origin/feature/search');
        await settle();
        await press(button('Create merge commit'));
        await settle();
        expect(dialog()).toBeNull();
        act(() => warning.mock.calls.at(-1)?.[0].action?.onPress());
        await settle();
    };
    const confirmButton = (name: string) =>
        vi.waitFor(async () => {
            await settle();
            const confirmation = [...document.querySelectorAll('[data-modal-window]')].find(panel =>
                panel.textContent?.includes('Abort merge?')
            );
            const button = [...(confirmation?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
                element => element.textContent === name
            );

            expect(button, `Abort confirmation button: ${name}`).toBeDefined();
            return button!;
        });

    it.each([
        ['origin/dev', 'dev'],
        ['origin/feature/search', 'origin/feature/search'],
    ])('defaults to the visible choice for comparison base %s', async (comparisonBase, choice) => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        act(() =>
            openBranchMergeDialog({
                transport,
                remote: remoteActionsOf(model.facts, transport, () => {}),
                placeKey: WORKTREE,
                current: 'clowdy/ab12cd34',
                direction: 'from',
                hasOrigin: true,
                comparisonBase,
            })
        );
        await settle();
        await vi.waitFor(() => expect(heading()).toBe(`Merge ${choice} into clowdy/ab12cd34`));
    });

    it('reuses switcher branches while a fresh list and merge preview are pending', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        await branchSwitchOf(model.facts, transport, () => {}).load();
        const listing = Promise.withResolvers<Awaited<ReturnType<typeof transport.getGitBranches>>>();
        const preview = Promise.withResolvers<Awaited<ReturnType<typeof transport.branchMergeGit>>>();
        vi.spyOn(transport, 'getGitBranches').mockReturnValueOnce(listing.promise);
        vi.spyOn(transport, 'branchMergeGit').mockReturnValueOnce(preview.promise);

        await open('Merge into branch…');
        await openPicker();
        expect(option('main')).toBeDefined();
        expect(option('dev')).toBeDefined();
        expect(button('Comparing branches…').disabled).toBe(true);
        await press(option('dev'));
        await settle();
        expect(heading()).toBe('Merge clowdy/ab12cd34 into dev');
        expect(dialog().querySelector('[aria-label="Comparing branches"]')).toBeNull();

        listing.reject(new TransportError('Refresh unavailable', 503));
        await settle();
        await openPicker();
        expect(option('dev')).toBeDefined();
        expect(heading()).toBe('Merge clowdy/ab12cd34 into dev');
    });

    it('refreshes a cached remote branch preview when fetch finishes', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        await branchSwitchOf(model.facts, transport, () => {}).load();
        const fetched = Promise.withResolvers<GitRemoteResult>();
        vi.spyOn(transport, 'fetchGit').mockReturnValueOnce(fetched.promise);
        const read = transport.branchMergeGit.bind(transport);
        let fresh = false;
        vi.spyOn(transport, 'branchMergeGit').mockImplementation(async (...args) => {
            const response = await read(...args);
            if (response.state !== 'preview' || args[2].action !== 'preview' || !args[2].remote) return response;
            const sha = (fresh ? 'b' : 'a').repeat(40);
            return {
                ...response,
                sourceCommit: sha,
                commitList: [{ sha, shortSha: sha.slice(0, 7), subject: sha, author: 'Test', committedAt: 0 }],
            };
        });
        await open('Merge from branch…');
        await choose('origin/feature/search');
        expect(dialog().querySelector(`[role="row"][data-key="${'a'.repeat(40)}"]`)).not.toBeNull();

        fresh = true;
        fetched.resolve({ state: 'done', action: 'fetch' });
        await vi.waitFor(() =>
            expect(dialog().querySelector(`[role="row"][data-key="${'b'.repeat(40)}"]`)).not.toBeNull()
        );
    });

    it('keeps branch choices on reopening while the new read is pending', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        await open('Merge into branch…');
        await press(closeButton());
        const listing = Promise.withResolvers<Awaited<ReturnType<typeof transport.getGitBranches>>>();
        vi.spyOn(transport, 'getGitBranches').mockReturnValueOnce(listing.promise);
        await open('Merge into branch…');
        await openPicker();
        expect(option('main')).toBeDefined();
        expect(option('dev')).toBeDefined();
    });

    it('lets the user preview a local branch while a fetch is pending and then adds remote branches', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        const reply = Promise.withResolvers<GitRemoteResult>();
        const fetch = vi.spyOn(transport, 'fetchGit').mockReturnValueOnce(reply.promise);
        await openMenu();
        await press(item('Fetch origin'));
        await settle();
        expect(syncCopy()).toBe('Fetching origin');

        await open('Merge from branch…');
        expect(heading()).toBe('Merge main into clowdy/ab12cd34');
        expect(option('origin/feature/search')).toBeUndefined();
        await choose('main');
        await settle();
        expect(heading()).toBe('Merge main into clowdy/ab12cd34');
        expect(button('Merge').disabled).toBe(false);
        expect(fetch).toHaveBeenCalledTimes(1);

        reply.resolve({ state: 'done', action: 'fetch' });
        await settle();
        await openPicker();
        expect(option('origin/feature/search')).toBeDefined();
        expect(heading()).toBe('Merge main into clowdy/ab12cd34');
    });

    it('lets the user open the destination picker during the push phase of Sync', async () => {
        await start({ gitWrites: { clean: true, remote: 'ahead' } });
        const reply = Promise.withResolvers<GitSyncResult>();
        vi.spyOn(transport, 'syncGit').mockImplementationOnce((_project, _place, _target, progress) => {
            progress?.({ phase: 'push', commit: 'a'.repeat(40) });
            return reply.promise;
        });

        await press(syncButton());
        expect(syncCopy()).toBe('Pushing origin');
        await openMenu();
        expect(isOff('Fetch origin')).toBe(false);
        await press(item('Merge into branch…'));
        await settle();

        expect(heading()).toBe('Merge clowdy/ab12cd34 into main');
        expect(button('Merge').disabled).toBe(false);
        reply.resolve({ state: 'done', branch: 'clowdy/ab12cd34', pulled: 0, pushed: true });
        await settle();
    });

    it('keeps local branches when the branch list cannot be refreshed after a pending fetch', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        const reply = Promise.withResolvers<GitRemoteResult>();
        vi.spyOn(transport, 'fetchGit').mockReturnValueOnce(reply.promise);
        const branches = vi.spyOn(transport, 'getGitBranches');

        await openMenu();
        await press(item('Fetch origin'));
        await open('Merge from branch…');
        await openPicker();
        expect(option('main')).toBeDefined();

        branches.mockRejectedValueOnce(new TransportError("Couldn't read branches", 503));
        reply.resolve({ state: 'done', action: 'fetch' });
        await settle();

        expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("Couldn't read branches");
        expect(option('main')).toBeDefined();
        expect(option('origin/feature/search')).toBeUndefined();
    });

    it('fetches origin, defaults to the main worktree branch and syncs the result', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const fetch = vi.spyOn(transport, 'fetchGit');
        const branches = vi.spyOn(transport, 'getGitBranches');
        const merge = vi.spyOn(transport, 'branchMergeGit');
        const sync = vi.spyOn(transport, 'syncGit');

        await open('Merge from branch…');
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.invocationCallOrder[0]!).toBeLessThan(branches.mock.invocationCallOrder[0]!);
        expect(merge.mock.calls[0]?.[2]).toMatchObject({ action: 'preview', direction: 'from', branch: 'main' });
        expect(heading()).toBe('Merge main into clowdy/ab12cd34');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(merge.mock.calls[1]?.[2]).toMatchObject({
            action: 'merge',
            branch: 'main',
            expectedMode: 'fast-forward',
        });
        expect(sync.mock.calls[0]?.[2]).toMatchObject({ branch: 'clowdy/ab12cd34', destination: true });
    });

    it('disables both halves of the merge button while comparing or already up to date', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const readPreview = transport.branchMergeGit.bind(transport);
        let finish = () => {};
        const merge = vi.spyOn(transport, 'branchMergeGit').mockImplementationOnce(async (...args) => {
            const preview = await readPreview(...args);
            if (preview.state !== 'preview') throw new Error('Expected a merge preview');

            return new Promise(resolve => {
                finish = () => resolve({ ...preview, mode: 'up-to-date', commits: 0 });
            });
        });

        await open('Merge from branch…');

        expect(button('Comparing branches…').disabled).toBe(true);
        expect(modeTrigger().disabled).toBe(true);
        expect(dialog().querySelector('[role="status"][aria-label="Comparing branches"]')).not.toBeNull();

        await act(async () => finish());
        await settle();

        expect(button('Already up to date').disabled).toBe(true);
        expect(dialog().querySelector('[role="status"][aria-label="Comparing branches"]')).toBeNull();
        expect(modeTrigger().disabled).toBe(true);
        expect(modeTrigger().getAttribute('data-color')).toBe(button('Already up to date').getAttribute('data-color'));
        expect(merge.mock.calls.map(call => call[2].action)).toEqual(['preview']);

        await choose('main');
        expect(button('Merge').disabled).toBe(false);
        expect(modeTrigger().disabled).toBe(false);
    });

    it('ignores an older comparison when a different branch is selected', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        await open('Merge from branch…');
        const read = transport.branchMergeGit.bind(transport);
        const slow = Promise.withResolvers<Awaited<ReturnType<typeof read>>>();
        let stale: Awaited<ReturnType<typeof read>> | undefined;
        vi.spyOn(transport, 'branchMergeGit').mockImplementation(async (project, place, request) => {
            const result = await read(project, place, request);
            if (request.action === 'preview' && request.branch === 'feature/search') {
                stale = result;
                return slow.promise;
            }
            return result;
        });
        await choose('origin/feature/search');
        await choose('dev');
        expect(heading()).toContain('dev');
        await act(async () => slow.resolve(stale!));
        await settle();
        expect(heading()).toContain('dev');
        expect(heading()).not.toContain('origin/feature/search');
    });

    it('shows a toast when the primary base merge finds everything already merged', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        setComparisonBranch({ name: 'dev', local: true, protection: 'unprotected' });
        await settle();
        const preview = await transport.branchMergeGit(FIXTURE_PROJECT_ID, WORKTREE, {
            action: 'preview',
            direction: 'into',
            current: 'clowdy/ab12cd34',
            branch: 'dev',
        });
        if (preview.state !== 'preview') throw new Error('Expected a merge preview');
        const reply = Promise.withResolvers<GitBranchMergeResult>();
        const merge = vi.spyOn(transport, 'branchMergeGit').mockReturnValueOnce(reply.promise);
        const info = vi.spyOn(toast, 'info').mockReturnValue('');

        await press(syncButton());
        await settle();

        expect(dialog()).toBeNull();
        expect(info).not.toHaveBeenCalled();
        await act(async () => reply.resolve({ ...preview, mode: 'up-to-date', commits: 0 }));

        expect(dialog()).toBeNull();
        expect(info).toHaveBeenCalledWith({ message: m.desktop_git_target_already_merged({ branch: 'dev' }) });
        expect(merge.mock.calls.map(call => call[2].action)).toEqual(['preview']);
    });

    it('filters the destination branches after they load', async () => {
        await start();
        const place = { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId };
        const listing = await transport.getGitBranches(FIXTURE_PROJECT_ID, place);
        const reply = Promise.withResolvers<typeof listing>();
        vi.spyOn(transport, 'getGitBranches').mockReturnValueOnce(reply.promise);
        await open('Merge into branch…');
        expect(dialog().querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')?.disabled).toBe(true);
        await act(async () => reply.resolve(listing));
        await settle();
        await openPicker();
        const input = document.querySelector<HTMLInputElement>('input[placeholder="Filter branches"]')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, 'main');
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await settle();
        expect(options().map(row => row.textContent?.trim())).toEqual(['main']);
    });

    it('selects a merge mode without executing it and refreshes its preview for the selected branch', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        const merge = vi.spyOn(transport, 'branchMergeGit');
        const modes = () => [...document.querySelectorAll('[role="menuitemradio"]')];
        const openModes = async () => {
            await press(modeTrigger());
            await settle();
        };
        const chooseMode = async (mode: string) => {
            const choice = modes().find(row => row.textContent?.startsWith(mode))!;
            await press(choice);
            await settle();
        };

        await open('Merge from branch…');
        await choose('origin/feature/search');
        await settle();
        expect(button('Create merge commit').disabled).toBe(false);
        const originalPreview = await merge.mock.results.at(-1)!.value;

        if (originalPreview.state !== 'preview') throw new Error('Expected a merge preview');
        merge.mockResolvedValueOnce({ ...originalPreview, fastForwardOnly: true });
        await choose('origin/feature/search');
        await settle();
        expect(button('Create merge commit').disabled).toBe(true);
        expect(modeTrigger().disabled).toBe(false);
        expect(dialog().textContent).toContain('Git is configured to require a fast-forward');

        await openModes();
        expect(modes()).toHaveLength(3);
        expect(modes()[0]?.textContent).toMatch(/^Merge/);
        expect(modes()[1]?.textContent).toMatch(/^Squash and merge/);
        expect(modes()[2]?.textContent).toMatch(/^Rebase/);
        merge.mockResolvedValueOnce(originalPreview);
        await chooseMode('Squash and merge');
        expect(button('Squash and merge').disabled).toBe(true);
        expect(dialog().textContent).toContain('Update Clowdy to use Squash and merge');

        await openModes();
        await chooseMode('Rebase');
        expect(merge.mock.calls.every(call => call[2].action === 'preview')).toBe(true);
        expect(merge.mock.calls.at(-1)?.[2]).toMatchObject({ strategy: 'rebase', branch: 'feature/search' });
        expect(heading()).toBe('Rebase clowdy/ab12cd34 onto origin/feature/search');
        const warning = vi.spyOn(toast, 'warning');
        await press(button('Rebase'));
        await settle();
        expect(merge.mock.calls.at(-1)?.[2]).toMatchObject({ action: 'merge', strategy: 'rebase' });
        expect(dialog()).toBeNull();
        act(() => warning.mock.calls.at(-1)?.[0].action?.onPress());
        await settle();
        expect(button('Abort rebase')).toBeDefined();

        await press(closeButton());
        await settle();
        expect(sidebar().querySelector('[aria-label="Commit"]')?.textContent).toContain('Rebase paused');
    });

    it.each(['Merge into branch…', 'Merge into base'])('omits rebase from the mode menu for %s', async mode => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        if (mode === 'Merge into base') {
            setComparisonBranch({ name: 'dev', local: true, protection: 'unprotected' });
            await settle();
            await press(syncButton());
            await settle();
        } else {
            await open(mode);
            await choose('main');
            await settle();
        }

        await press(modeTrigger());
        await settle();

        const modes = [...document.querySelectorAll('[role="menuitemradio"]')];
        expect(modes).toHaveLength(2);
        expect(modes[0]?.textContent).toMatch(/^Merge/);
        expect(modes[1]?.textContent).toMatch(/^Squash and merge/);
        expect(modes.every(item => item.getAttribute('aria-disabled') !== 'true')).toBe(true);
    });

    it('syncs only the destination at the tip returned by Merge into', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const merge = vi.spyOn(transport, 'branchMergeGit');
        const sync = vi.spyOn(transport, 'syncGit');

        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();

        expect(merge.mock.calls.map(call => call[2].action)).toEqual(['preview', 'merge']);
        const applied = await merge.mock.results[1]?.value;
        expect(applied).toMatchObject({ state: 'done', commit: expect.any(String) });
        expect(sync.mock.calls[0]?.[2]).toEqual({
            branch: 'main',
            commit: applied?.state === 'done' ? applied.commit : undefined,
            destination: true,
        });
        expect(dialog()).toBeNull();
        expect(
            await transport.getGitStatus(FIXTURE_PROJECT_ID, {
                folderId: WORKTREE.folderId,
                workspaceId: WORKTREE.workspaceId,
            })
        ).toMatchObject({ head: { name: 'clowdy/ab12cd34' }, upstream: { ahead: 0 } });
    });

    it('uses the automatic sync result returned with the merge', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const apply = transport.branchMergeGit.bind(transport);
        const merge = vi.spyOn(transport, 'branchMergeGit').mockImplementation(async (...args) => {
            const result = await apply(...args);
            return args[2].action === 'merge' && result.state === 'done'
                ? { ...result, sync: { state: 'done', branch: result.target, pulled: 0, pushed: true } }
                : result;
        });
        const sync = vi.spyOn(transport, 'syncGit');
        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(merge.mock.calls[1]?.[2]).toMatchObject({ action: 'merge', autoSync: true });
        expect(sync).not.toHaveBeenCalled();
        expect(dialog()).toBeNull();
    });

    it('opens the unprotected base branch directly from the primary button', async () => {
        await start({
            gitWrites: { clean: true, remote: 'level' },
            tweak: data => {
                noPullRequest(data);
                data.git[CAR_RENTAL]!.branch = 'next';
            },
        });
        setComparisonBranch({ name: 'next', local: true, protection: 'unprotected' });
        await settle();
        const merge = vi.spyOn(transport, 'branchMergeGit');
        const branches = transport.getGitBranches.bind(transport);
        vi.spyOn(transport, 'getGitBranches').mockImplementation(async (...args) => {
            const listing = await branches(...args);
            return listing.isRepository
                ? { ...listing, truncated: true, local: listing.local.filter(branch => branch.name !== 'next') }
                : listing;
        });
        const reply = Promise.withResolvers<GitSyncResult>();
        const sync = vi.spyOn(transport, 'syncGit').mockReturnValueOnce(reply.promise);
        await press(syncButton());
        await settle();
        expect(heading()).toBe('Merge clowdy/ab12cd34 into next');
        expect(dialog().querySelector('button[aria-label="Destination branch"]')?.textContent).toContain('next');
        expect(merge.mock.calls[0]?.[2]).toMatchObject({ action: 'preview', direction: 'into', branch: 'next' });
        await choose('dev');
        expect(heading()).toBe('Merge clowdy/ab12cd34 into dev');
        await choose('next');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(syncKind()).toBe('running');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe('Syncing…');
        expect(merge.mock.calls.at(-1)?.[2]).toMatchObject({ action: 'merge', branch: 'next' });
        expect(sync.mock.calls[0]?.[2]).toMatchObject({ branch: 'next', destination: true });
        await act(async () => reply.resolve({ state: 'done', branch: 'next', pulled: 0, pushed: true }));
        await settle();
        expect(syncButton().hasAttribute('data-pending')).toBe(false);
    });

    it('shows merge and sync progress on the sync button while merging in the background', async () => {
        await start({
            gitWrites: { clean: true, remote: 'level' },
            tweak: data => {
                noPullRequest(data);
                data.git[CAR_RENTAL]!.branch = 'next';
            },
        });
        setComparisonBranch({ name: 'next', local: true, protection: 'unprotected' });
        await settle();
        const applyMerge = transport.branchMergeGit.bind(transport);
        const mergeReply = Promise.withResolvers<GitBranchMergeResult>();
        let merged!: Promise<GitBranchMergeResult>;
        vi.spyOn(transport, 'branchMergeGit').mockImplementation(async (...args) => {
            const result = applyMerge(...args);
            if (args[2].action === 'merge') {
                merged = result;
                return mergeReply.promise;
            }
            return result;
        });
        const syncReply = Promise.withResolvers<GitSyncResult>();
        let onProgress: ((progress: GitSyncProgress) => void) | undefined;
        vi.spyOn(transport, 'syncGit').mockImplementationOnce((_project, _place, _target, progress) => {
            onProgress = progress;
            return syncReply.promise;
        });

        await press(syncButton());
        await settle();
        expect(heading()).toBe('Merge clowdy/ab12cd34 into next');
        await press(button('Merge'));

        expect(dialog()).toBeNull();
        expect(syncKind()).toBe('running');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe('Merging branches');

        await act(async () => mergeReply.resolve(await merged));
        expect(syncCopy()).toBe('Syncing…');

        act(() => onProgress?.({ phase: 'push', commit: 'a'.repeat(40) }));
        expect(syncCopy()).toBe('Pushing origin');

        await act(async () => syncReply.resolve({ state: 'done', branch: 'next', pulled: 0, pushed: true }));
        await settle();
        expect(syncButton().hasAttribute('data-pending')).toBe(false);
        expect(syncKind()).not.toBe('running');
    });

    it('offers merging into an unprotected base as the primary action when fetch is the fallback', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        setComparisonBranch({ name: 'dev', local: true, protection: 'unprotected' });
        await settle();
        expect(syncButton().getAttribute('aria-label')).toBe('Merge into dev…');
        await openMenu();
        expect(isOff('Fetch origin')).toBe(false);
        await press(dropdown());
        await press(syncButton());
        await settle();
        expect(heading()).toBe('Merge clowdy/ab12cd34 into dev');
    });

    it('keeps Fetch and the existing request below Sync when the comparison base is protected', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { worktree: 'draft' };
            },
            gitWrites: { clean: true, remote: 'level' },
        });
        setComparisonBranch({ name: 'main', local: true, protection: 'protected' });
        await settle();
        expect(syncButton().getAttribute('aria-label')).toBe('Fetch origin');
        expect(container.querySelector('[role="row"][aria-label^="Open PR 54"]')).not.toBeNull();
    });

    it('keeps Fetch when no commits are ahead of a known unprotected base', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        setComparisonBranch({ name: 'dev', local: true, protection: 'unprotected' }, 0);
        await settle();
        expect(syncButton().getAttribute('aria-label')).toBe('Fetch origin');
    });

    it('keeps Fetch when protection is unknown for a nondefault comparison', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        setComparisonBranch({ name: 'dev', local: true }, 2);
        await settle();
        expect(syncButton().getAttribute('aria-label')).toBe('Fetch origin');
    });

    it('keeps Fetch when the comparison ref could not be verified even if its name matches the default', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        setComparisonBranch({ name: 'main', local: false });
        act(() =>
            runInAction(() => {
                const info = model.facts.pullRequest.value;
                if (info?.isRepository)
                    model.facts.pullRequest.value = { ...info, comparisonBranch: undefined, defaultBranch: 'main' };
            })
        );
        await settle();
        expect(syncButton().getAttribute('aria-label')).toBe('Fetch origin');
    });

    it.each(['Squash and merge', 'Rebase'])('runs %s in the background and syncs', async strategy => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const reply = Promise.withResolvers<GitSyncResult>();
        const merge = vi.spyOn(transport, 'branchMergeGit');
        const sync = vi.spyOn(transport, 'syncGit').mockReturnValueOnce(reply.promise);
        await open('Merge from branch…');
        await press(modeTrigger());
        await settle();
        await press(
            [...document.querySelectorAll('[role="menuitemradio"]')].find(row => row.textContent?.startsWith(strategy))!
        );
        await settle();
        await press(button(strategy));
        await settle();
        expect(dialog()).toBeNull();
        expect(syncKind()).toBe('running');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe('Syncing…');
        expect(merge.mock.calls.at(-1)?.[2]).toMatchObject({
            action: 'merge',
            strategy: strategy === 'Rebase' ? 'rebase' : 'squash',
        });
        expect(sync).toHaveBeenCalledOnce();
        await act(async () => reply.resolve({ state: 'done', branch: 'clowdy/ab12cd34', pulled: 0, pushed: true }));
        await settle();
        expect(syncButton().hasAttribute('data-pending')).toBe(false);
    });

    it('omits Update from base and Merge into main worktree shortcuts from the actions menu', async () => {
        await start();
        await openMenu();

        expect(item('Merge into main worktree…')).toBeUndefined();
        expect(item(updateLabel)).toBeUndefined();
        expect(item('Merge into branch…')).toBeDefined();
        expect(item('Merge from branch…')).toBeDefined();
    });

    it('retries sync at the post-integration tip after a rejected push', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const error = vi.spyOn(toast, 'error');
        const sync = vi
            .spyOn(transport, 'syncGit')
            .mockImplementationOnce(async (_project, _place, _target, progress) => {
                progress?.({ phase: 'push', commit: 'c'.repeat(40) });
                throw new TransportError('Network is offline', 503);
            })
            .mockResolvedValueOnce({ state: 'done', branch: 'main', pulled: 0, pushed: true });
        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        // The toast names the failure alone; the reason is behind Details.
        expect(error.mock.calls.at(-1)?.[0].title).toBe('Sync failed');
        expect(error.mock.calls.at(-1)?.[0].message).toBeUndefined();
        act(() => error.mock.calls.at(-1)?.[0].action?.onPress());
        await settle();
        expect(dialog()?.textContent).toContain('Network is offline');
        await press(button('Sync main'));
        await settle();
        expect(sync).toHaveBeenCalledTimes(2);
        expect(sync.mock.calls[1]?.[2]).toEqual({ branch: 'main', commit: 'c'.repeat(40), destination: true });
    });

    it('lists blocking files in Details when post-merge sync fails with overwrittenFiles', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const error = vi.spyOn(toast, 'error');
        vi.spyOn(transport, 'syncGit').mockRejectedValueOnce(
            new TransportError(
                'error: Your local changes to the following files would be overwritten by merge:',
                409,
                undefined,
                { overwrittenFiles: ['packages/components/src/ConfirmButton/ConfirmButton.tsx'] }
            )
        );
        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        act(() => error.mock.calls.at(-1)?.[0].action?.onPress());
        await settle();
        expect(dialog()?.querySelectorAll('[data-file-list] li')).toHaveLength(1);
        expect(dialog()?.textContent).toContain('ConfirmButton.tsx');
    });

    it('points to the destination checkout when background sync stops on conflicts', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const warning = vi.spyOn(toast, 'warning');
        vi.spyOn(transport, 'syncGit').mockResolvedValueOnce({
            state: 'conflicts',
            branch: 'main',
            path: CAR_RENTAL,
            conflicts: 1,
        });
        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        act(() => warning.mock.calls.at(-1)?.[0].action?.onPress());
        await settle();
        expect(dialog().querySelector('[role="status"]')?.textContent).toContain(CAR_RENTAL);
        expect(dialog().textContent).toContain('complete the merge to resume sync');
    });

    it('offers explicit Sync after an outgoing merge with automatic sync off', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        await setAutoSync(false);
        const success = vi.spyOn(toast, 'success');
        const sync = vi.spyOn(transport, 'syncGit');
        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(sync).not.toHaveBeenCalled();
        expect(success.mock.calls.at(-1)?.[0].action?.label).toBe('Sync');
        act(() => success.mock.calls.at(-1)?.[0].action?.onPress());
        await settle();
        await press(button('Sync main'));
        await settle();
        expect(sync.mock.calls[0]?.[2]).toMatchObject({ branch: 'main', destination: true });
    });

    it('keeps the operation running after the dialog closes through merge and sync', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const applyMerge = transport.branchMergeGit.bind(transport);
        const applySync = transport.syncGit.bind(transport);
        const releaseMerge = Promise.withResolvers<void>();
        const releaseSync = Promise.withResolvers<void>();
        const progress = vi.spyOn(toast, 'progress');
        const merge = vi.spyOn(transport, 'branchMergeGit').mockImplementation(async (project, place, request) => {
            if (request.action === 'merge') await releaseMerge.promise;
            return applyMerge(project, place, request);
        });
        const sync = vi
            .spyOn(transport, 'syncGit')
            .mockImplementationOnce(async (project, place, target, onProgress) => {
                await releaseSync.promise;
                return applySync(project, place, target, onProgress);
            });
        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(progress).toHaveBeenNthCalledWith(1, expect.objectContaining({ icon: MergeInto, initialValue: null }));
        expect(progress.mock.calls[0]?.[0].cancel).toBeUndefined();
        expect(merge.mock.calls.filter(call => call[2].action === 'merge')).toHaveLength(1);
        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(progress).toHaveBeenNthCalledWith(2, expect.objectContaining({ icon: MergeInto, initialValue: null }));
        expect(merge.mock.calls.filter(call => call[2].action === 'merge')).toHaveLength(1);
        await act(async () => releaseMerge.resolve());
        await settle();
        expect(sync).toHaveBeenCalledTimes(1);
        expect(dialog()).toBeNull();
        await act(async () => releaseSync.resolve());
        await settle();
        expect(merge.mock.calls.filter(call => call[2].action === 'merge')).toHaveLength(2);
        expect(dialog()).toBeNull();
    });

    it('closes an outgoing merge that has no push action and shows a toast', async () => {
        await start({ gitWrites: { clean: true, remote: 'no_origin' } });
        const success = vi.spyOn(toast, 'success').mockReturnValue('');
        const merge = vi.spyOn(transport, 'branchMergeGit');

        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();

        expect(merge.mock.calls.map(call => call[2].action)).toEqual(['preview', 'merge']);
        expect(dialog()).toBeNull();
        expect(success).toHaveBeenCalledWith({ message: 'Merged into main' });
    });

    it('explains why an outgoing merge is blocked before the person can start it', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['merge-conflict'] });
        const merge = vi.spyOn(transport, 'branchMergeGit');

        await open('Merge into branch…');

        let alert = dialog().querySelector('[role="alert"]');
        expect(alert?.textContent).toContain("Can't merge into main because the branches conflict");
        expect(alert?.textContent).toContain('In a chat on main, choose “Merge from branch…” to merge clowdy/ab12cd34');
        expect(button('Create merge commit').disabled).toBe(true);

        await choose('dev');
        await settle();

        alert = dialog().querySelector('[role="alert"]');
        expect(alert?.textContent).toContain('Check out dev in the main worktree or another worktree');
        expect(alert?.textContent).toContain('If dev is on your remote, you can create a PR targeting it');
        expect(button('Create merge commit').disabled).toBe(true);
        expect(merge.mock.calls.map(call => call[2].action)).toEqual(['preview', 'preview']);
    });

    it.each([
        [
            'ru',
            'В чате на ветке main выберите «Влить изменения из ветки…», влейте изменения из clowdy/ab12cd34 и разрешите конфликты',
        ],
        [
            'es',
            'Desde un chat de la rama main, elige «Fusionar desde…» para fusionar clowdy/ab12cd34 y resolver los conflictos',
        ],
    ] as const)('localizes the merge conflict hint in %s', async (locale, hint) => {
        const previous = getLocale();
        try {
            setLocale(locale);
            await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['merge-conflict'] });
            act(() =>
                openBranchMergeDialog({
                    transport,
                    remote: remoteActionsOf(model.facts, transport, () => {}),
                    placeKey: WORKTREE,
                    current: 'clowdy/ab12cd34',
                    direction: 'into',
                    hasOrigin: true,
                    comparisonBase: 'main',
                })
            );
            await settle();
            expect(dialog().querySelector('[role="alert"]')?.textContent).toContain(hint);
        } finally {
            act(() => setLocale(previous));
        }
    });

    it('still lists local branches after an automatic fetch fails', async () => {
        await start();
        vi.spyOn(transport, 'fetchGit').mockRejectedValueOnce(new TransportError('Network is offline', 503));

        await open('Merge from branch…');

        expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Network is offline');
        await openPicker();
        expect(option('main')).toBeDefined();
        expect(option('origin/main')).toBeUndefined();
    });

    it('rechecks the selected branch after a stale merge is refused', async () => {
        await start({ gitWrites: { clean: true } });
        const merge = vi.spyOn(transport, 'branchMergeGit');
        const failure = vi.spyOn(toast, 'error');
        await open('Merge into branch…');
        merge.mockRejectedValueOnce(new TransportError('The branches moved since the preview', 409));
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(failure.mock.calls.at(-1)?.[0].title).toBe('Merge failed');
        expect(failure.mock.calls.at(-1)?.[0].message).toBeUndefined();
        await open('Merge into branch…');
        const count = merge.mock.calls.length;
        await choose('main');
        expect(merge.mock.calls).toHaveLength(count + 1);
        expect(merge.mock.calls.at(-1)?.[2]).toMatchObject({ action: 'preview', branch: 'main' });
        expect(button('Merge').disabled).toBe(false);
    });

    it('identifies the destination checkout after a conflict and aborts only that merge', async () => {
        // The nested confirmation needs a visible parent window. Happy DOM has no layout.
        vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 640, 480));
        vi.stubGlobal('desktop', {
            openPath: vi.fn(),
            getOpenApps: async () => ({
                editors: [{ id: 'cursor', name: 'Cursor' }],
                terminals: [],
                fileManagers: [],
            }),
        });
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        const merge = vi.spyOn(transport, 'branchMergeGit');
        const info = vi.spyOn(toast, 'info').mockReturnValue('');

        await conflict();

        expect(heading()).toBe('Merge origin/feature/search into clowdy/ab12cd34');
        expect(
            merge.mock.calls.find(call => call[2].action === 'preview' && call[2].branch === 'feature/search')?.[2]
        ).toMatchObject({ remote: true });
        expect(dialog().querySelector('[role="status"]')?.textContent).toContain('1 conflict in clowdy/ab12cd34');
        expect(dialog().querySelector('[role="status"]')?.textContent).toContain(currentPlace.workspace?.path);
        expect(closeButton()).not.toBeNull();
        expect(button('Done')).toBeUndefined();
        expect(button('Open clowdy/ab12cd34')).toBeUndefined();

        await press(button('Abort merge'));
        const cancel = await confirmButton('Cancel');
        expect(cancel.dataset.variant).toBe('filled');
        const beforeAbort = merge.mock.calls.length;
        await press(cancel);
        await settle();
        expect(dialog().querySelector('[role="status"]')?.textContent).toContain('1 conflict in clowdy/ab12cd34');
        expect(merge).toHaveBeenCalledTimes(beforeAbort);

        await press(button('Abort merge'));
        await press(await confirmButton('Abort merge'));
        await settle();

        expect(merge.mock.calls.at(-1)?.[2]).toMatchObject({
            action: 'abort',
            target: 'clowdy/ab12cd34',
            commit: expect.stringMatching(/^[0-9a-f]+$/),
            sourceCommit: expect.stringMatching(/^[0-9a-f]+$/),
        });
        expect(dialog()).toBeNull();
        expect(info).toHaveBeenCalledWith({ message: 'Merge into clowdy/ab12cd34 aborted' });
    });

    it('queues an outgoing merge behind an active update and passes recheck and autoUpdateSource', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const updateReply = Promise.withResolvers<GitRemoteResult>();
        const events: string[] = [];
        vi.spyOn(transport, 'updateGit').mockImplementationOnce(() => {
            events.push('update:start');
            return updateReply.promise;
        });
        const applyMerge = transport.branchMergeGit.bind(transport);
        const merge = vi.spyOn(transport, 'branchMergeGit').mockImplementation(async (proj, place, req) => {
            if (req.action === 'merge') events.push('merge:start');
            return applyMerge(proj, place, req);
        });

        await press(syncButton());
        expect(events).toEqual(['update:start']);

        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();

        expect(dialog()).toBeNull();
        expect(events).toEqual(['update:start']);

        await act(async () => updateReply.resolve({ state: 'done', action: 'update', pulled: 0 }));
        await settle();

        expect(events).toEqual(['update:start', 'merge:start']);
        expect(merge.mock.calls.at(-1)?.[2]).toMatchObject({
            action: 'merge',
            direction: 'into',
            recheck: true,
            autoUpdateSource: true,
        });
    });

    it('queues a second outgoing merge onto the same destination instead of ignoring the press', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' } });
        const firstReply = Promise.withResolvers<GitBranchMergeResult>();
        const applyMerge = transport.branchMergeGit.bind(transport);
        let mergeCalls = 0;
        const merge = vi.spyOn(transport, 'branchMergeGit').mockImplementation((proj, place, req) => {
            if (req.action === 'merge' && ++mergeCalls === 1) return firstReply.promise;
            return applyMerge(proj, place, req);
        });

        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(mergeCalls).toBe(1);

        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();
        expect(dialog()).toBeNull();
        expect(mergeCalls).toBe(1);

        await act(async () =>
            firstReply.resolve({ state: 'done', target: 'main', commit: 'a'.repeat(40), canPush: false })
        );
        await settle();

        expect(mergeCalls).toBe(2);
        expect(merge.mock.calls.filter(call => call[2].action === 'merge')).toHaveLength(2);
    });

    it('skips pre-preview fetch and autoUpdateSource when Smart mode is off', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        await setSmartMode(false);
        const fetch = vi.spyOn(transport, 'fetchGit');
        const merge = vi.spyOn(transport, 'branchMergeGit');

        await open('Merge from branch…');
        expect(fetch).not.toHaveBeenCalled();
        await openPicker();
        expect(option('origin/feature/search')).toBeDefined();
        await press(closeButton());
        await settle();

        await open('Merge into branch…');
        await press(button('Merge'));
        await settle();

        const mergeCall = merge.mock.calls.find(call => call[2].action === 'merge')?.[2];
        expect(mergeCall).toMatchObject({ action: 'merge', recheck: true });
        expect(mergeCall && 'autoUpdateSource' in mergeCall ? mergeCall.autoUpdateSource : undefined).toBeUndefined();
    });

    it('waits for Smart mode to load before fetching origin in Merge from branch', async () => {
        const smartModeReply = Promise.withResolvers<{ enabled: boolean; autoUpdateInterval: '1h' }>();
        vi.spyOn(FixtureTransport.prototype, 'getGitSmartMode').mockReturnValueOnce(smartModeReply.promise);
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        const fetch = vi.spyOn(transport, 'fetchGit');

        await open('Merge from branch…');
        expect(fetch).not.toHaveBeenCalled();

        await act(async () => smartModeReply.resolve({ enabled: false, autoUpdateInterval: '1h' }));
        await settle();

        expect(fetch).not.toHaveBeenCalled();
        await openPicker();
        expect(option('origin/feature/search')).toBeDefined();
    });

    it('asks before aborting from the sidebar and leaves conflicts alone on Cancel', async () => {
        await start({ gitWrites: { clean: true, remote: 'level' }, branches: ['remote'] });
        const abort = vi.spyOn(transport, 'abortGit').mockResolvedValue({ state: 'done', action: 'abort' });

        await conflict();
        await press(closeButton());
        await settle();
        expect(dialog()).toBeNull();
        expect(abort).not.toHaveBeenCalled();
        expect(buttonOf('Ask agent')).toBeUndefined();
        expect(buttonOf('Abort merge')).toBeUndefined();
        await openMenu();
        await press(item('Abort merge'));
        const cancel = await confirmButton('Cancel');
        expect(cancel.dataset.variant).toBe('filled');
        expect(abort).not.toHaveBeenCalled();
        await press(cancel);
        await settle();
        expect(abort).not.toHaveBeenCalled();

        await openMenu();
        await press(item('Abort merge'));
        await press(await confirmButton('Abort merge'));
        await settle();
        expect(abort).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, {
            folderId: WORKTREE.folderId,
            workspaceId: WORKTREE.workspaceId,
        });
    });
});

describe('Pull request actions in Sync', () => {
    it.each(['protected', undefined] as const)(
        'generates against main from Sync with protection %s',
        async protection => {
            await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
            setComparisonBranch({ name: 'main', local: true, protection }, 2);
            if (!protection) {
                act(() =>
                    runInAction(() => {
                        const info = model.facts.pullRequest.value;
                        if (info?.isRepository) model.facts.pullRequest.value = { ...info, defaultBranch: 'main' };
                    })
                );
            }
            const create = vi.spyOn(transport, 'createGitPullRequest');
            await settle();

            expect(syncCopy()).toBe('Generate PR2 commits → main');
            await press(syncButton());

            expect(create).toHaveBeenCalledExactlyOnceWith(
                FIXTURE_PROJECT_ID,
                { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId },
                expect.objectContaining({ base: expect.objectContaining({ name: 'origin/main' }) }),
                expect.any(AbortSignal)
            );
        }
    );

    it('shows creation and stopping progress on the Sync button when triggered from Sync', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        setComparisonBranch({ name: 'main', local: true, protection: 'protected' }, 2);
        await settle();
        const gate = Promise.withResolvers<void>();
        vi.spyOn(transport, 'createGitPullRequest').mockImplementationOnce(
            async (_project, _place, _target, signal) => {
                await gate.promise;
                expect(signal?.aborted).toBe(true);
                throw new Error('Cancelled');
            }
        );

        expect(syncCopy()).toBe('Generate PR2 commits → main');
        await press(syncButton());
        expect(syncKind()).toBe('running');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe('Creating PR');

        await pressRequest('Stop generating PR');
        expect(syncCopy()).toBe('Stopping');

        await act(async () => gate.resolve());
        await settle();
        expect(syncButton().hasAttribute('data-pending')).toBe(false);
        expect(syncKind()).not.toBe('running');
    });

    it('uses a newly selected base for generated and browser PR creation', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const commits = m.desktop_settings_git_commit_count({ count: 2 });
        expect(sidebar().textContent).not.toContain('Generate PR');
        await openMenu();
        expect(item('Push origin').nextElementSibling?.textContent).toBe('GitHub');
        expect(items().some(candidate => candidate.dataset.key === 'generate-pull-request')).toBe(false);
        const generate = (await generatePR())!;
        expect(generate.textContent).toBe(`Generate PR${commits}`);
        expect(generate.getAttribute('aria-label')).toBe(`Generate PR, ${commits}`);
        expect(generate.querySelector('svg')).not.toBeNull();
        expect(generate.closest('[role="dialog"]')?.getAttribute('aria-label')).toBe('GitHub');
        expect(items().some(candidate => candidate.dataset.key === 'create-pull-request')).toBe(false);
        await press(dropdown());
        await press(container.querySelector<HTMLButtonElement>('button[aria-label^="Comparison base:"]')!);
        await settle();
        await press(document.querySelector('[role="option"][data-key="dev"]')!);
        await settle();
        await settle();
        act(() =>
            runInAction(() => {
                const current = model.facts.pullRequest.value;
                if (!current?.isRepository) throw new Error('Expected a repository');
                model.facts.pullRequest.value = { ...current, gitHubCreate: true };
            })
        );
        const originalInfo = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await originalInfo(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        const create = vi.spyOn(transport, 'createGitPullRequest');
        expect(await requestAction('Create PR on GitHub')).toBeDefined();
        await pressRequest('Create PR on GitHub');
        await settle();
        expect(opened).toEqual(['https://github.com/acme/car-rental/compare/dev...clowdy%2Fab12cd34?quick_pull=1']);
        await pressRequest('Generate PR');
        expect(create).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            expect.anything(),
            expect.objectContaining({ base: expect.objectContaining({ name: 'dev' }) }),
            expect.any(AbortSignal)
        );
        await settle();
    });

    it('sends the disabled attribution preference when generating a PR', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const create = vi.spyOn(transport, 'createGitPullRequest');
        const push = vi.spyOn(transport, 'pushGit');
        try {
            await transport.setPullRequestAttribution(false);
            await pressRequest('Generate PR');
            expect(create).toHaveBeenCalledWith(
                FIXTURE_PROJECT_ID,
                { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId },
                expect.objectContaining({ attribution: false }),
                expect.any(AbortSignal)
            );
            expect(push).not.toHaveBeenCalled();
        } finally {
            await transport.setPullRequestAttribution(true);
        }
    });

    it('shows progress, prevents repeated requests and refreshes the PR on success', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const close = vi.fn();
        const progress = vi.spyOn(toast, 'progress').mockReturnValue({ close, update: vi.fn() });
        const success = vi.spyOn(toast, 'success').mockReturnValue('');
        act(() =>
            runInAction(() => {
                const current = model.facts.pullRequest.value;
                if (!current?.isRepository) throw new Error('Expected a repository');
                model.facts.pullRequest.value = { ...current, gitHubCreate: true };
            })
        );
        const original = transport.createGitPullRequest.bind(transport);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const create = vi.spyOn(transport, 'createGitPullRequest').mockImplementation(async (...args) => {
            await gate;
            return original(...args);
        });
        await pressRequest('Generate PR');
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({ initialValue: null }));
        expect(close).not.toHaveBeenCalled();
        expect(success).not.toHaveBeenCalled();
        expect(syncKind()).toBe('running');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe('Creating PR');
        expect(isDisabled(await requestAction('Stop generating PR'))).toBe(false);
        expect(model.facts.creatingPullRequest).toBe(true);
        expect(isDisabled(await requestAction('Create PR on GitHub'))).toBe(true);
        expect(create).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId },
            expect.objectContaining({ base: { name: 'origin/main', commit: '2'.repeat(40) }, attribution: true }),
            expect.any(AbortSignal)
        );
        expect(create).toHaveBeenCalledTimes(1);
        await act(async () => release());
        await settle();
        expect(model.facts.creatingPullRequest).toBe(false);
        expect(syncButton().hasAttribute('data-pending')).toBe(false);
        expect(close).toHaveBeenCalledOnce();
        expect(success).toHaveBeenCalledOnce();
        const confirmation = success.mock.calls[0]?.[0];
        expect(confirmation?.message).toBe('PR #128 created');
        expect(confirmation?.press?.label).toBe('Open PR #128');
        confirmation?.press?.onPress();
        expect(opened).toEqual(['https://github.com/acme/car-rental/pull/128']);
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128"]')).not.toBeNull();
    });

    it('stops during generation, waits for late completion and refreshes before a retry', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const close = vi.fn();
        vi.spyOn(toast, 'progress').mockReturnValue({ close, update: vi.fn() });
        const success = vi.spyOn(toast, 'success').mockReturnValue('');
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const create = vi
            .spyOn(transport, 'createGitPullRequest')
            .mockImplementationOnce(async (_project, _place, _target, signal) => {
                await gate;
                expect(signal?.aborted).toBe(true);
                throw new Error('Cancelled');
            });
        await pressRequest('Generate PR');
        const stop = (await requestAction('Stop generating PR'))!;
        expect(isDisabled(stop)).toBe(false);
        await press(stop);
        expect(isDisabled(await requestAction('Stop generating PR'))).toBe(true);
        await pressRequest('Stop generating PR');
        expect(create).toHaveBeenCalledTimes(1);
        await act(async () => release());
        await settle();
        expect(alert()).toBeNull();
        expect(close).toHaveBeenCalledOnce();
        expect(success).not.toHaveBeenCalled();
        expect(isDisabled(await generatePR())).toBe(false);
        await pressRequest('Generate PR');
        await settle();
        expect(create).toHaveBeenCalledTimes(2);
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128"]')).not.toBeNull();
    });

    it('refreshes a pull request created after cancellation', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const original = transport.createGitPullRequest.bind(transport);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        vi.spyOn(transport, 'createGitPullRequest').mockImplementationOnce(async (project, place, target) => {
            await gate;
            return original(project, place, target);
        });
        await pressRequest('Generate PR');
        await pressRequest('Stop generating PR');
        await act(async () => release());
        await settle();
        expect(alert()).toBeNull();
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128"]')).not.toBeNull();
    });

    it('keeps the stop action after navigating through other workspaces', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const gate = Promise.withResolvers<{ url: string }>();
        const create = vi.spyOn(transport, 'createGitPullRequest').mockReturnValueOnce(gate.promise);
        await pressRequest('Generate PR');
        const signal = create.mock.calls[0]![3]!;
        act(() => root.render(null));
        stop();
        stop = () => {};
        const facts = gitFactsOf(transport);
        for (let i = 0; i < 10; i++) {
            const release = facts.observe({ projectId: FIXTURE_PROJECT_ID, folderId: `other-${i}` });
            release();
        }
        model = placeChangesOf(transport, facts.of(WORKTREE));
        await draw();
        await pressRequest('Stop generating PR');
        expect(signal.aborted).toBe(true);
        await act(async () => gate.reject(signal.reason));
        await settle();
        expect(alert()).toBeNull();
        expect(isDisabled(await generatePR())).toBe(false);
    });

    it('stops during push preflight without pushing', async () => {
        await start({ tweak: noPullRequest });
        markPushVerified();
        const original = transport.getGitPullRequest.bind(transport);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        vi.spyOn(transport, 'getGitPullRequest').mockImplementationOnce(async (...args) => {
            const info = await original(...args);
            await gate;
            return info;
        });
        const push = vi.spyOn(transport, 'pushGit');
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await pressRequest('Generate PR');
        await pressRequest('Stop generating PR');
        await act(async () => release());
        await settle();
        expect(push).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(alert()).toBeNull();
    });

    it('stops after a push finishes without starting creation', async () => {
        await start({ tweak: noPullRequest });
        markPushVerified();
        const originalInfo = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await originalInfo(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        const originalPush = transport.pushGit.bind(transport);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        vi.spyOn(transport, 'pushGit').mockImplementation(async (...args) => {
            const result = await originalPush(...args);
            await gate;
            return result;
        });
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await pressRequest('Generate PR');
        await pressRequest('Stop generating PR');
        await act(async () => release());
        await settle();
        expect(create).not.toHaveBeenCalled();
        expect(alert()).toBeNull();
        expect(model.facts.creatingPullRequest).toBe(false);
    });

    it('keeps browser creation pending without offering to stop generation', async () => {
        await start({ tweak: noPullRequest, gitWrites: { remote: 'ahead' } });
        markPushVerified();
        const close = vi.fn();
        const progress = vi.spyOn(toast, 'progress').mockReturnValue({ close, update: vi.fn() });
        const originalInfo = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await originalInfo(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        const originalPush = transport.pushGit.bind(transport);
        const gate = Promise.withResolvers<void>();
        vi.spyOn(transport, 'pushGit').mockImplementationOnce(async (...args) => {
            const result = await originalPush(...args);
            await gate.promise;
            return result;
        });
        await pressRequest('Create PR on GitHub');
        expect(progress).toHaveBeenCalledWith(expect.objectContaining({ title: 'Opening GitHub', initialValue: null }));
        expect(close).not.toHaveBeenCalled();
        expect(syncKind()).toBe('running');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe(m.desktop_workspace_pushing_origin());
        expect(isDisabled(await generatePR())).toBe(true);
        expect((await requestAction('Create PR on GitHub'))?.textContent).toContain(
            m.desktop_workspace_pushing_origin()
        );
        expect(await requestAction('Stop generating PR')).toBeUndefined();
        await act(async () => gate.resolve());
        await settle();
        expect(syncButton().hasAttribute('data-pending')).toBe(false);
        expect(opened).toHaveLength(1);
        expect(close).toHaveBeenCalledOnce();
    });

    it('keeps the generation action focused as browser creation becomes available or unavailable', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        act(() =>
            runInAction(() => {
                const current = model.facts.pullRequest.value;
                if (!current?.isRepository) throw new Error('Expected a repository');
                const withoutBrowser = { ...current };
                delete withoutBrowser.gitHubCreate;
                model.facts.pullRequest.value = withoutBrowser;
            })
        );
        const main = (await generatePR())!;
        main.focus();
        expect(document.activeElement).toBe(main);
        expect(await requestAction('Create PR on GitHub')).toBeUndefined();

        act(() =>
            runInAction(() => {
                const current = model.facts.pullRequest.value;
                if (!current?.isRepository) throw new Error('Expected a repository');
                model.facts.pullRequest.value = { ...current, gitHubCreate: true };
            })
        );
        expect(await requestAction('Create PR on GitHub')).toBeDefined();
        expect(document.activeElement).toBe(main);

        act(() =>
            runInAction(() => {
                const current = model.facts.pullRequest.value;
                if (!current?.isRepository) throw new Error('Expected a repository');
                const withoutBrowser = { ...current };
                delete withoutBrowser.gitHubCreate;
                model.facts.pullRequest.value = withoutBrowser;
            })
        );
        expect(await requestAction('Create PR on GitHub')).toBeUndefined();
        expect(document.activeElement).toBe(main);
    });

    it('restores focus when the browser action disappears and leaves outside focus alone', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const setBrowser = (available: boolean) =>
            act(() =>
                runInAction(() => {
                    const current = model.facts.pullRequest.value;
                    if (!current?.isRepository) throw new Error('Expected a repository');
                    const updated = { ...current };
                    if (available) updated.gitHubCreate = true;
                    else delete updated.gitHubCreate;
                    model.facts.pullRequest.value = updated;
                })
            );
        setBrowser(true);
        await openMenu();
        const browserAction = await requestAction('Create PR on GitHub');
        act(() => browserAction!.focus());
        setBrowser(false);
        await vi.waitFor(() => expect(document.activeElement?.closest('[role="menu"]')).toBeTruthy());

        await press(dropdown());
        setBrowser(true);
        const outside = syncButton();
        act(() => outside.focus());
        setBrowser(false);
        await settle();
        expect(document.activeElement).toBe(outside);
    });

    it('keeps Generate PR available during a background refresh and checks the branch on demand', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const original = transport.getGitPullRequest.bind(transport);
        const gate = Promise.withResolvers<void>();
        vi.spyOn(transport, 'getGitPullRequest').mockImplementationOnce(async (...args) => {
            await gate.promise;
            return original(...args);
        });
        const create = vi.spyOn(transport, 'createGitPullRequest');
        act(() =>
            runInAction(() => {
                model.facts.status.loading = true;
                model.facts.pullRequest.loading = true;
            })
        );
        expect(isDisabled(await generatePR())).toBe(false);
        await pressRequest('Generate PR');
        expect(syncCopy()).toBe('Checking branch…');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect((await requestAction('Stop generating PR'))?.textContent).toContain('Checking branch…');
        expect(create).not.toHaveBeenCalled();
        await act(async () => gate.resolve());
        await settle();
        expect(create).toHaveBeenCalledTimes(1);
    });

    it('rechecks a stale comparison and stops before push if the base changed', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'ahead' } });
        markPushVerified();
        const originalStatus = transport.getGitStatus.bind(transport);
        vi.spyOn(transport, 'getGitStatus').mockImplementation(async (...args) => {
            const current = await originalStatus(...args);
            return current.isRepository && current.base.state === 'ready'
                ? { ...current, base: { ...current.base, commit: 'a'.repeat(40) } }
                : current;
        });
        const push = vi.spyOn(transport, 'pushGit');
        const create = vi.spyOn(transport, 'createGitPullRequest');
        act(() =>
            runInAction(() => {
                model.facts.status.stale = true;
            })
        );
        expect(isDisabled(await generatePR())).toBe(false);
        await pressRequest('Generate PR');
        await settle();
        expect(push).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(alert()?.textContent).toContain('The branch, comparison base, or destination changed');
    });

    it.each(['switching', 'changingBase'] as const)('disables generation while %s', async operation => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        act(() =>
            runInAction(() => {
                model.facts[operation] = true;
            })
        );
        if (operation === 'changingBase') expect(dropdown().disabled).toBe(true);
        else expect(isDisabled(await generatePR())).toBe(true);
    });

    it('disables generation during Fetch without duplicating the Fetch status', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const pending = Promise.withResolvers<GitRemoteResult>();
        vi.spyOn(transport, 'fetchGit').mockReturnValueOnce(pending.promise);

        await openMenu();
        await press(item('Fetch origin'));
        const button = await generatePR();
        expect(isDisabled(button)).toBe(true);
        expect(syncCopy()).toBe('Fetching origin');
        expect(container.textContent?.match(/Fetching origin/g)).toHaveLength(1);

        await act(async () => pending.resolve({ state: 'done', action: 'fetch' }));
        await settle();
        expect(await generatePR()).toBe(button);
        expect(isDisabled(button)).toBe(false);
    });

    it('does not offer creation without a resolved comparison base', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const status = model.facts.status.value;
        if (!status?.isRepository) throw new Error('Expected a repository');
        act(() =>
            runInAction(() => {
                model.facts.status.value = { ...status, base: { state: 'no_base' } };
            })
        );
        expect(await generatePR()).toBeUndefined();
    });

    it('shows a creation failure and allows a retry', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        const close = vi.fn();
        vi.spyOn(toast, 'progress').mockReturnValue({ close, update: vi.fn() });
        const success = vi.spyOn(toast, 'success').mockReturnValue('');
        vi.spyOn(transport, 'createGitPullRequest').mockRejectedValueOnce(new TransportError('Sign in to GitHub', 503));
        await pressRequest('Generate PR');
        await settle();
        expect(alert()?.textContent).toContain('Sign in to GitHub');
        expect(isDisabled(await generatePR())).toBe(false);
        expect(close).toHaveBeenCalledOnce();
        expect(success).not.toHaveBeenCalled();
    });

    it('shows open PRs and automatically archives older merged and closed PRs', async () => {
        await start({
            tweak: data => {
                data.branchPullRequests = {
                    [CAR_RENTAL]: {
                        [historyBranch]: [
                            historyPr(128, 'open', 'Charge a weekend surcharge'),
                            historyPr(125, 'merged', 'Release booking form'),
                            historyPr(124, 'closed', 'Try a new booking flow'),
                        ],
                    },
                };
            },
        });
        const row = (number: number) => container.querySelector(`[role="row"][aria-label^="Open PR ${number} "]`);
        const archive = vi.spyOn(transport, 'setGitPullRequestArchived');

        expect(barsOf(row(128))).toHaveLength(7);
        expect(row(125)).toBeNull();
        expect(row(124)).toBeNull();
        const archiveToggle = buttonOf('Archived PR')!;
        expect(archiveToggle.getAttribute('data-variant')).toBe('inline');
        expect(archiveToggle.getAttribute('aria-expanded')).toBe('false');
        await press(archiveToggle);
        await settle();
        expect(row(125)?.textContent).toContain('Release booking form');
        expect(row(125)?.querySelector('svg[data-state="merged"]')).not.toBeNull();
        expect(row(124)?.querySelector('svg[data-state="closed"]')).not.toBeNull();
        expect(row(124)?.querySelector('svg[data-state] path')?.getAttribute('d')).not.toBe(
            row(125)?.querySelector('svg[data-state] path')?.getAttribute('d')
        );
        expect(row(124)?.textContent).toContain('Try a new booking flowPR #124');
        expect(row(124)?.getAttribute('aria-label')).toContain('Closed');
        expect(buttonOf('Archived PR')?.getAttribute('aria-expanded')).toBe('true');
        expect(
            container.querySelector('button[aria-label^="Archive PR #"], button[aria-label^="Restore PR #"]')
        ).toBeNull();

        await press(row(124)!);
        expect(opened).toEqual(['https://github.com/acme/car-rental/pull/124']);
        await press(buttonOf('Archived PR')!);
        await settle();
        expect(row(128)).not.toBeNull();
        expect(row(125)).toBeNull();
        expect(row(124)).toBeNull();
        expect(archive).not.toHaveBeenCalled();
    });

    it('dismisses completed CI results while keeping the current PR and archived history', async () => {
        await start({
            chatId: 'c-9',
            tweak: data => {
                data.branchPullRequests = {
                    [CAR_RENTAL]: {
                        [historyBranch]: [
                            historyPr(128, 'open', 'Charge a weekend surcharge'),
                            historyPr(125, 'merged', 'Release booking form'),
                            historyPr(124, 'merged', 'Try a new booking flow'),
                        ],
                    },
                };
            },
        });
        const active = () =>
            [...container.querySelectorAll('[aria-label="PRs"] [role="row"]')].map(
                row => row.getAttribute('aria-label')?.match(/^Open PR (\d+)/)?.[1]
            );
        expect(active()).toEqual(['128']);

        const ci: ChatCiRun = {
            id: 'cci_merge',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-9',
            kind: 'checks',
            url: historyPr(125, 'merged', '').url,
            title: '#125 Release booking form',
            state: 'running',
            startedAt: Date.now(),
            jobs: [],
            afterMerge: true,
        };
        const read = vi.spyOn(transport, 'getChatCi').mockResolvedValue({ runs: [ci] });
        const changed = () =>
            act(() =>
                runInAction(() => {
                    const { chatCiRevisions } = store.selectedProject!;
                    chatCiRevisions.set('c-9', (chatCiRevisions.get('c-9') ?? 0) + 1);
                })
            );
        changed();
        await settle();
        expect(active()).toEqual(['128', '125']);
        expect(buttonOf('Dismiss PR #125')).toBeUndefined();

        const merged = { ...ci, state: 'passed' as const, dismissToken: 'merge-result' };
        const open = { ...merged, id: 'cci_open', url: historyPr(128, 'open', '').url };
        const release: ChatCiRun = {
            id: 'cci_release',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-9',
            kind: 'run',
            title: 'Release Stable',
            url: 'https://github.com/acme/car-rental/actions/runs/100',
            state: 'passed',
            startedAt: Date.now(),
            jobs: [],
            dismissToken: 'release-result',
        };
        let runs = [open, merged, release];
        read.mockResolvedValue({ runs });
        changed();
        await settle();
        expect(active()).toEqual(['128', '125']);
        expect(buttonOf('Dismiss PR #128')).toBeUndefined();
        const command = vi.spyOn(store, 'commandFor').mockImplementation(async (_transport, input) => {
            if (input.type !== 'chat.dismissCi') throw new Error('Expected a dismiss command');
            runs = runs.filter(run => run.id !== input.ciRunId);
            read.mockResolvedValue({ runs });
            changed();
            return { ok: true, requestId: 'dismissed', data: { dismissed: true } };
        });

        await press(buttonOf('Dismiss PR #125')!);
        await settle();
        expect(active()).toEqual(['128']);
        expect(command).toHaveBeenNthCalledWith(1, transport, {
            type: 'chat.dismissCi',
            chatId: 'c-9',
            ciRunId: 'cci_merge',
            token: 'merge-result',
        });
        await press(buttonOf('Archived PR')!);
        await settle();
        expect(container.querySelector('[aria-label="Archived PRs"]')?.textContent).toContain('Release booking form');
        expect(buttonOf('Dismiss PR #125')).toBeUndefined();

        await press(buttonOf('Dismiss Release Stable')!);
        await settle();
        expect(active()).toEqual(['128']);
        expect(container.querySelector('[data-ci-run-card="cci_release"]')).toBeNull();
        expect(command).toHaveBeenNthCalledWith(2, transport, {
            type: 'chat.dismissCi',
            chatId: 'c-9',
            ciRunId: 'cci_release',
            token: 'release-result',
        });
        expect(opened).toEqual([]);
    });

    it('shows only the latest merged PR without an open PR, ignoring earlier manual archive marks', async () => {
        await start({
            tweak: data => {
                noPullRequest(data);
                data.branchPullRequests = {
                    [CAR_RENTAL]: {
                        [historyBranch]: [
                            historyPr(128, 'closed', 'Closed attempt'),
                            historyPr(120, 'merged', 'Older release'),
                            { ...historyPr(125, 'merged', 'Latest release'), archived: true },
                        ],
                    },
                };
            },
        });
        const row = (number: number) => container.querySelector(`[role="row"][aria-label^="Open PR ${number} "]`);
        expect(row(125)?.closest('[aria-label="PRs"]')).not.toBeNull();
        expect(row(120)).toBeNull();
        expect(row(128)).toBeNull();
        await press(buttonOf('Archived PR')!);
        await settle();
        expect(row(125)?.closest('[aria-label="PRs"]')).not.toBeNull();
        expect(row(120)?.closest('[aria-label="Archived PRs"]')).not.toBeNull();
        expect(row(128)?.closest('[aria-label="Archived PRs"]')).not.toBeNull();
    });

    it('shares the current open PR before the branch history includes it', async () => {
        await start({
            tweak: data => {
                data.branchPullRequests = {
                    [CAR_RENTAL]: { [historyBranch]: [historyPr(125, 'merged', 'Previous release')] },
                };
            },
        });
        const fact = branchPullRequestsOf(transport).of({
            projectId: FIXTURE_PROJECT_ID,
            folderId: WORKTREE.folderId,
            branch: historyBranch,
        });
        expect(fact.value?.pullRequests.map(pr => pr.number)).toEqual([125]);
        expect(fact.pullRequests.map(pr => pr.number)).toEqual([125, 128]);
        const active = () => container.querySelector('[aria-label="PRs"]');
        expect(active()?.textContent).toContain('PR #128');

        // A place read can lose the current PR before the separate branch history catches up.
        // Its last known state should not disappear from the sidebar while the chat still shows it.
        vi.spyOn(transport, 'getGitPullRequest').mockResolvedValueOnce({
            isRepository: true,
            access: 'ready',
            repo: model.facts.repo,
        });
        await act(async () => model.facts.pullRequest.refresh());
        await settle();
        expect(fact.visiblePullRequests.map(pr => pr.number)).toEqual([128]);
        expect(active()?.textContent).toContain('PR #128');
        expect(active()?.textContent).not.toContain('PR #125');
        expect(barsOf(active())).toEqual([]);
    });

    it('offers Generate PR in Sync when the branch moved past a completed pull request', async () => {
        await start({
            tweak: data => {
                noPullRequest(data);
                data.branchPullRequests = {
                    [CAR_RENTAL]: { [historyBranch]: [historyPr(125, 'merged', 'Previous release')] },
                };
            },
            gitWrites: { clean: true, remote: 'level' },
        });

        const previous = container.querySelector('[role="row"][aria-label^="Open PR 125 "]')!;
        expect(previous).not.toBeNull();
        expect(await generatePR()).toBeDefined();
    });

    it('keeps the last checked-out branch history when its worktree disappears', async () => {
        await start({
            tweak: data => {
                data.branchPullRequests = {
                    [CAR_RENTAL]: {
                        [historyBranch]: [historyPr(125, 'merged', 'Original branch release')],
                        'feature/switched': [
                            { ...historyPr(190, 'merged', 'New branch release'), head: 'feature/switched' },
                        ],
                    },
                };
            },
            gitWrites: { clean: true, remote: 'level' },
        });
        const place = { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId };
        const original = await transport.getGitStatus(FIXTURE_PROJECT_ID, place);
        if (!original.isRepository) throw new Error('Fixture is not a repository');
        const info = await transport.getProjectsInfo();
        let exists = true;
        vi.spyOn(transport, 'getProjectsInfo').mockImplementation(async projectId =>
            info
                .filter(project => !projectId || project.projectId === projectId)
                .map(project => ({
                    ...project,
                    workspaces: project.workspaces?.map(workspace =>
                        workspace.workspaceId === WORKTREE.workspaceId
                            ? { ...workspace, exists, branch: exists ? 'feature/switched' : undefined }
                            : workspace
                    ),
                }))
        );
        const readStatus = vi.spyOn(transport, 'getGitStatus').mockResolvedValue({
            ...original,
            head: { kind: 'branch', name: 'feature/switched', commit: 'f'.repeat(40) },
        });
        vi.spyOn(transport, 'getGitHead').mockImplementation(async () =>
            exists ? { branch: 'feature/switched' } : {}
        );

        await act(async () => {
            refreshFolderGit(FIXTURE_PROJECT_ID, WORKTREE.folderId);
            await model.facts.status.refresh();
        });
        await vi.waitFor(() =>
            expect(container.querySelector('[role="row"][aria-label^="Open PR 190 "]')).not.toBeNull()
        );
        expect(
            branchPullRequestsOf(transport).workspaceHistoryBranch(FIXTURE_PROJECT_ID, currentPlace.workspace!, {
                gone: true,
            })
        ).toBe('feature/switched');

        exists = false;
        readStatus.mockRejectedValue(new TransportError('The worktree is missing', 503));
        await act(async () => {
            refreshFolderGit(FIXTURE_PROJECT_ID, WORKTREE.folderId);
            await model.facts.status.refresh();
        });
        await settle();

        expect(container.querySelector('[role="row"][aria-label^="Open PR 190 "]')).not.toBeNull();
        expect(container.querySelector('[role="row"][aria-label^="Open PR 125 "]')).toBeNull();
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128 "]')).toBeNull();
        expect(syncButton()).toBeNull();
        expect(await generatePR()).toBeUndefined();
        expect(buttonOf('Archive PR #190')).toBeUndefined();
    });

    it('shows a pull request row with its title, number and a bar for each check', async () => {
        await start();

        const pr = container.querySelector('[role="row"][aria-label^="Open PR 128"]')!;
        expect(pr.textContent).toContain('Charge a weekend surcharge');
        expect(pr.textContent).toContain('PR #128');
        const commits = pr.querySelector<HTMLElement>('[data-pr-commits]');
        const status = pr.querySelector<HTMLElement>('span[data-state="open"]');
        expect(commits?.textContent).toBe('2');
        expect(commits?.getAttribute('aria-label')).toBe('2 commits');
        expect(commits!.compareDocumentPosition(status!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(pr.closest('[role="grid"]')?.getAttribute('data-size')).toBe('sm');
        expect(pr.querySelector('svg[data-state="open"]')).not.toBeNull();
        expect(pr.getAttribute('aria-label')).toContain('2 commits, 1 failed, 3 passed, 2 running');
        expect(barsOf(pr)).toEqual(['passed', 'passed', 'passed', 'failed', 'running', 'running', 'skipped']);
        expect(pr.hasAttribute('aria-haspopup')).toBe(false);
        expect(await generatePR()).toBeUndefined();
        expect(buttonOf('Publish first')).toBeUndefined();
    });

    it('shows a merged pull request without a failed bar', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { worktree: 'merged' };
            },
        });

        const pr = container.querySelector('[role="row"][aria-label^="Open PR 31"]')!;

        expect(pr.querySelector('svg[data-state="merged"]')).not.toBeNull();
        expect(pr.getAttribute('aria-label')).toContain('3 passed');
        expect(barsOf(pr)).toEqual(['passed', 'passed', 'passed']);
    });

    it('shows the checks of a draft while they run', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { worktree: 'draft' };
            },
        });

        const pr = container.querySelector('[role="row"][aria-label^="Open PR 54"]')!;

        expect(pr.textContent).toContain('PR #54');
        expect(pr.textContent).toContain('PR #543Draft');
        expect(pr.querySelector('[data-pr-commits]')?.textContent).toBe('3');
        expect(pr.querySelector('svg[data-state="draft"]')).not.toBeNull();
        expect(pr.getAttribute('aria-label')).toContain('Draft');
        expect(barsOf(pr)).toEqual(['running']);
    });

    it.each(['unpublished', 'ahead'] as const)('pushes committed work before generating a PR when %s', async state => {
        await start({ tweak: noPullRequest, gitWrites: state === 'ahead' ? { remote: 'ahead' } : {} });
        markPushVerified();
        const head = model.facts.status.value;
        if (!head?.isRepository || head.head.kind !== 'branch') throw new Error('Expected a branch');
        const original = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await original(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        const push = vi.spyOn(transport, 'pushGit');
        const commit = vi.spyOn(transport, 'commitGit');
        const pull = vi.spyOn(transport, 'pullGit');
        const sync = vi.spyOn(transport, 'syncGit');
        await pressRequest('Generate PR');
        await settle();
        expect(push).toHaveBeenCalledExactlyOnceWith(
            FIXTURE_PROJECT_ID,
            { folderId: WORKTREE.folderId, workspaceId: WORKTREE.workspaceId },
            { branch: head.head.name, commit: head.head.commit }
        );
        expect(commit).not.toHaveBeenCalled();
        expect(pull).not.toHaveBeenCalled();
        expect(sync).not.toHaveBeenCalled();
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128"]')).not.toBeNull();
    });

    it('refuses creation if the branch changes during the push and blocks competing actions', async () => {
        await start({ tweak: noPullRequest });
        markPushVerified();
        const originalInfo = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await originalInfo(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        const originalPush = transport.pushGit.bind(transport);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const push = vi.spyOn(transport, 'pushGit').mockImplementation(async (...args) => {
            const result = await originalPush(...args);
            await gate;
            return result;
        });
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await pressRequest('Generate PR');
        await settle();
        const sync = vi.spyOn(transport, 'syncGit');
        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe('Pushing origin');
        await press(syncButton());
        await openMenu();
        expect(isOff('Fetch origin')).toBe(true);
        expect(isOff('Merge from branch')).toBe(true);
        expect(isDisabled(await requestAction('Stop generating PR'))).toBe(false);
        expect(sync).not.toHaveBeenCalled();
        expect(push).toHaveBeenCalledTimes(1);
        const originalStatus = transport.getGitStatus.bind(transport);
        vi.spyOn(transport, 'getGitStatus').mockImplementation(async (...args) => {
            const current = await originalStatus(...args);
            return current.isRepository && current.head.kind === 'branch'
                ? { ...current, head: { ...current.head, name: 'other' } }
                : current;
        });
        await act(async () => release());
        await settle();
        expect(create).not.toHaveBeenCalled();
        expect(alert()).not.toBeNull();
    });

    it.each(['github', 'gitlab'] as const)('publishes before opening %s creation', async host => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = {
                    checkout: 'none',
                    worktree: host === 'gitlab' ? 'unsupported' : 'no_gh',
                };
                if (host === 'gitlab')
                    data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@gitlab.com:acme/app.git' };
            },
        });
        const info =
            host === 'gitlab'
                ? {
                      isRepository: true as const,
                      access: 'unsupported' as const,
                      repo: { host: 'gitlab.com', owner: 'acme', name: 'app' },
                      gitLabCreate: true as const,
                  }
                : {
                      isRepository: true as const,
                      access: 'no_gh' as const,
                      repo: { host: 'github.com', owner: 'acme', name: 'app' },
                      gitHubCreate: true as const,
                  };
        act(() =>
            runInAction(() => {
                model.facts.pullRequest.value = info;
            })
        );
        vi.spyOn(transport, 'getGitPullRequest').mockResolvedValue(info);
        const push = vi.spyOn(transport, 'pushGit');
        await pressRequest(host === 'gitlab' ? 'Open in GitLab' : 'Create PR on GitHub');
        await settle();
        expect(push).toHaveBeenCalledTimes(1);
        expect(opened).toEqual([
            host === 'gitlab'
                ? 'https://gitlab.com/acme/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=clowdy%2Fab12cd34&merge_request%5Btarget_branch%5D=main'
                : 'https://github.com/acme/app/compare/main...clowdy%2Fab12cd34?quick_pull=1',
        ]);
    });

    it('publishes before opening the form of Bitbucket, straight from the menu', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'none' };
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@ssh.bitbucket.org:acme/app.git' };
            },
        });
        const info = {
            isRepository: true as const,
            access: 'unsupported' as const,
            repo: { host: 'bitbucket.org', owner: 'acme', name: 'app' },
        };
        const answer = vi.spyOn(transport, 'getGitPullRequest').mockResolvedValue(info);
        const show = (value: typeof info & { siteCreate?: true }) =>
            act(() =>
                runInAction(() => {
                    model.facts.pullRequest.value = value;
                })
            );
        // Not before the daemon has said where a push goes.
        show(info);
        expect(await requestAction('Create PR on Bitbucket')).toBeUndefined();
        await press(dropdown());

        show({ ...info, siteCreate: true });
        answer.mockResolvedValue({ ...info, siteCreate: true });
        const push = vi.spyOn(transport, 'pushGit');
        await pressRequest('Create PR on Bitbucket');
        await settle();

        expect(push).toHaveBeenCalledTimes(1);
        expect(opened).toEqual(['https://bitbucket.org/acme/app/pull-requests/new?source=clowdy%2Fab12cd34&dest=main']);
    });

    it('does not open the browser after a push failure', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'no_gh' };
            },
        });
        const info = {
            isRepository: true as const,
            access: 'no_gh' as const,
            repo: { host: 'github.com', owner: 'acme', name: 'app' },
            gitHubCreate: true as const,
        };
        act(() =>
            runInAction(() => {
                model.facts.pullRequest.value = info;
            })
        );
        vi.spyOn(transport, 'getGitPullRequest').mockResolvedValue(info);
        vi.spyOn(transport, 'pushGit').mockRejectedValueOnce(new TransportError('Push rejected', 409, 'Fetch first'));
        await pressRequest('Create PR on GitHub');
        await settle();
        expect(opened).toEqual([]);
        expect(alert()?.textContent).toContain('Push rejected');
    });

    it('stops before pushing when the verified destination changes', async () => {
        await start({ tweak: noPullRequest });
        markPushVerified();
        const info = model.facts.pullRequest.value;
        if (!info?.isRepository || !info.repo) throw new Error('Expected a repository');
        vi.spyOn(transport, 'getGitPullRequest').mockResolvedValue({
            ...info,
            repo: { ...info.repo, name: 'other' },
            gitHubCreate: true,
        });
        const push = vi.spyOn(transport, 'pushGit');
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await pressRequest('Generate PR');
        await settle();
        expect(push).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(alert()).not.toBeNull();
    });

    it('stops and reports a rejected push', async () => {
        await start({ tweak: noPullRequest });
        markPushVerified();
        const original = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await original(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        vi.spyOn(transport, 'pushGit').mockRejectedValueOnce(new TransportError('Push rejected', 409, 'Fetch first'));
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await pressRequest('Generate PR');
        await settle();
        expect(create).not.toHaveBeenCalled();
        expect(alert()?.textContent).toContain('Push rejected');
        expect(alert()?.textContent).toContain('Fetch first');
    });

    it('stops before pushing when a pull request already exists', async () => {
        await start({ tweak: noPullRequest });
        markPushVerified();
        const original = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await original(...args);
            if (!info.isRepository) return info;
            return {
                ...info,
                gitHubCreate: true as const,
                pullRequest: {
                    number: 9,
                    title: 'Already open',
                    url: 'https://github.com/acme/car-rental/pull/9',
                    state: 'open' as const,
                    base: 'main',
                    head: historyBranch,
                    headCommit: 'b7'.padEnd(40, '4'),
                    updatedAt: Date.UTC(2026, 10, 22, 9, 30),
                    checks: { state: 'pending' as const, passing: 0, failing: 0, pending: 0, skipped: 0 },
                },
            };
        });
        const push = vi.spyOn(transport, 'pushGit');
        const create = vi.spyOn(transport, 'createGitPullRequest');
        await pressRequest('Generate PR');
        await settle();
        expect(push).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(opened).toEqual([]);
        expect(container.querySelector('[role="row"][aria-label^="Open PR 9"]')).not.toBeNull();
    });

    it('creates a PR for a branch that is level with its upstream, or only behind it', async () => {
        await start({ tweak: noPullRequest, gitWrites: { remote: 'behind' } });
        await pressRequest('Generate PR');

        expect(opened).toEqual([]);
        await settle();
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128"]')).not.toBeNull();
    });

    it('hides Create PR when a branch diverged from origin', async () => {
        await start({ tweak: noPullRequest, gitWrites: { remote: 'diverged' } });

        expect(await generatePR()).toBeUndefined();
    });

    it('hides Create PR on the base branch', async () => {
        await start({ tweak: noPullRequest, key: CHECKOUT });

        expect(await generatePR()).toBeUndefined();
        expect(await requestAction('Create PR on GitHub')).toBeUndefined();
    });

    it('hides GitHub and GitLab creation when no commits are ahead of the base', async () => {
        await start({ tweak: noPullRequest, gitWrites: { clean: true, remote: 'level' } });
        act(() =>
            runInAction(() => {
                const status = model.facts.status.value;
                const info = model.facts.pullRequest.value;
                if (!status?.isRepository || status.base.state !== 'ready' || !info?.isRepository)
                    throw new Error('Expected a repository and comparison');
                model.facts.status.value = { ...status, base: { ...status.base, ahead: 0 } };
                model.facts.pullRequest.value = { ...info, gitHubCreate: true };
            })
        );
        expect(await generatePR()).toBeUndefined();
        expect(await requestAction('Create PR on GitHub')).toBeUndefined();
        act(() =>
            runInAction(() => {
                const info = model.facts.pullRequest.value;
                if (!info?.isRepository || !info.repo) throw new Error('Expected a repository');
                model.facts.pullRequest.value = {
                    ...info,
                    access: 'unsupported',
                    repo: { ...info.repo, host: 'gitlab.com' },
                    gitLabCreate: true,
                };
            })
        );
        expect(await requestAction('Open in GitLab')).toBeUndefined();
    });

    it('supports an authenticated enterprise host and reports missing authentication', async () => {
        await start({
            tweak: data => {
                noPullRequest(data);
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@ghe.example.com:team/service.git' };
            },
            gitWrites: { remote: 'behind' },
        });

        await pressRequest('Generate PR');
        expect(opened).toEqual([]);
        await settle();
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128"]')).not.toBeNull();

        act(() => root.unmount());
        stop();
        store.dispose();
        root = createRoot(container);
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'not_signed_in' };
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@git.example.com:acme/app.git' };
            },
            gitWrites: { remote: 'behind' },
        });

        expect(await generatePR()).toBeUndefined();
        expect(buttonOf('Publish first')).toBeUndefined();
        expect(container.textContent).not.toContain('GitHub PRs');
        expect(container.textContent).not.toContain('PRs unavailable');
        await press(dropdown());
        await press(
            container.querySelector<HTMLButtonElement>('button[aria-label^="Current branch: clowdy/ab12cd34"]')!
        );
        await vi.waitFor(() =>
            expect(
                document.querySelector(
                    '[role="option"][data-key="clowdy/ab12cd34"] button[aria-label="Branch actions"]'
                )
            ).toBeTruthy()
        );
        await press(
            document.querySelector('[role="option"][data-key="clowdy/ab12cd34"] button[aria-label="Branch actions"]')!
        );
        await settle();
        await press(document.querySelector('[role="menuitem"][data-key="open-repo"]')!);
        expect(opened).toEqual(['https://git.example.com/acme/app']);
    });

    it('does not publish an enterprise branch from Generate', async () => {
        await start({
            tweak: data => {
                noPullRequest(data);
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@ghe.example.com:team/service.git' };
            },
            gitWrites: { remote: 'ahead' },
        });
        const push = vi.spyOn(transport, 'pushGit');
        const create = vi.spyOn(transport, 'createGitPullRequest');
        expect(isDisabled(await generatePR())).toBe(true);
        expect((await generatePR())?.textContent).toContain(m.desktop_git_pull_request_push_first());
        await pressRequest('Generate PR');
        await settle();
        expect(push).not.toHaveBeenCalled();
        expect(create).not.toHaveBeenCalled();
        expect(opened).toEqual([]);
    });

    it('pushes a verified enterprise branch and does not open a browser form', async () => {
        await start({
            tweak: data => {
                noPullRequest(data);
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@ghe.example.com:team/service.git' };
            },
        });
        markPushVerified();
        const original = transport.getGitPullRequest.bind(transport);
        vi.spyOn(transport, 'getGitPullRequest').mockImplementation(async (...args) => {
            const info = await original(...args);
            return info.isRepository ? { ...info, gitHubCreate: true } : info;
        });
        const push = vi.spyOn(transport, 'pushGit');
        const create = vi.spyOn(transport, 'createGitPullRequest');

        expect(await requestAction('Create PR on GitHub')).toBeUndefined();
        expect(await requestAction('Open in GitLab')).toBeUndefined();
        expect(isDisabled(await generatePR())).toBe(false);
        await pressRequest('Generate PR');
        await settle();
        expect(push).toHaveBeenCalledTimes(1);
        expect(create).toHaveBeenCalledTimes(1);
        expect(opened).toEqual([]);
    });

    it.each(['no_gh', 'not_signed_in'] as const)('offers setup on GitHub when access is %s', async access => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: access };
            },
        });
        expect(buttonOf('Set up GitHub')).toBeDefined();
        expect(buttonOf('Recheck GitHub')).toBeDefined();

        act(() =>
            runInAction(() => {
                model.facts.status.value = undefined;
            })
        );
        expect(syncButton()).toBeNull();
        expect(buttonOf('Set up GitHub')).toBeDefined();
        expect(buttonOf('Recheck GitHub')).toBeDefined();
    });

    it('opens Settings > Source control for the setup, and leaves an unfinished new-chat draft and the chats alone', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'no_gh' };
            },
        });
        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        const doc = plainTextToDoc('An unfinished message');
        act(() => {
            ui.openDraft();
            ui.newChatDrafts.updateDoc(ui.draftId!, doc);
        });
        const draftId = ui.draftId!;
        const command = vi.spyOn(store.transport, 'command');
        await press(buttonOf('Set up GitHub')!);
        expect(store.ui.settingsOpen).toBe(true);
        expect(store.ui.settingsPage).toBe('source-control');
        expect(command).not.toHaveBeenCalled();
        expect(ui.newChatDrafts.get(draftId)?.doc).toEqual(doc);
    });

    it.each(['gitlab.com', 'git.example.com'] as const)('does not offer GitHub setup for %s', async host => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'no_gh' };
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: `git@${host}:acme/app.git` };
            },
        });
        expect(buttonOf('Set up GitHub')).toBeUndefined();
    });

    it('opens GitLab creation for the published branch without starting GitHub creation', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'unsupported' };
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@gitlab.com:acme/app.git' };
            },
            gitWrites: { remote: 'behind' },
        });
        const create = vi.spyOn(transport, 'createGitPullRequest');
        expect(container.textContent).not.toContain('merge request status is unavailable');
        await press(
            container.querySelector<HTMLButtonElement>('button[aria-label^="Current branch: clowdy/ab12cd34"]')!
        );
        await vi.waitFor(() =>
            expect(
                document.querySelector(
                    '[role="option"][data-key="clowdy/ab12cd34"] button[aria-label="Branch actions"]'
                )
            ).toBeTruthy()
        );
        await press(
            document.querySelector('[role="option"][data-key="clowdy/ab12cd34"] button[aria-label="Branch actions"]')!
        );
        await settle();
        const openGitLab = document.querySelector('[role="menuitem"][data-key="open-repo"]')!;
        expect(openGitLab.textContent).toContain('Open on GitLab');
        await press(openGitLab);
        expect(opened).toEqual(['https://gitlab.com/acme/app']);
        opened = [];
        act(() =>
            runInAction(() => {
                model.facts.pullRequest.value = {
                    isRepository: true,
                    access: 'unsupported',
                    repo: { host: 'gitlab.com', owner: 'acme', name: 'app' },
                    gitLabCreate: true,
                };
            })
        );
        vi.spyOn(transport, 'getGitPullRequest').mockResolvedValue(model.facts.pullRequest.value!);
        await pressRequest('Open in GitLab');
        await settle();
        expect(opened).toEqual([
            'https://gitlab.com/acme/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=clowdy%2Fab12cd34&merge_request%5Btarget_branch%5D=main',
        ]);
        expect(create).not.toHaveBeenCalled();
        expect(syncButton()).toBeDefined();
    });

    it.each(['no_gh', 'not_signed_in', 'ready'] as const)(
        'opens GitHub creation without an agent when access is %s',
        async access => {
            await start({
                tweak: data => {
                    data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'no_gh' };
                },
                gitWrites: { remote: 'behind' },
            });
            const create = vi.spyOn(transport, 'createGitPullRequest');
            act(() =>
                runInAction(() => {
                    model.facts.pullRequest.value = {
                        isRepository: true,
                        access,
                        repo: { host: 'github.com', owner: 'acme', name: 'app' },
                        gitHubCreate: true,
                    };
                })
            );
            vi.spyOn(transport, 'getGitPullRequest').mockResolvedValue(model.facts.pullRequest.value!);
            await pressRequest('Create PR on GitHub');
            await settle();
            expect(opened).toEqual(['https://github.com/acme/app/compare/main...clowdy%2Fab12cd34?quick_pull=1']);
            expect(create).not.toHaveBeenCalled();
            if (access === 'ready') expect(await generatePR()).toBeDefined();
        }
    );

    it('hides browser creation when an open pull request is known', async () => {
        await start({ gitWrites: { remote: 'behind' } });
        act(() =>
            runInAction(() => {
                const current = model.facts.pullRequest.value;
                if (!current?.isRepository) throw new Error('Expected a repository');
                model.facts.pullRequest.value = { ...current, gitHubCreate: true };
            })
        );
        expect(container.querySelector('[role="row"][aria-label^="Open PR 128"]')).not.toBeNull();
        expect(await requestAction('Create PR on GitHub')).toBeUndefined();
    });

    it('disables browser creation while facts are stale', async () => {
        await start({ tweak: noPullRequest, gitWrites: { remote: 'behind' } });
        act(() =>
            runInAction(() => {
                model.facts.pullRequest.value = {
                    isRepository: true,
                    access: 'ready',
                    repo: { host: 'github.com', owner: 'acme', name: 'app' },
                    gitHubCreate: true,
                };
                model.facts.status.stale = true;
            })
        );
        expect(isDisabled(await requestAction('Create PR on GitHub'))).toBe(true);
        expect(opened).toEqual([]);
    });

    it('does not offer GitHub creation without a verified push destination', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'no_gh' };
            },
            gitWrites: { remote: 'behind' },
        });
        expect(await requestAction('Create PR on GitHub')).toBeUndefined();
    });

    it('does not offer creation for an unidentified host', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'unknown_host' };
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@git.example.com:acme/app.git' };
            },
            gitWrites: { remote: 'behind' },
        });
        expect(await generatePR()).toBeUndefined();
        expect(await requestAction('Open in GitLab')).toBeUndefined();
        expect(syncButton()).toBeDefined();
    });

    it('does not offer GitLab creation when the push destination was not verified', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'unsupported' };
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: 'git@gitlab.com:acme/app.git' };
            },
            gitWrites: { remote: 'behind' },
        });
        expect(await requestAction('Open in GitLab')).toBeUndefined();
        expect(syncButton()).toBeDefined();
    });

    it('does not offer creation when gh is missing', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'no_gh' };
            },
            gitWrites: { clean: true, remote: 'level' },
        });

        expect(await generatePR()).toBeUndefined();
    });

    it('is not drawn for a folder with no remote', async () => {
        await start({
            tweak: data => {
                noPullRequest(data);
                delete data.git[CAR_RENTAL]!.remoteUrl;
            },
        });

        expect(await generatePR()).toBeUndefined();
        expect(buttonOf('Publish first')).toBeUndefined();
    });
});

describe('merge requests of a repository on GitLab', () => {
    const SELF = 'gitlab.acme.dev';
    /** The worktree's `origin` is on the fixture's self-managed GitLab host, and the daemon answers `script` for its branch. */
    const onGitLab = (script: 'none' | 'open' | 'no_gh' | 'not_signed_in') => (data: FixtureData) => {
        data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: script };
        data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: `git@${SELF}:acme/car-rental.git` };
    };

    it('offers Generate MR with a direct action that opens the GitLab form', async () => {
        await start({ tweak: onGitLab('none'), gitWrites: { clean: true, remote: 'level' } });
        const create = vi.spyOn(transport, 'createGitPullRequest');

        expect(await generatePR()).toBeUndefined();
        expect(await requestAction('Generate MR')).toBeDefined();
        await press(dropdown());

        await press(
            container.querySelector<HTMLButtonElement>('button[aria-label^="Current branch: clowdy/ab12cd34"]')!
        );
        await vi.waitFor(() =>
            expect(
                document.querySelector(
                    '[role="option"][data-key="clowdy/ab12cd34"] button[aria-label="Branch actions"]'
                )
            ).toBeTruthy()
        );
        await press(
            document.querySelector('[role="option"][data-key="clowdy/ab12cd34"] button[aria-label="Branch actions"]')!
        );
        await settle();
        const openGitLab = document.querySelector('[role="menuitem"][data-key="open-repo"]')!;
        expect(openGitLab.textContent).toContain('Open on GitLab');
        await press(openGitLab);
        expect(opened).toEqual([`https://${SELF}/acme/car-rental`]);
        opened = [];

        await pressRequest('Open in GitLab');
        await settle();

        expect(opened).toEqual([
            `https://${SELF}/acme/car-rental/-/merge_requests/new?merge_request%5Bsource_branch%5D=clowdy%2Fab12cd34&merge_request%5Btarget_branch%5D=main`,
        ]);
        expect(create).not.toHaveBeenCalled();
    });

    it('creates the merge request through the primary action for a protected GitLab base', async () => {
        await start({ tweak: onGitLab('none'), gitWrites: { clean: true, remote: 'level' } });
        setComparisonBranch({ name: 'main', local: false, protection: 'protected' }, 2);
        const create = vi.spyOn(transport, 'createGitPullRequest');
        const success = vi.spyOn(toast, 'success').mockReturnValue('');

        await settle();
        expect(syncCopy()).toBe('Generate MR2 commits → main');
        await press(syncButton());
        await settle();
        await settle();

        expect(create).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            expect.anything(),
            expect.objectContaining({
                branch: 'clowdy/ab12cd34',
                base: expect.objectContaining({ name: 'origin/main' }),
            }),
            expect.any(AbortSignal)
        );
        expect(success).toHaveBeenCalledOnce();
        const confirmation = success.mock.calls[0]?.[0];
        expect(confirmation?.message).toBe('MR !128 created');
        expect(confirmation?.press?.label).toBe('Open MR !128');
        confirmation?.press?.onPress();
        expect(opened).toEqual([`https://${SELF}/acme/car-rental/-/merge_requests/128`]);
    });

    it('names the merge request of the branch as GitLab does', async () => {
        await start({ tweak: onGitLab('open') });

        const row = container.querySelector('[aria-label^="Open merge request 128 on GitLab"]');

        expect(row).not.toBeNull();
        expect(row!.textContent).toContain('MR !128');
        expect(container.querySelector('[aria-label="Merge requests"]')).not.toBeNull();
    });

    it.each([
        ['no_gh', 'GitLab CLI is not installed'],
        ['not_signed_in', `Not signed in to ${SELF}`],
    ] as const)('asks to set up GitLab when access is %s, and keeps the browser form', async (script, words) => {
        await start({ tweak: onGitLab(script), gitWrites: { clean: true, remote: 'level' } });
        const create = vi.spyOn(transport, 'createGitPullRequest');

        expect(container.querySelector('[aria-label="GitLab CLI setup"]')?.textContent).toContain(words);
        expect(buttonOf('Set up GitLab')).toBeDefined();
        expect(buttonOf('Recheck GitLab')).toBeDefined();
        expect(buttonOf('Set up GitHub')).toBeUndefined();
        expect(await requestAction('Generate MR')).toBeUndefined();

        await pressRequest('Open in GitLab');
        await settle();

        expect(opened).toEqual([
            `https://${SELF}/acme/car-rental/-/merge_requests/new?merge_request%5Bsource_branch%5D=clowdy%2Fab12cd34&merge_request%5Btarget_branch%5D=main`,
        ]);
        expect(create).not.toHaveBeenCalled();
    });
});

describe('publishing a repository from the sync button', () => {
    const dialog = () => document.querySelector<HTMLElement>('[data-modal-window][role="dialog"]');
    const heading = () => dialog()?.querySelector('h2')?.textContent;
    const buttons = () => [...(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const buttonIn = (name: string) => buttons().find(candidate => candidate.textContent?.trim() === name);
    const publish = () => buttonIn('Publish Repository')!;
    const cancel = () => buttonIn('Cancel')!;
    const closeButton = () => dialog()?.querySelector<HTMLButtonElement>('button[aria-label="Close"]');
    /** The text field the label names. */
    const input = (name: string) => {
        const label = [...dialog()!.querySelectorAll('label')].find(candidate => candidate.textContent === name);

        return document.getElementById(label!.htmlFor) as HTMLInputElement;
    };
    const checkbox = () => dialog()!.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    /** The select the label names: the destination choice comes first, so the order alone does not tell them apart. */
    const selectNamed = (label: string) =>
        [...dialog()!.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]')].find(candidate =>
            (candidate.getAttribute('aria-labelledby') ?? '')
                .split(' ')
                .some(id => document.getElementById(id)?.getAttribute('aria-label') === label)
        ) ?? null;
    const select = () => selectNamed('Organization');
    const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const failure = () => dialog()?.querySelector('[role="alert"]:not([data-slot="error"])');
    const hint = () => dialog()?.querySelector('[data-slot="error"]')?.textContent;
    const fill = (field: HTMLInputElement, value: string) =>
        act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
    const open = async (gitWrites: FixtureGitWritesOptions = {}, key: GitPlaceKey = CHECKOUT) => {
        await start({ gitWrites: { remote: 'no_origin', ...gitWrites }, key });
        await press(syncButton());
        await settle();
        await settle();
    };

    it('opens "Publish Repository" from the button, with GitHub Desktop’s fields filled in', async () => {
        await open();

        expect(heading()).toBe('Publish Repository');
        expect(input('Account').value).toBe('@dev - GitHub.com');
        expect(input('Account').readOnly).toBe(true);
        expect(input('Name').value).toBe('car-rental');
        expect(input('Description').value).toBe('');
        expect(checkbox().checked).toBe(true);
        expect(dialog()!.textContent).toContain('Keep this code private');
        expect(select()?.textContent).toContain('None');
        expect(buttons().map(candidate => candidate.textContent?.trim())).toEqual(
            expect.arrayContaining(['Cancel', 'Publish Repository'])
        );
        expect(publish().disabled).toBe(false);
        expect(publish().type).toBe('submit');
    });

    it('offers None first, then the account’s organizations', async () => {
        await open();
        await press(select()!);
        await settle();

        expect(options().map(candidate => candidate.textContent?.trim())).toEqual(['None', 'acme', 'reforma']);
    });

    it('names the organization choice by its label, not only by the value it shows', async () => {
        await open();

        const names = (select()!.getAttribute('aria-labelledby') ?? '')
            .split(' ')
            .map(id => document.getElementById(id))
            .map(element => element?.getAttribute('aria-label') ?? element?.textContent);

        expect(names).toContain('Organization');
    });

    it('closes on Cancel without asking the daemon to publish', async () => {
        await open();
        const publishGit = vi.spyOn(transport, 'publishGit');

        await press(cancel());
        await settle();

        expect(dialog()).toBeNull();
        expect(publishGit).not.toHaveBeenCalled();
        expect(syncKind()).toBe('publish_repository');
    });

    it('holds the button while a name is empty or one GitHub would not take, and says why', async () => {
        await open();

        for (const [name, words] of [
            ['', 'Enter a name'],
            ['   ', 'Enter a name'],
            ['car rental', 'Use letters, digits, dots, dashes and underscores'],
            ['car/rental', 'Use letters, digits, dots, dashes and underscores'],
            ['..', 'Use a name other than . or ..'],
        ] as const) {
            await fill(input('Name'), name);
            expect(publish().disabled).toBe(true);
            expect(hint()).toBe(words);
        }

        await fill(input('Name'), 'car-rental.v2');
        expect(publish().disabled).toBe(false);
        expect(hint()).toBeUndefined();
    });

    it('limits the name to 100 characters and the description to 350', async () => {
        await open();

        expect(input('Name').maxLength).toBe(100);
        expect(input('Description').maxLength).toBe(350);
    });

    it('publishes with what was typed, closes without a toast and shows the normal sync state', async () => {
        await open();
        const success = vi.spyOn(toast, 'success');
        const error = vi.spyOn(toast, 'error');
        const publishGit = vi.spyOn(transport, 'publishGit');

        await fill(input('Name'), 'rental-site');
        await fill(input('Description'), 'Booking for cars');
        await press(checkbox());
        await press(select()!);
        await settle();
        await press(options().find(candidate => candidate.textContent?.trim() === 'acme')!);
        await settle();
        await press(publish());
        await settle();
        await settle();

        expect(publishGit).toHaveBeenCalledTimes(1);
        expect(publishGit).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            {
                name: 'rental-site',
                description: 'Booking for cars',
                private: false,
                organization: 'acme',
            }
        );
        expect(dialog()).toBeNull();
        expect(success).not.toHaveBeenCalled();
        expect(error).not.toHaveBeenCalled();
        // The place's facts were read again: the repository has an origin and the branch is on it.
        expect(syncKind()).toBe('fetch');
        expect(syncCopy()).toContain('Fetch origin');
    });

    it('sends only what was filled in: the folder’s name, private, no description and no organization', async () => {
        await open();
        const publishGit = vi.spyOn(transport, 'publishGit');

        await press(publish());
        await settle();
        await settle();

        expect(publishGit.mock.calls[0]?.[2]).toEqual({ name: 'car-rental', private: true });
        expect(dialog()).toBeNull();
    });

    it('publishes the repository of a worktree, so every place of the folder then has an origin', async () => {
        await open({}, WORKTREE);
        await press(publish());
        await settle();
        await settle();

        expect(dialog()).toBeNull();
        expect(syncKind()).not.toBe('publish_repository');
        const checkout = await transport.getGitStatus(FIXTURE_PROJECT_ID, { folderId: CHECKOUT.folderId });
        expect(checkout).toMatchObject({ origin: true });
    });

    it('keeps the dialog, its fields and Cancel held while the daemon works, and cannot be dismissed', async () => {
        await open({ publish: 'slow' });
        const reply = Promise.withResolvers<Awaited<ReturnType<typeof transport.publishGit>>>();
        vi.spyOn(transport, 'publishGit').mockReturnValue(reply.promise);

        await press(publish());
        await settle();

        expect(publish().hasAttribute('data-pending')).toBe(true);
        expect(input('Name').disabled).toBe(true);
        expect(input('Description').disabled).toBe(true);
        expect(checkbox().disabled).toBe(true);
        expect(select()?.disabled).toBe(true);
        expect(cancel().disabled).toBe(true);
        // Escape and the close button wait for the answer: the repository may be half made.
        await act(async () => {
            dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        await press(closeButton()!);
        await settle();
        expect(dialog()).not.toBeNull();

        await act(async () => reply.resolve({ url: 'https://github.com/dev/car-rental', remote: '', branch: 'main' }));
        await settle();
        expect(dialog()).toBeNull();
    });

    it('asks once when the button is pressed twice', async () => {
        await open();
        const reply = Promise.withResolvers<Awaited<ReturnType<typeof transport.publishGit>>>();
        const publishGit = vi.spyOn(transport, 'publishGit').mockReturnValue(reply.promise);

        await press(publish());
        await press(publish());
        await settle();

        expect(publishGit).toHaveBeenCalledTimes(1);
        await act(async () => reply.resolve({ url: 'https://github.com/dev/car-rental', remote: '', branch: 'main' }));
        await settle();
    });

    it('shows the daemon’s reason under the form when the name is taken, keeping what was typed', async () => {
        await open({ publish: 'taken' });
        await fill(input('Description'), 'Booking for cars');
        await press(publish());
        await settle();
        await settle();

        expect(dialog()).not.toBeNull();
        expect(failure()?.textContent).toContain('A repository named car-rental already exists');
        expect(input('Name').value).toBe('car-rental');
        expect(input('Description').value).toBe('Booking for cars');
        expect(publish().disabled).toBe(false);
        expect(publish().hasAttribute('data-pending')).toBe(false);
        expect(input('Name').disabled).toBe(false);
        expect(cancel().disabled).toBe(false);
        expect(closeButton()).not.toBeNull();
        // Nothing was made: the sidebar still offers the same button.
        expect(syncKind()).toBe('publish_repository');

        // Another name goes through, and the reason leaves with the edit.
        await fill(input('Name'), 'car-rental-site');
        expect(failure()).toBeNull();
        await press(publish());
        await settle();
        await settle();

        expect(dialog()).toBeNull();
        expect(syncKind()).toBe('fetch');
    });

    it('says so when the repository was made and the push failed, and offers Publish branch behind the dialog', async () => {
        await open({ publish: 'failed' });
        await press(publish());
        await settle();
        await settle();

        expect(dialog()).not.toBeNull();
        expect(failure()?.textContent).toContain('Created dev/car-rental on GitHub, but publishing the branch failed');
        expect(failure()?.textContent).toContain('Use Publish branch in the sidebar to send this branch to it');
        // `origin` is set, so another Publish Repository could only be refused: it is held, and the sidebar read the facts again.
        expect(publish().disabled).toBe(true);
        expect(cancel().disabled).toBe(false);
        expect(syncKind()).toBe('publish');
        expect(syncCopy()).toContain('Publish branch');

        // A new name does not undo the repository that was made.
        await fill(input('Name'), 'car-rental-site');
        expect(failure()?.textContent).toContain('Created dev/car-rental on GitHub');
        expect(publish().disabled).toBe(true);

        await press(cancel());
        await settle();
        expect(dialog()).toBeNull();
    });

    it('does not send the person to Publish branch when the repository was made and not connected as origin', async () => {
        await open();
        vi.spyOn(transport, 'publishGit').mockRejectedValue(
            new TransportError(
                'Created dev/car-rental on GitHub (https://github.com/dev/car-rental.git), but adding it as origin failed: git could not add the remote',
                409
            )
        );
        await press(publish());
        await settle();
        await settle();

        expect(failure()?.textContent).toContain(
            'Created dev/car-rental on GitHub (https://github.com/dev/car-rental.git)'
        );
        expect(failure()?.textContent).not.toContain('Publish branch');
        // The repository is on GitHub all the same: publishing again could only be refused as taken.
        expect(publish().disabled).toBe(true);
    });

    it('shows a daemon refusal of another kind inline too, with its hint', async () => {
        await open();
        vi.spyOn(transport, 'publishGit').mockRejectedValue(
            new TransportError('The repository already has an origin', 409, 'Reload the sidebar')
        );
        await press(publish());
        await settle();
        await settle();

        expect(failure()?.textContent).toContain('The repository already has an origin');
        expect(failure()?.textContent).toContain('Reload the sidebar');
        expect(publish().disabled).toBe(false);
    });

    it('shows a quiet line while the account is read, and the fields after', async () => {
        await open({ github: 'slow' });

        expect(dialog()!.querySelector('[role="status"]')?.textContent).toBe('Loading your GitHub account…');
        expect(dialog()!.querySelector('input')).toBeNull();
        expect(publish().disabled).toBe(true);

        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 2600));
        });
        await settle();

        expect(dialog()!.querySelector('[role="status"]')).toBeNull();
        expect(input('Name').value).toBe('car-rental');
        expect(publish().disabled).toBe(false);
    });

    it('says GitHub CLI is not installed, leaving Cancel and a held button', async () => {
        await open({ github: 'no_gh' });

        expect(dialog()!.textContent).toContain('GitHub CLI is not installed');
        expect(dialog()!.textContent).toContain('Install it in Settings, then publish');
        expect(dialog()!.querySelector('input')).toBeNull();
        expect(publish().disabled).toBe(true);
        expect(cancel().disabled).toBe(false);
    });

    it('opens Settings > Source control from the dialog, closing it first so Settings is not under it', async () => {
        await open({ github: 'no_gh' });
        const settings = [...dialog()!.querySelectorAll('button')].find(
            candidate => candidate.textContent === 'Open Settings'
        )!;

        await press(settings);
        await settle();

        expect(dialog()).toBeNull();
        expect(store.ui.settingsOpen).toBe(true);
        expect(store.ui.settingsPage).toBe('source-control');
    });

    it('says GitHub CLI is not signed in, leaving Cancel and a held button', async () => {
        await open({ github: 'not_signed_in' });

        expect(dialog()!.textContent).toContain('GitHub CLI is not signed in');
        expect(dialog()!.textContent).toContain('Sign in in Settings, then publish');
        expect(dialog()!.querySelector('input')).toBeNull();
        expect(publish().disabled).toBe(true);
        expect(cancel().disabled).toBe(false);
    });

    it('says the account could not be read, and reads it again on Try again', async () => {
        await open({ github: 'failed' });

        expect(dialog()!.textContent).toContain("Couldn't read your GitHub account");
        expect(dialog()!.textContent).toContain('GitHub CLI did not answer in time');
        expect(publish().disabled).toBe(true);
        const read = vi.spyOn(transport, 'getGitHubAccount').mockResolvedValue({
            state: 'ready',
            host: 'github.com',
            login: 'dev',
            organizations: [],
        });

        await press(buttonIn('Try again')!);
        await settle();

        expect(read).toHaveBeenCalledTimes(1);
        expect(input('Name').value).toBe('car-rental');
        expect(publish().disabled).toBe(false);
        // An account with no organization has nothing to choose there.
        expect(select()).toBeNull();
    });

    it('is held while a pull request is being created, as the other actions are', async () => {
        await start({ gitWrites: { remote: 'no_origin' }, key: CHECKOUT });
        act(() =>
            runInAction(() => {
                model.facts.creatingPullRequest = true;
            })
        );

        expect(syncButton().hasAttribute('data-pending')).toBe(true);
        expect(syncCopy()).toBe('Creating PR');
        await press(syncButton());
        await settle();
        expect(dialog()).toBeNull();
    });

    it('does not open a second dialog for a second press', async () => {
        await open();
        await press(syncButton());
        await settle();

        expect(document.querySelectorAll('[data-modal-window][role="dialog"]')).toHaveLength(1);
    });
});

describe('publishing a repository to GitLab', () => {
    const dialog = () => document.querySelector<HTMLElement>('[data-modal-window][role="dialog"]');
    const buttons = () => [...(dialog()?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
    const buttonIn = (name: string) => buttons().find(candidate => candidate.textContent?.trim() === name);
    const input = (name: string) => {
        const label = [...dialog()!.querySelectorAll('label')].find(candidate => candidate.textContent === name);

        return document.getElementById(label!.htmlFor) as HTMLInputElement;
    };
    const selects = () => [...dialog()!.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]')];
    const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const choose = async (trigger: HTMLButtonElement, option: string) => {
        await press(trigger);
        await settle();
        await press(options().find(candidate => candidate.textContent?.trim() === option)!);
        await settle();
        await settle();
    };
    const open = async (setup?: () => void) => {
        await start({ gitWrites: { remote: 'no_origin' }, key: CHECKOUT });
        setup?.();
        await press(syncButton());
        await settle();
        await settle();
    };

    it('offers GitHub, then each signed-in GitLab host, and keeps GitHub as the default', async () => {
        await open();

        expect(input('Account').value).toBe('@dev - GitHub.com');
        await press(selects()[0]!);
        await settle();
        expect(options().map(candidate => candidate.textContent?.trim())).toEqual([
            'GitHub',
            'GitLab.com',
            'gitlab.acme.dev',
        ]);
    });

    it('shows no destination choice when no GitLab host is signed in', async () => {
        await open(() => {
            vi.spyOn(transport, 'getGitLabSetup').mockResolvedValue({
                glab: { id: 'glab', name: 'GitLab CLI', installed: true, installGuide: '' },
                hosts: [
                    {
                        host: 'gitlab.com',
                        builtIn: true,
                        signInMethod: 'device',
                        signIn: { status: 'signed-out', checkedAt: 0 },
                    },
                ],
            });
        });

        expect(dialog()!.textContent).not.toContain('Destination');
        expect(selects().map(candidate => candidate.textContent)).toEqual(['None']);
    });

    it('leaves GitHub usable when the GitLab read fails', async () => {
        await open(() => {
            vi.spyOn(transport, 'getGitLabSetup').mockRejectedValue(new Error('GitLab CLI did not answer in time'));
        });

        expect(dialog()!.textContent).not.toContain('Destination');
        expect(buttonIn('Publish Repository')!.disabled).toBe(false);
    });

    it('shows the GitLab account and its groups, and publishes to the chosen group', async () => {
        await open();
        const publishGit = vi.spyOn(transport, 'publishGit');

        await choose(selects()[0]!, 'GitLab.com');

        expect(input('Account').value).toBe('@dev - GitLab.com');
        expect(dialog()!.textContent).toContain('Group');
        expect(dialog()!.textContent).not.toContain('Organization');

        const group = selects()[1]!;

        await press(group);
        await settle();
        expect(options().map(candidate => candidate.textContent?.trim())).toEqual(['None', 'acme', 'acme/platform']);
        await press(options().find(candidate => candidate.textContent?.trim() === 'acme/platform')!);
        await settle();
        await press(buttonIn('Publish Repository')!);
        await settle();
        await settle();

        expect(publishGit).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            { name: 'car-rental', private: true, provider: 'gitlab', host: 'gitlab.com', namespace: 'acme/platform' }
        );
        expect(dialog()).toBeNull();
    });

    it('sends no namespace for the personal namespace and names a self-managed host by its hostname', async () => {
        await open();
        const publishGit = vi.spyOn(transport, 'publishGit');

        await choose(selects()[0]!, 'gitlab.acme.dev');

        expect(input('Account').value).toBe('@dana - gitlab.acme.dev');
        await press(buttonIn('Publish Repository')!);
        await settle();
        await settle();

        expect(publishGit).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            { folderId: 'fld_car_rental' },
            { name: 'car-rental', private: true, provider: 'gitlab', host: 'gitlab.acme.dev' }
        );
    });

    it('says GitLab CLI is not signed in on the host, and reads the account again on Try again', async () => {
        await open();
        vi.spyOn(transport, 'getGitLabAccount').mockResolvedValueOnce({ state: 'not_signed_in', host: 'gitlab.com' });
        await choose(selects()[0]!, 'GitLab.com');

        expect(dialog()!.textContent).toContain('GitLab CLI is not signed in to GitLab.com');
        expect(buttonIn('Open Settings')).toBeDefined();
        expect(buttonIn('Publish Repository')!.disabled).toBe(true);
    });

    it('says GitLab CLI is not installed', async () => {
        await open();
        vi.spyOn(transport, 'getGitLabAccount').mockResolvedValueOnce({ state: 'no_gh', host: 'gitlab.com' });
        await choose(selects()[0]!, 'GitLab.com');

        expect(dialog()!.textContent).toContain('GitLab CLI is not installed');
        expect(buttonIn('Publish Repository')!.disabled).toBe(true);
    });

    it('shows the daemon’s reason when the account cannot be read, with Try again', async () => {
        await open();
        vi.spyOn(transport, 'getGitLabAccount').mockRejectedValueOnce(new Error('GitLab CLI did not answer in time'));
        await choose(selects()[0]!, 'GitLab.com');

        expect(dialog()!.textContent).toContain("Couldn't read your GitLab account");
        expect(dialog()!.textContent).toContain('GitLab CLI did not answer in time');
        await press(buttonIn('Try again')!);
        await settle();

        expect(input('Account').value).toBe('@dev - GitLab.com');
    });
});

describe('chat linked pull requests', () => {
    it('keeps the last known MR visible when returning to a chat with a slow or stale refresh', async () => {
        await start({ tweak: noPullRequest, chatId: 'c-9' });
        const url = 'https://git.example.org/acme/app/-/merge_requests/153';
        const link = {
            id: 'cpr_cached_mr',
            projectId: FIXTURE_PROJECT_ID,
            chatId: 'c-9',
            provider: 'gitlab' as const,
            number: 153,
            url,
            createdAt: Date.now(),
        };
        const response = {
            items: [{ link, pr: { ...historyPr(153, 'open', 'Cached merge request'), url } }],
        };
        const read = vi.spyOn(transport, 'getChatPullRequests').mockResolvedValue(response);
        act(() => gitFactsOf(transport).refresh(WORKTREE));
        await settle();
        await settle();
        expect(container.textContent).toContain('Cached merge request');

        read.mockResolvedValueOnce({ items: [] });
        await draw(currentPlace, 'c-1');
        expect(container.textContent).not.toContain('Cached merge request');

        act(() => root.unmount());
        root = createRoot(container);
        const gate = Promise.withResolvers<typeof response>();
        read.mockReturnValueOnce(gate.promise);
        await draw(currentPlace, 'c-9');
        expect(container.textContent).toContain('Cached merge request');

        await act(async () => gate.reject(new Error('GitLab request timed out')));
        await settle();
        const row = container.querySelector('[role="row"][data-stale]');
        expect(row?.textContent).toContain('Cached merge request');
        expect(row?.getAttribute('aria-label')).toContain('Last known status');

        read.mockResolvedValueOnce({ items: [{ link, stale: true }] });
        act(() => gitFactsOf(transport).refresh(WORKTREE));
        await settle();
        expect(container.textContent).toContain('Cached merge request');
    });

    it('offers a linked MR even before GitLab provides its status', async () => {
        await start({ tweak: noPullRequest, chatId: 'c-9' });
        const url = 'https://git.example.org/acme/app/-/merge_requests/153';
        vi.spyOn(transport, 'getChatPullRequests').mockResolvedValue({
            items: [
                {
                    link: {
                        id: 'cpr_unavailable_mr',
                        projectId: FIXTURE_PROJECT_ID,
                        chatId: 'c-9',
                        provider: 'gitlab',
                        number: 153,
                        url,
                        createdAt: Date.now(),
                    },
                    stale: true,
                },
            ],
        });
        act(() => gitFactsOf(transport).refresh(WORKTREE));
        await settle();
        await settle();

        const row = container.querySelector('[role="row"][aria-label="Open MR !153, Status unavailable"]');
        expect(row?.textContent).toContain('Status unavailable');
        expect(row?.querySelector('[data-state="open"]')).toBeNull();
        await press(row!);
        expect(opened).toEqual([url]);
    });

    it('shows linked PRs with their source and lets the user unlink them', async () => {
        await start({ tweak: noPullRequest, chatId: 'c-9' });

        await act(async () => {
            await transport.linkChatPullRequest(
                FIXTURE_PROJECT_ID,
                'c-9',
                'https://github.com/acme/car-rental/pull/201',
                'feat/worker-201'
            );
        });
        await settle();
        await settle();

        expect(container.textContent).toContain('PR #201');
        expect(container.textContent).toContain('feat/worker-201');
        expect(buttonOf('Link PR')).toBeUndefined();
        expect(container.querySelector('input[placeholder="Paste PR URL"]')).toBeNull();

        await press(buttonOf('Unlink PR')!);
        await settle();
        await settle();

        expect(container.textContent).not.toContain('PR #201');
    });

    it('shows triagePausedReason indicator on linked pull requests when paused', async () => {
        const spy = vi.spyOn(FixtureTransport.prototype, 'getChatPullRequests').mockResolvedValue({
            items: [
                {
                    link: {
                        id: 'cpr_paused',
                        projectId: FIXTURE_PROJECT_ID,
                        chatId: 'c-9',
                        number: 303,
                        url: 'https://github.com/acme/car-rental/pull/303',
                        branch: 'feat/paused',
                        provider: 'github',
                        createdAt: Date.now(),
                        triagePausedReason: 'Paused PR triage after 5 cycles on PR #303',
                    },
                    pr: {
                        number: 303,
                        title: 'Paused triage PR',
                        url: 'https://github.com/acme/car-rental/pull/303',
                        state: 'open',
                        head: 'feat/paused',
                        base: 'main',
                        updatedAt: Date.now(),
                    },
                },
            ],
        });
        try {
            await start({ tweak: noPullRequest, chatId: 'c-9' });
            await settle();

            expect(container.textContent).toContain('Paused PR triage after 5 cycles on PR #303');
        } finally {
            spy.mockRestore();
        }
    });
});
