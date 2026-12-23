// @vitest-environment happy-dom

import { getLocale, setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { commitScope } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_GIT_COMMITS,
    FIXTURE_LAST_RUN_CHAT_ID,
    FIXTURE_PROJECT_ID,
    FIXTURE_RUN_SCOPE,
    FIXTURE_WORKSPACE_CHAT_ID,
    FIXTURE_WORKTREE_PATH,
    type FixtureData,
    withFixtureLastRun,
    withFixtureWorkspace,
    withFixtureWorktrees,
} from '../../daemon/fixtureData';
import { FixtureTransport, type FixtureTransportOptions } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { type Transport, TransportError } from '../../daemon/transport';
import { tildePath } from '../../shared/displayPath';
import { RootStore, RootStoreProvider } from '../../stores';
import { readBranchListing } from '../changes/branchListings';
import { branchPullRequestsOf } from '../changes/branchPullRequests';
import { changesSummary } from '../changes/changesStage';
import { gitFactsOf } from '../changes/gitFacts';
import { placeChangesOf } from '../changes/PlaceChanges';
import { openEffects } from '../openWith';
import { serversOf } from '../servers/serversStore';
import { alwaysShowInfo } from '../sidePanel/alwaysShowInfo';
import { currentPlace } from '../sidePanel/currentPlace';
import { panelMemory } from '../sidePanel/panelMemoryPreference';
import { SidePanel } from '../sidePanel/SidePanel';
import { SidePanelRail } from '../sidePanel/SidePanelRail';
import { useChangesSummary } from '../sidePanel/useChangesSummary';
import { hasOwnCommits } from './SummaryBlocks';

import type { GitBase, GitHead } from '@clowdy/protocol';
import type { KeyValueStorage } from '../../stores/storage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest: the Info content and its blocks are, to follow the facts they read.
vi.mock('./SummaryContent', async importOriginal => ({
    SummaryContent: observer((await importOriginal<typeof import('./SummaryContent')>()).SummaryContent),
}));
vi.mock('./SummaryBlocks', async importOriginal => {
    const actual = await importOriginal<typeof import('./SummaryBlocks')>();

    return {
        ...actual,
        SummaryContext: observer(actual.SummaryContext),
        SummaryPullRequests: observer(actual.SummaryPullRequests),
    };
});

vi.mock('../changes/BranchPicker', async importOriginal => ({
    BranchPicker: observer((await importOriginal<typeof import('../changes/BranchPicker')>()).BranchPicker),
}));
vi.mock('../changes/BranchList', async importOriginal => ({
    BranchList: observer((await importOriginal<typeof import('../changes/BranchList')>()).BranchList),
}));
vi.mock('../changes/CreatePullRequest', async importOriginal => {
    const actual = await importOriginal<typeof import('../changes/CreatePullRequest')>();
    return { ...actual, CreatePullRequest: observer(actual.CreatePullRequest) };
});
vi.mock('../changes/SwitchReasons', async importOriginal => ({
    SwitchReasons: observer((await importOriginal<typeof import('../changes/SwitchReasons')>()).SwitchReasons),
}));

vi.mock('./SummaryChanges', async importOriginal => {
    const actual = await importOriginal<typeof import('./SummaryChanges')>();

    return { ...actual, SummaryChanges: observer(actual.SummaryChanges) };
});

/*
 * The blocks of the chat summary that tell where the chat works and in what state it is, on the fixture project. c-9 works in the worktree of Car Rental that the fixture lists (two
 * commits ahead of origin/main and one behind, three files not committed, an open pull request #128 with a title and checks), c-1 in the folder's own checkout, clean on `main`, with no
 * pull request.
 */

const ObservedRail = observer(SidePanelRail);

/** The side panel and its rail as the window draws them. */
const Page = observer(function Page({ chatId: _chatId }: { chatId: string }) {
    const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
    return (
        <>
            {ui.sidePanelOpen && ui.sidePanelTab === 'info' && <SidePanel expanded={false} animateOnMount={false} />}
            <ObservedRail />
        </>
    );
});

const CAR_RENTAL = '/Users/dev/car-rental';
const HOME = '/Users/dev';
const CHECKOUT_CHAT_ID = 'c-1';

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let opened: string[];

interface Start {
    /** The chat whose header is drawn. */
    chat?: string;
    /** Changes what the fixture holds before the store loads it. */
    tweak?: (data: FixtureData) => void;
    /** Stands between the page and the fixture daemon. */
    wrap?: (base: Transport) => Transport;
    /** The header is not drawn yet: the caller draws it, after it has put something between the page and the stores. */
    undrawn?: boolean;
    switchableWorktree?: boolean;
    gitWrites?: FixtureTransportOptions['gitWrites'];
}

const settle = async () => {
    for (let round = 0; round < 4; round++)
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });
};
const draw = (chatId: string) =>
    act(async () => {
        store.ui.forProject(FIXTURE_PROJECT_ID).openChat(chatId);
        reactRoot.render(
            <RootStoreProvider value={store}>
                <Page chatId={chatId} />
            </RootStoreProvider>
        );
    });
const start = async ({
    chat = FIXTURE_WORKSPACE_CHAT_ID,
    tweak,
    wrap,
    undrawn,
    switchableWorktree,
    gitWrites,
}: Start = {}) => {
    const data = withFixtureWorkspace(createFixtureData());

    tweak?.(data);

    const base = new FixtureTransport({
        data,
        ...(switchableWorktree && { branches: ['merged', 'idle'] }),
        gitWrites: gitWrites ?? (switchableWorktree ? { clean: true } : undefined),
    });

    // A page of its own for each start, so an Info panel left open by the one before is gone.
    act(() => reactRoot.unmount());
    store.dispose();
    reactRoot = createRoot(container);
    store = new RootStore(wrap ? wrap(base) : base, { storage: memoryStorage() });
    await store.load();

    if (!undrawn) await draw(chat);

    return chat;
};
const press = (target: Element) =>
    act(async () => {
        const options = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', options));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', options));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const pointerPress = async (target: Element, pointerType = 'mouse') => {
    const options = { bubbles: true, pointerType, button: 0, isPrimary: true };
    await act(async () => {
        target.dispatchEvent(new PointerEvent('pointerdown', options));
    });
    await act(async () => {
        target.dispatchEvent(new MouseEvent('mousedown', options));
    });
    await act(async () => {
        target.dispatchEvent(new PointerEvent('pointerup', options));
    });
    await act(async () => {
        target.dispatchEvent(new MouseEvent('mouseup', options));
    });
    await act(async () => {
        (target as HTMLElement).click();
    });
};
const button = () =>
    [...container.querySelectorAll<HTMLButtonElement>('nav[aria-label="Panel tabs"] button')].find(
        item => item.textContent === 'Info'
    )!;
const infoPanel = () => container.querySelector<HTMLElement>('section[aria-label="Info"]');
const dialog = infoPanel;
const key = (target: Element, name: string) =>
    act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent('keyup', { key: name, bubbles: true }));
    });
/** Opens Info and waits for the facts of the place to be read. */
const open = async () => {
    const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
    if (!ui.sidePanelOpen || ui.sidePanelTab !== 'info') await press(button());
    await settle();
};
const block = (name: string) =>
    infoPanel()?.querySelector<HTMLElement>(`[role="group"][aria-label="${name}"]`) as HTMLElement;
const text = (name: string) => block(name)?.textContent ?? '';
const lines = (name: string) =>
    [block(name).firstElementChild, ...block(name).querySelectorAll('[role="row"]')]
        .map(child => child?.textContent)
        .filter((line): line is string => Boolean(line));
const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
const menuLabels = () => menuItems().map(item => item.textContent);
const item = (label: string) => menuItems().find(entry => entry.textContent === label)!;
const openChangesRow = async (row: Element) => {
    await press(row);
};
const rightClick = (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20, button: 2 })
        );
    });
/** The pressable row of a group whose name starts with the words. */
const rowIn = (group: string, name: string) =>
    block(group)?.querySelector<HTMLElement>(
        ['Workspace', 'Commits', 'Changed files'].includes(group)
            ? `[role="row"][aria-label^="${name}"]`
            : `button[aria-label^="${name}"]`
    ) as HTMLElement;
/** Everything the three git blocks say, for a state that all of them name. */
const gitText = () => ['Workspace'].map(text);

const placeOf = (data: FixtureData, chatId: string) => data.chats.find(chat => chat.id === chatId)!;
const noRepository = (data: FixtureData) => {
    delete data.git[CAR_RENTAL];
};
const worktreeNotMade = (data: FixtureData) => {
    const chat = placeOf(data, FIXTURE_WORKSPACE_CHAT_ID);

    chat.workspace = { ...chat.workspace!, ready: false };
};
const withContext = (used: number, size: number) => (data: FixtureData) => {
    const run = data.runs.find(
        candidate => candidate.id === placeOf(data, FIXTURE_WORKSPACE_CHAT_ID).orchestratorRunId
    )!;

    run.context = { used, size };
};

beforeEach(async () => {
    alwaysShowInfo.setEnabled(false);
    panelMemory.setMode('space');
    opened = [];
    vi.spyOn(openEffects, 'openUrl').mockImplementation(url => {
        opened.push(url);
    });
    store = new RootStore(new FixtureTransport({ data: createFixtureData() }), { storage: memoryStorage() });
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
    alwaysShowInfo.setEnabled(true);
    panelMemory.setMode('place');
    vi.restoreAllMocks();
});

describe('the environment block', () => {
    it('places the folder and branch in Changes', async () => {
        await start();
        await open();

        const environment = block('Workspace');

        expect(environment).not.toBeNull();
        expect(text('Workspace')).toContain('car-rental');
        // The home folder is `~` where the path allows it.
        expect(tildePath(FIXTURE_WORKTREE_PATH, HOME).startsWith('~/')).toBe(true);
        expect(text('Workspace')).toContain(tildePath(FIXTURE_WORKTREE_PATH, HOME));
        expect(text('Workspace')).not.toContain(HOME);
        expect(text('Workspace')).toContain('clowdy/ab12cd34');
        expect(text('Workspace')).toContain('Worktree');
        expect(environment?.firstElementChild?.textContent).toBe('WorkspaceWorktree');
        expect(text('Workspace')).not.toContain('Workspace type');
        expect(text('Workspace')).toContain('Comparison base');
        expect(text('Workspace')).toContain('2 ahead, 1 behind');
        // The space name is not a workspace fact.
        expect(text('Workspace')).not.toContain('Car Rental');
    });

    it('has no Worktree badge for a chat in the folder own checkout', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();

        expect(text('Workspace')).toContain('~/car-rental');
        expect(text('Workspace')).toContain('main');
        expect(text('Workspace')).not.toContain('Worktree');
        expect(text('Workspace')).toContain('Main worktree');
        expect(block('Workspace')?.firstElementChild?.textContent).toBe('WorkspaceMain worktree');
        expect(text('Workspace')).not.toContain('Parent:');
    });

    it('opens the merge dialog from Info with the main worktree branch selected', async () => {
        await start({
            tweak: data => {
                placeOf(data, FIXTURE_WORKSPACE_CHAT_ID).workspace!.comparisonBase = 'dev';
            },
        });
        const place = { folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };
        const branches = await store.transport.getGitBranches(FIXTURE_PROJECT_ID, place);
        if (!branches.isRepository) throw new Error('Expected a worktree');
        vi.spyOn(store.transport, 'getGitBranches').mockResolvedValueOnce({
            ...branches,
            local: branches.local.filter(branch => branch.name !== 'main'),
        });
        await readBranchListing(store.transport, { ...place, projectId: FIXTURE_PROJECT_ID });
        await open();
        const row = rowIn('Workspace', 'Compared with dev');
        await press(row.querySelector('button[aria-label="Merge into branch…"]')!);
        await vi.waitFor(() =>
            expect(document.querySelector('[role="dialog"] h2')?.textContent).toBe('Merge clowdy/ab12cd34 into main')
        );
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('info');
    });

    it('opens a parent only for a subthread', async () => {
        await start({
            tweak: data => {
                data.chats.find(chat => chat.id === FIXTURE_WORKSPACE_CHAT_ID)!.parentChatId = CHECKOUT_CHAT_ID;
            },
        });
        await open();
        const parent = store.selectedProject!.chats.get(CHECKOUT_CHAT_ID)!;
        const row = rowIn('Workspace', `Open parent chat ${parent.title}`);
        expect(row).toBeTruthy();
        await press(row!);
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).chatId).toBe(CHECKOUT_CHAT_ID);
    });

    it('shows an unavailable comparison without an upstream row', async () => {
        await start({
            wrap: transport =>
                overrideTransport(transport, {
                    getGitStatus: async (...args) => {
                        const status = await transport.getGitStatus(...args);
                        return status.isRepository
                            ? {
                                  ...status,
                                  base: { state: 'no_base', name: 'deleted' },
                                  upstream: { name: 'origin/feature', ahead: 0, behind: 0, gone: true },
                              }
                            : status;
                    },
                }),
        });
        await open();
        expect(text('Workspace')).toContain('deleted unavailable');
        expect(text('Workspace')).not.toContain('Upstream');
        expect(text('Workspace')).not.toContain('0 to push');
        expect(text('Workspace')).not.toContain('0 ahead');
    });

    it('keeps the comparison when upstream is available', async () => {
        await start({
            wrap: transport =>
                overrideTransport(transport, {
                    getGitStatus: async (...args) => {
                        const status = await transport.getGitStatus(...args);
                        return status.isRepository
                            ? { ...status, upstream: { name: 'origin/feature', ahead: 4, behind: 3 } }
                            : status;
                    },
                }),
        });
        await open();
        expect(text('Workspace')).toContain('2 ahead, 1 behind');
        expect(text('Workspace')).not.toContain('Upstream');
    });

    it('says a place that is no repository is none, and a worktree that is not made yet is not', async () => {
        await start({ tweak: noRepository });
        await open();

        expect(text('Workspace')).toContain('Not a git repository');

        await start({ tweak: worktreeNotMade });
        await open();

        expect(text('Workspace')).toContain('No changes until the worktree is made');
        // Until it is made the chat stands in the folder, which is the path the block shows.
        expect(text('Workspace')).toContain('~/car-rental');
        expect(text('Workspace')).not.toContain(tildePath(FIXTURE_WORKTREE_PATH, HOME));
    });

    it('says the place could not be read when its status is not there, and keeps the last answer when a later read fails', async () => {
        let failing = false;

        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitStatus: async (...args) => {
                        if (failing) throw new TransportError('Git is busy', 500);

                        return base.getGitStatus(...args);
                    },
                }),
        });
        await open();

        expect(text('Workspace')).toContain('clowdy/ab12cd34');

        failing = true;
        const facts = gitFactsOf(store.transport);
        const { key } = facts.of({
            projectId: FIXTURE_PROJECT_ID,
            folderId: store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!.folderId,
            workspaceId: store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!.id,
        });

        await act(async () => facts.refresh(key));
        await settle();

        expect(facts.of(key).status.stale).toBe(true);
        expect(text('Workspace')).toContain('clowdy/ab12cd34');
        expect(text('Workspace')).not.toContain("Couldn't read");
    });

    it('says the place could not be read when the first read fails', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitStatus: async () => {
                        throw new TransportError('Git is busy', 500);
                    },
                }),
        });
        await open();

        expect(text('Workspace')).toContain("Couldn't read the changes");
    });
});

describe('the context block', () => {
    it('shows the usage meter and compact action without the model name', async () => {
        await start({ tweak: withContext(92_300, 200_000) });
        await open();

        expect(text('Context usage')).toContain('46% full');
        expect(text('Context usage')).not.toContain('Cache hit rate');
        expect(text('Context usage')).toContain('~92.3K / 200K');

        const meter = block('Context usage').querySelector('[role="meter"]')!;

        expect(meter.getAttribute('aria-valuenow')).toBe('46');
        expect(meter.getAttribute('data-tone')).toBe('primary');

        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;

        expect(chat.model).toBeDefined();
        expect(text('Context usage')).not.toContain(chat.model);
        expect(rowIn('Context usage', 'Compact context')).not.toBeNull();
    });

    it('shows the measured cache hit rate on the token count tooltip', async () => {
        await start({
            tweak: data => {
                withContext(92_300, 200_000)(data);
                const run = data.runs.find(
                    candidate => candidate.id === placeOf(data, FIXTURE_WORKSPACE_CHAT_ID).orchestratorRunId
                )!;
                run.usage = {
                    inputTokens: 2000,
                    outputTokens: 50,
                    cache: { inputTokens: 1000, readTokens: 950, writeTokens: 20 },
                };
            },
        });
        await open();

        expect(text('Context usage')).not.toContain('Cache hit rate');
        const tokens = [...block('Context usage').querySelectorAll<HTMLElement>('[tabindex="0"]')].find(
            element => element.textContent === '~92.3K / 200K'
        )!;
        await act(async () => tokens.focus());
        await vi.waitFor(() =>
            expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Cache hit rate: 95%')
        );
    });

    it('shows zero usage when the window has a size', async () => {
        await start({ tweak: withContext(0, 200_000) });
        await open();
        expect(block('Context usage').querySelector('[role="meter"]')!.getAttribute('aria-valuenow')).toBe('0');
    });

    it('hides the context block when its window size is zero', async () => {
        await start({ tweak: withContext(0, 0) });
        await open();
        expect(block('Context usage')).toBeNull();
    });

    it('takes the warning and the danger tone from the same percents as the ring', async () => {
        await start({ tweak: withContext(170_000, 200_000) });
        await open();

        expect(text('Context usage')).toContain('85% full');
        expect(block('Context usage').querySelector('[role="meter"]')!.getAttribute('data-tone')).toBe('warning');

        await start({ tweak: withContext(190_000, 200_000) });
        await open();

        expect(text('Context usage')).toContain('95% full');
        expect(block('Context usage').querySelector('[role="meter"]')!.getAttribute('data-tone')).toBe('danger');
    });

    it('hides the context block when the orchestrator has no usage', async () => {
        await start();
        await open();

        expect(block('Context usage')).toBeNull();
    });
});

describe('the changes block', () => {
    it('keeps changed files and the comparison visible while the same place refreshes', async () => {
        let release: (() => void) | undefined;
        let waiting: Promise<void> | undefined;
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        if (waiting) await waiting;
                        return base.getGitChanges(...args);
                    },
                }),
        });
        await open();
        expect(rowIn('Changed files', 'Open src/booking/price.ts in Changes')).toBeTruthy();
        expect(rowIn('Workspace', 'Compared with main')).toBeTruthy();

        waiting = new Promise(resolve => {
            release = resolve;
        });
        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        act(() =>
            gitFactsOf(store.transport).refresh({
                projectId: FIXTURE_PROJECT_ID,
                folderId: chat.workspace!.folderId,
                workspaceId: chat.workspace!.id,
            })
        );
        await settle();
        expect(rowIn('Changed files', 'Open src/booking/price.ts in Changes')).toBeTruthy();
        expect(rowIn('Workspace', 'Compared with main')).toBeTruthy();

        await act(async () => release!());
        await settle();
        expect(rowIn('Changed files', 'Open src/booking/price.ts in Changes')).toBeTruthy();
    });

    it('puts the file and line totals together in Changed files and opens uncommitted changes from Workspace', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        const result = await base.getGitChanges(...args);
                        return result.isRepository && args[2] === 'all'
                            ? { ...result, fileCount: 48, additions: 383, deletions: 1640 }
                            : result;
                    },
                }),
        });
        await open();

        expect(text('Workspace')).toContain('3 uncommitted files');
        expect(rowIn('Workspace', 'Compared with main').textContent).toContain('2 ahead, 1 behind');
        expect(text('Workspace')).not.toContain('commits (');
        expect(lines('Commits')[0]).toBe('Commits');
        expect(lines('Changed files')[0]).toBe('Changed files48 (+383−1640)');

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        const panelPlace = { folder: store.selectedProject!.project.folders[0]! };

        // The chat is the open one, another place stands in the panel for Files and the terminal, and the panel is shut.
        act(() => ui.openChat(chat.id));
        act(() => ui.setSidePanelPlace(panelPlace));

        await openChangesRow(rowIn('Workspace', 'Open Changes, 3 uncommitted files'));

        expect(ui.sidePanelOpen).toBe(true);
        expect(ui.sidePanelTab).toBe('changes');
        // The Changes tab shows the place of the open chat, which is what the block counted; the place the person put in the panel is theirs and stays.
        expect(currentPlace(store.selectedProject!, ui).workspace?.id).toBe(chat.workspace!.id);
        expect(ui.sidePanelPlace).toBe(panelPlace);
        expect(infoPanel()).toBeNull();
    });

    it('reports a failed Changed files read and keeps the comparison available', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        if (args[2] === 'all') throw new TransportError('Git is busy', 500);
                        return base.getGitChanges(...args);
                    },
                }),
        });
        await open();

        expect(text('Changed files')).toContain("Couldn't read changed files");
        expect(rowIn('Workspace', 'Compared with main').textContent).toContain('2 ahead, 1 behind');
    });

    it('shows the comparison when the branch has no net file changes', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        const changes = await base.getGitChanges(...args);
                        return changes.isRepository && args[2] === 'all'
                            ? { ...changes, fileCount: 0, files: [], additions: 0, deletions: 0 }
                            : changes;
                    },
                }),
        });
        await open();
        expect(rowIn('Workspace', 'Compared with main').textContent).toContain('2 ahead, 1 behind');
        expect(lines('Changed files')[0]).toBe('Changed files0');
    });

    it('explains incomplete line counts even when neither total can be shown', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        const result = await base.getGitChanges(...args);
                        return result.isRepository && args[2] === 'all'
                            ? { ...result, additions: 0, deletions: 0, statsComplete: false }
                            : result;
                    },
                }),
        });
        await open();

        expect(lines('Changed files')[0]).toContain("Some files weren't counted");
    });

    it('says a tree too big to list has more files than it counts, as the rail does', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitStatus: async (...args) => {
                        const status = await base.getGitStatus(...args);

                        return status.isRepository ? { ...status, truncated: true } : status;
                    },
                }),
        });
        await open();

        expect(text('Workspace')).toContain('3+ uncommitted files');
    });

    it('says nothing is changed for a clean checkout', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();

        expect(text('Workspace')).not.toContain('Everything is committed');
        expect(lines('Changed files')[0]).toBe('Changed files0');
    });

    it('says why there is nothing to count for a place that is no repository and a worktree that is not made', async () => {
        await start({ tweak: noRepository });
        await open();

        expect(lines('Workspace').at(-1)).toBe('Not a git repository');
        expect(rowIn('Workspace', 'Branch')).toBeNull();

        await start({ tweak: worktreeNotMade });
        await open();

        expect(lines('Workspace').at(-1)).toBe('No changes until the worktree is made');
    });
});

describe('the pull requests block', () => {
    const generate = (request: 'PR' | 'MR') =>
        infoPanel()?.querySelector<HTMLElement>(
            `[role="row"][aria-label^="${m.desktop_git_request_generate({ request })}"]`
        );
    const rows = () => [
        ...(block('PRs')?.querySelectorAll<HTMLButtonElement>('[role="row"][aria-label^="Open PR"]') ?? []),
    ];
    const noPullRequest = (worktree: 'none' | 'no_gh' | 'not_signed_in' | 'unavailable') => (data: FixtureData) => {
        data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree };
    };

    it('lists the branch pull request with its state, title, number and checks, and opens it on GitHub, keeping Info open', async () => {
        await start();
        await open();

        expect(rows()).toHaveLength(1);
        expect(rows()[0]!.textContent).toContain('Charge a weekend surcharge');
        expect(rows()[0]!.textContent).toMatch(/^Charge a weekend surchargePR #128/);
        expect(rows()[0]!.getAttribute('aria-label')).toContain('Open PR 128 on GitHub: Open');
        expect(rows()[0]!.querySelector('svg[data-state="open"]')).not.toBeNull();
        expect(rows()[0]!.querySelector('[data-check="failed"]')).not.toBeNull();
        expect(rows()[0]!.querySelector('[data-check="passed"]')).not.toBeNull();
        expect(generate('PR')).toBeNull();

        await press(rows()[0]!);
        expect(opened).toEqual(['https://github.com/acme/car-rental/pull/128']);
        expect(infoPanel()).not.toBeNull();
    });

    it('opens the archived history alongside active requests', async () => {
        await start({
            tweak: data => {
                data.branchPullRequests = {
                    [CAR_RENTAL]: {
                        'clowdy/ab12cd34': [
                            {
                                number: 125,
                                state: 'closed',
                                title: 'Earlier attempt',
                                url: 'https://github.com/acme/car-rental/pull/125',
                                head: 'clowdy/ab12cd34',
                                base: 'main',
                                updatedAt: 1,
                            },
                        ],
                    },
                };
            },
        });
        await open();
        expect(rows()).toHaveLength(1);
        expect(block('Workspace')?.querySelector('[aria-label^="Open PR"]')).toBeNull();
        const archive = block('PRs').querySelector<HTMLButtonElement>('button[aria-expanded]')!;
        expect(archive.getAttribute('aria-expanded')).toBe('false');
        await press(archive);
        await settle();
        expect(rows()).toHaveLength(2);
        expect(rows()[1]!.getAttribute('aria-label')).toContain('PR 125');
        await press(rows()[1]!);
        expect(opened).toEqual(['https://github.com/acme/car-rental/pull/125']);
        expect(infoPanel()).not.toBeNull();
    });

    it('generates a GitLab merge request from Info alongside archived history', async () => {
        const host = 'gitlab.acme.dev';
        const create = vi.fn<Transport['createGitPullRequest']>();
        await start({
            gitWrites: { remote: 'level' },
            wrap: base => {
                create.mockImplementation((...args) => base.createGitPullRequest(...args));
                return overrideTransport(base, { createGitPullRequest: create });
            },
            tweak: data => {
                noPullRequest('none')(data);
                data.git[CAR_RENTAL] = { ...data.git[CAR_RENTAL], remoteUrl: `git@${host}:acme/car-rental.git` };
                data.branchPullRequests = {
                    [CAR_RENTAL]: {
                        'clowdy/ab12cd34': [
                            {
                                number: 125,
                                state: 'closed',
                                title: 'Earlier attempt',
                                url: `https://${host}/acme/car-rental/-/merge_requests/125`,
                                head: 'clowdy/ab12cd34',
                                base: 'main',
                                updatedAt: 1,
                            },
                        ],
                    },
                };
            },
        });
        await open();
        const requests = block('Merge requests');
        const archive = [...requests.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(
            button => button.textContent === m.desktop_git_archived_requests({ type: 'MR' })
        )!;
        await press(archive);
        await settle();
        const archiveRows = () =>
            requests.querySelectorAll(
                `[aria-label="${m.desktop_git_branch_archived_requests({ request: 'merge request' })}"] [role="row"]`
            );
        expect(archiveRows()[0]?.textContent).toContain('Earlier attempt');

        create.mockImplementationOnce(
            (_project, _place, _target, signal) =>
                new Promise((_, reject) =>
                    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
                )
        );
        await press(generate('MR')!);
        await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
        const signal = create.mock.calls[0]![3]!;
        const stop = infoPanel()!.querySelector<HTMLElement>(
            `[role="row"][aria-label^="${m.desktop_git_request_stop_generation({ request: 'merge request' })}"]`
        )!;
        await press(stop);
        await settle();
        expect(signal.aborted).toBe(true);
        expect(archiveRows()).toHaveLength(1);
        create.mockClear();

        await press(generate('MR')!);
        await settle();
        const workspace = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
        expect(create).toHaveBeenCalledExactlyOnceWith(
            FIXTURE_PROJECT_ID,
            { folderId: workspace.folderId, workspaceId: workspace.id },
            expect.objectContaining({
                branch: 'clowdy/ab12cd34',
                base: expect.objectContaining({ name: 'origin/main' }),
            }),
            expect.any(AbortSignal)
        );
        expect(generate('MR')).toBeNull();
        expect(requests.querySelectorAll('[role="row"]')).toHaveLength(2);
    });

    it('lists the newest merged pull request when the branch has no live one', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { worktree: 'merged' };
            },
        });
        await open();

        expect(rows()).toHaveLength(1);
        expect(rows()[0]!.textContent).toContain('Release the booking form');
        expect(rows()[0]!.querySelector('svg[data-state="merged"]')).not.toBeNull();
    });

    it('is not there for the default branch of a folder own checkout, which has no commits of its own and no pull request', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();

        expect(rows()).toHaveLength(0);
        expect(text('Workspace')).not.toContain('Everything is committed');
    });

    it('is not there for the base branch itself even when it holds commits that origin does not', async () => {
        const ahead = (name: string) => (base: Transport) =>
            overrideTransport(base, {
                getGitStatus: async (...args) => {
                    const status = await base.getGitStatus(...args);

                    return status.isRepository && status.base.state === 'ready'
                        ? { ...status, base: { ...status.base, name, ahead: 2 } }
                        : status;
                },
            });

        await start({ chat: CHECKOUT_CHAT_ID, wrap: ahead('origin/main') });
        await open();
        expect(rows()).toHaveLength(0);

        await start({ chat: CHECKOUT_CHAT_ID, wrap: ahead('main') });
        await open();
        expect(rows()).toHaveLength(0);
    });

    it('offers generation when the branch has no pull request history', async () => {
        await start({ tweak: noPullRequest('none') });
        await open();

        expect(rows()).toHaveLength(0);
        expect(generate('PR')).not.toBeNull();
    });

    it('reports a failed pull request history read when there is no current pull request', async () => {
        await start({
            tweak: noPullRequest('none'),
            wrap: base =>
                overrideTransport(base, {
                    getGitBranchPullRequests: async () => {
                        throw new TransportError('GitHub unavailable', 503);
                    },
                }),
        });
        await open();
        expect(text('PRs')).toContain("Couldn't read PRs");
    });

    it('is not there for a place on a detached HEAD', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitStatus: async (...args) => {
                        const status = await base.getGitStatus(...args);

                        return status.isRepository
                            ? {
                                  ...status,
                                  head: { kind: 'detached', commit: 'abcdef1234567890abcdef1234567890abcdef12' },
                              }
                            : status;
                    },
                }),
        });
        await open();

        expect(text('Workspace')).toContain('Detached at abcdef1');
        expect(rows()).toHaveLength(0);
    });

    it('says what the Changes tab says when gh is missing or signed out, for a branch with commits only', async () => {
        await start({ tweak: noPullRequest('not_signed_in') });
        await open();
        expect(text('PRs')).toContain('Sign in with gh');

        await start({ tweak: noPullRequest('no_gh') });
        await open();
        expect(text('PRs')).toContain('Install gh to see PRs');

        // The folder's own checkout on its default branch has nothing to make a pull request of: its group is not there, hint or not.
        await start({
            chat: CHECKOUT_CHAT_ID,
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'not_signed_in' };
            },
        });
        await open();
        expect(rows()).toHaveLength(0);
    });

    it.each([
        ['no_gh', 'Opens Settings to install GitHub CLI'],
        ['not_signed_in', 'Opens Settings to sign in to GitHub'],
    ] as const)('opens Settings > Source control from the hint when gh is %s', async (access, title) => {
        await start({ tweak: noPullRequest(access) });
        await open();

        const row = block('PRs').querySelector<HTMLElement>('[role="row"]')!;

        expect(row.getAttribute('aria-label')).toBe(title);

        await press(row);

        expect(store.ui.settingsOpen).toBe(true);
        expect(store.ui.settingsPage).toBe('source-control');
    });

    it('says when nothing could be read, and has no group where the place has no repository or no worktree yet', async () => {
        await start({ tweak: noPullRequest('unavailable') });
        await open();

        expect(rows()).toHaveLength(0);
        expect(text('PRs')).toContain("Couldn't read PRs");

        await start({ tweak: noRepository });
        await open();
        expect(rows()).toHaveLength(0);
        expect(text('Workspace')).toContain('Not a git repository');

        await start({ tweak: worktreeNotMade });
        await open();
        expect(rows()).toHaveLength(0);
        expect(text('Workspace')).toContain('No changes until the worktree is made');
    });

    it('keeps the pull requests it had when a later read fails', async () => {
        let failing = false;

        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitPullRequest: async (...args) => {
                        if (failing) throw new TransportError("GitHub didn't answer", 503);

                        return base.getGitPullRequest(...args);
                    },
                    getGitBranchPullRequests: async (...args) => {
                        if (failing) throw new TransportError("GitHub didn't answer", 503);

                        return base.getGitBranchPullRequests(...args);
                    },
                }),
        });
        await open();

        expect(rows()).toHaveLength(1);

        failing = true;
        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        const facts = gitFactsOf(store.transport);
        const key = {
            projectId: FIXTURE_PROJECT_ID,
            folderId: chat.workspace!.folderId,
            workspaceId: chat.workspace!.id,
        };

        await act(async () => facts.refresh(key));
        await settle();

        expect(facts.of(key).pullRequest.stale).toBe(true);
        expect(rows()).toHaveLength(1);
        expect(rows()[0]!.hasAttribute('data-stale')).toBe(true);
        expect(rows()[0]!.textContent).toContain('Charge a weekend surcharge');
    });

    it('opens the pull request with the keyboard without a menu', async () => {
        await start();
        await open();
        const row = rows()[0]!;
        expect(row.hasAttribute('aria-haspopup')).toBe(false);
        await act(async () => row.focus());
        await key(row, 'Enter');
        await settle();
        expect(opened).toEqual(['https://github.com/acme/car-rental/pull/128']);
        expect(menuLabels()).toEqual([]);
    });
});

describe('the commits of a branch of its own', () => {
    /** The part of the summary's git that the rule reads: the status of a repository with its head and its base, and the branch it names. */
    const git = (
        branch: string | undefined,
        base: GitBase,
        head: GitHead = { kind: 'branch', name: branch ?? 'x', commit: 'c' }
    ) =>
        ({
            place: { folder: { id: 'f', path: '/p' } },
            branch,
            facts: {
                status: {
                    settled: true,
                    value: { isRepository: true, head, base, entries: [], origin: true },
                },
            },
        }) as unknown as Parameters<typeof hasOwnCommits>[0];
    const ready = (name: string, ahead: number): GitBase => ({
        state: 'ready',
        name,
        commit: 'a',
        mergeBase: 'a',
        ahead,
        behind: 0,
        commits: [],
    });

    it('has them when the branch is ahead of the branch it is meant for', () => {
        expect(hasOwnCommits(git('feature/export', ready('origin/main', 2)))).toBe(true);
    });

    it('has none while level with its base, or when it is the base branch itself', () => {
        expect(hasOwnCommits(git('feature/export', ready('origin/main', 0)))).toBe(false);
        // The default branch holding commits that its remote copy does not: the base is that copy, or the branch itself.
        expect(hasOwnCommits(git('main', ready('origin/main', 2)))).toBe(false);
        expect(hasOwnCommits(git('main', ready('main', 2)))).toBe(false);
    });

    it('has none with no base to count from, on a detached HEAD, or in a place that is no repository', () => {
        expect(hasOwnCommits(git('feature/export', { state: 'no_base' }))).toBe(false);
        expect(hasOwnCommits(git(undefined, ready('origin/main', 2), { kind: 'detached', commit: 'c' }))).toBe(false);
        expect(
            hasOwnCommits({
                place: { folder: { id: 'f', path: '/p' } },
                branch: undefined,
                facts: { status: { settled: true, value: { isRepository: false } } },
            } as unknown as Parameters<typeof hasOwnCommits>[0])
        ).toBe(false);
    });
});

describe('the rows of the environment', () => {
    const openChat = (chatId: string) => act(() => store.ui.forProject(FIXTURE_PROJECT_ID).openChat(chatId));
    const worktreeActions = [
        'New chat',
        'Archived chats',
        'Copy path',
        'Open in Files',
        'Open in Terminal',
        'Open in…',
        'Remove worktree…',
    ];

    it('opens the Chats worktree menu on a press on the folder and keeps Info open on a copy', async () => {
        const copy = vi.spyOn(openEffects, 'copy').mockImplementation(() => undefined);

        await start();
        await openChat(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await press(rowIn('Workspace', 'Folder'));
        await settle();

        expect(menuLabels()).toEqual(worktreeActions);

        await press(item('Copy path'));

        expect(copy).toHaveBeenCalledWith(FIXTURE_WORKTREE_PATH);
        expect(infoPanel()).not.toBeNull();
    });

    it('opens the folder worktree archive and starts a new chat in that worktree from the same menu', async () => {
        await start({
            tweak: data => {
                withFixtureWorktrees(data);
                placeOf(data, 'c-6').archivedAt = Date.now();
            },
        });
        await open();
        await press(rowIn('Workspace', 'Folder'));
        await press(item('Archived chats'));
        await settle();

        const search = document.querySelector<HTMLInputElement>('input[aria-label="Search archived chats"]')!;
        const archive = document.querySelector('[role="grid"][aria-label="Archived chats"]');
        const chats = store.selectedProject!.chats;
        expect(search).not.toBeNull();
        expect(archive?.textContent).toContain(chats.get('c-10')!.title);
        expect(archive?.textContent).not.toContain(chats.get('c-6')!.title);
        expect(infoPanel()).not.toBeNull();

        await key(search, 'Escape');
        await press(rowIn('Workspace', 'Folder'));
        await press(item('New chat'));

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        expect(ui.draft).toBe(true);
        expect(ui.draftWorkspace).toEqual({ mode: 'existing', path: FIXTURE_WORKTREE_PATH });
    });

    it('keeps the folder GitHub action on reopening while its new read is pending', async () => {
        vi.spyOn(openEffects, 'copy').mockImplementation(() => undefined);
        await start();
        await open();
        await press(rowIn('Workspace', 'Folder'));
        await settle();
        await press(item('Copy path'));
        vi.spyOn(store.transport, 'getProjectsInfo').mockReturnValue(new Promise(() => undefined));

        await open();
        await press(rowIn('Workspace', 'Folder'));
        await press(item('Open in…'));
        expect(menuLabels()).toContain('Open in GitHub');
        await press(item('Open in GitHub'));
        expect(opened).toEqual(['https://github.com/acme/car-rental']);
    });

    it('opens the same menu on a right click on the folder', async () => {
        await start();
        await openChat(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await rightClick(rowIn('Workspace', 'Folder'));
        await settle();

        expect(menuLabels()).toEqual(worktreeActions);
    });

    it('has no menu on the folder of a worktree that is not made yet', async () => {
        await start({ tweak: worktreeNotMade });
        await open();

        await press(rowIn('Workspace', 'Folder'));
        expect(menuLabels()).toEqual([]);
        expect(text('Workspace')).toContain('~/car-rental');
    });

    it('changes the comparison base of the chat worktree without switching its branch', async () => {
        await start();
        const switchBranch = vi.spyOn(store.transport, 'switchGitBranch');
        await open();
        await press(rowIn('Workspace', 'Comparison base main'));
        await settle();
        const input = document.querySelector<HTMLInputElement>('input[placeholder="Filter branches"]')!;
        await vi.waitFor(() => expect(document.activeElement).toBe(input));
        await press(document.querySelector('[role="option"][data-key="dev"]')!);
        await settle();
        const result = await store.transport.getGitStatus(FIXTURE_PROJECT_ID, {
            folderId: 'fld_car_rental',
            workspaceId: 'wks_ab12cd34',
        });
        expect(result).toMatchObject({ head: { name: 'clowdy/ab12cd34' }, base: { name: 'dev' } });
        expect(switchBranch).not.toHaveBeenCalled();
        expect(infoPanel()).not.toBeNull();
    });

    it('returns focus to comparison base after closing its picker', async () => {
        await start();
        await open();
        const row = rowIn('Workspace', 'Comparison base main');
        await act(async () => row.focus());
        await key(row, 'Enter');
        await settle();
        const search = document.querySelector<HTMLInputElement>('input[placeholder="Filter branches"]')!;
        await vi.waitFor(() => expect(document.activeElement).toBe(search));
        await key(search, 'Escape');
        await settle();
        expect(document.activeElement).toBe(row);
        expect(dialog()).not.toBeNull();
    });

    it('reports a refused comparison change and leaves the base unchanged', async () => {
        await start();
        const command = store.transport.command.bind(store.transport);
        vi.spyOn(store.transport, 'command').mockImplementation(input =>
            input.type === 'workspace.setComparisonBase'
                ? Promise.resolve({ ok: false, requestId: 'refused', error: { code: 'conflict', message: 'Refused' } })
                : command(input)
        );
        await open();
        await press(rowIn('Workspace', 'Comparison base main'));
        await settle();
        await press(document.querySelector('[role="option"][data-key="dev"]')!);
        await settle();

        expect(document.querySelector('[role="alertdialog"]')?.textContent).toContain('Refused');
        expect(document.querySelector('input[placeholder="Filter branches"]')).toBeNull();
        const result = await store.transport.getGitStatus(FIXTURE_PROJECT_ID, {
            folderId: 'fld_car_rental',
            workspaceId: 'wks_ab12cd34',
        });
        expect(result).toMatchObject({ base: { name: 'origin/main' } });
        await press([...document.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Close')!);
    });

    it('closes the comparison picker when the selected chat changes within a shared worktree', async () => {
        await start({
            tweak: data => {
                withFixtureWorktrees(data);
                delete placeOf(data, 'c-10').archivedAt;
            },
        });
        await open();
        await press(rowIn('Workspace', 'Comparison base main'));
        await settle();
        expect(document.querySelector('input[placeholder="Filter branches"]')).not.toBeNull();
        await draw('c-10');
        await settle();
        expect(document.querySelector('input[placeholder="Filter branches"]')).toBeNull();
    });

    it('omits comparison rows at the default base', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();
        expect(rowIn('Workspace', 'Branch main')).not.toBeNull();
        expect(rowIn('Workspace', 'Comparison base')).toBeNull();
        expect(rowIn('Workspace', 'Compared with')).toBeNull();
    });

    it('switches the chat worktree and leaves the main checkout alone', async () => {
        await start({
            switchableWorktree: true,
            tweak: data => {
                withFixtureWorktrees(data);
            },
        });
        const switchBranch = vi.spyOn(store.transport, 'switchGitBranch');
        await open();
        await press(rowIn('Workspace', 'Branch'));
        await settle();
        await press(document.querySelector('[role="option"][data-key="dev"]')!);
        await settle();

        expect(switchBranch).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            {
                folderId: 'fld_car_rental',
                workspaceId: 'wks_ab12cd34',
            },
            'dev',
            undefined,
            undefined
        );
        const worktree = await store.transport.getGitStatus(FIXTURE_PROJECT_ID, {
            folderId: 'fld_car_rental',
            workspaceId: 'wks_ab12cd34',
        });
        const main = await store.transport.getGitStatus(FIXTURE_PROJECT_ID, { folderId: 'fld_car_rental' });
        expect(worktree.isRepository && worktree.head).toMatchObject({ kind: 'branch', name: 'dev' });
        expect(main.isRepository && main.head).toMatchObject({ kind: 'branch', name: 'main' });
        expect(document.querySelector('input[placeholder="Filter branches"]')).toBeNull();
    });

    it('keeps the picker open when the worktree switch is refused', async () => {
        await start();
        const switchBranch = vi
            .spyOn(store.transport, 'switchGitBranch')
            .mockRejectedValue(new TransportError('Stop the working chat before switching branches', 409));
        await open();
        await press(rowIn('Workspace', 'Branch'));
        await settle();
        await press(document.querySelector('[role="option"][data-key="dev"]')!);
        await settle();

        expect(switchBranch).toHaveBeenCalledWith(
            FIXTURE_PROJECT_ID,
            {
                folderId: 'fld_car_rental',
                workspaceId: 'wks_ab12cd34',
            },
            'dev',
            undefined,
            undefined
        );
        expect(document.querySelector('[role="alert"]')?.textContent).toBe(
            'Stop the working chat before switching branches'
        );
        expect(document.querySelector('input[placeholder="Filter branches"]')).not.toBeNull();
    });

    it('closes the picker when the selected chat changes', async () => {
        await start({ switchableWorktree: true });
        await open();
        await press(rowIn('Workspace', 'Branch'));
        await settle();
        expect(document.querySelector('input[placeholder="Filter branches"]')).not.toBeNull();
        await draw(CHECKOUT_CHAT_ID);
        await settle();
        expect(document.querySelector('input[placeholder="Filter branches"]')).toBeNull();
    });

    it('opens the main checkout branch picker directly and keeps Info open', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();
        await press(rowIn('Workspace', 'Branch'));
        await settle();

        expect(dialog()).not.toBeNull();
        expect(document.querySelector('input[placeholder="Filter branches"]')).not.toBeNull();
        expect(document.body.textContent).toContain('New branch…');
        expect(menuLabels()).toEqual([]);
    });

    it('opens one menu only: a right click inside an open menu does not open another', async () => {
        await start();
        await open();
        await press(rowIn('Workspace', 'Folder'));
        await settle();
        expect(document.body.querySelectorAll('[role="menu"]')).toHaveLength(1);

        await rightClick(item('Copy path'));
        await settle();

        expect(document.body.querySelectorAll('[role="menu"]')).toHaveLength(1);
    });

    it('does not open the branch picker for an unborn checkout', async () => {
        await start({
            chat: CHECKOUT_CHAT_ID,
            wrap: base =>
                overrideTransport(base, {
                    getGitStatus: async (...args) => {
                        const status = await base.getGitStatus(...args);

                        return status.isRepository ? { ...status, head: { kind: 'unborn', name: 'main' } } : status;
                    },
                }),
        });
        await open();

        expect(text('Workspace')).toContain('main, no commits yet');
        await press(rowIn('Workspace', 'Branch'));
        expect(document.querySelector('input[placeholder="Filter branches"]')).toBeNull();
    });

    it('closes the pinned folder menu on hovering Branch and waits for a press to open the picker', async () => {
        await start();
        await open();
        const folder = rowIn('Workspace', 'Folder');
        const branch = rowIn('Workspace', 'Branch');
        await press(folder);
        await act(async () => {
            folder.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
            branch.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        });
        expect(folder.getAttribute('aria-expanded')).toBe('false');
        await rightClick(branch);
        expect(menuLabels()).toEqual([]);
        expect(document.querySelector('input[placeholder="Filter branches"]')).toBeNull();
    });

    it('opens the uncommitted scope directly with the keyboard', async () => {
        await start();
        await open();
        const row = rowIn('Workspace', 'Open Changes, 3 uncommitted files');
        expect(row.hasAttribute('aria-haspopup')).toBe(false);
        await act(async () => {
            row.focus();
        });
        await key(row, 'Enter');
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('changes');
        expect(infoPanel()).toBeNull();
    });

    it('opens the branch picker with Enter and returns focus on Escape', async () => {
        await start();
        await open();
        const row = rowIn('Workspace', 'Branch');
        await act(async () => row.focus());
        await key(row, 'Enter');
        await settle();
        const search = document.querySelector<HTMLInputElement>('input[placeholder="Filter branches"]')!;
        await vi.waitFor(() => expect(document.activeElement).toBe(search));
        await key(search, 'Escape');
        await vi.waitFor(() => expect(document.activeElement).toBe(row));
        expect(infoPanel()).not.toBeNull();
    });
});

describe('the rows of the changes group', () => {
    const model = () => {
        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        const key = {
            projectId: FIXTURE_PROJECT_ID,
            folderId: chat.workspace!.folderId,
            workspaceId: chat.workspace!.id,
        };

        return placeChangesOf(store.transport, gitFactsOf(store.transport).of(key));
    };
    const crowded = (base: Transport) =>
        overrideTransport(base, {
            getGitStatus: async (...args) => {
                const status = await base.getGitStatus(...args);

                return status.isRepository && status.base.state === 'ready'
                    ? {
                          ...status,
                          truncated: true,
                          upstream: { name: `origin/${(status.head as { name: string }).name}`, ahead: 9, behind: 0 },
                          base: { ...status.base, ahead: 30 },
                      }
                    : status;
            },
        });
    const noPullRequest = (data: FixtureData) => {
        data.pullRequests[CAR_RENTAL] = { worktree: 'none' };
    };

    it('opens the Changes tab on the scope of the uncommitted files from their row, and on the branch from the branch row', async () => {
        await start();
        await open();
        await openChangesRow(rowIn('Workspace', 'Open Changes, 3 uncommitted files'));

        expect(model().scope).toBe('uncommitted');
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('changes');
        expect(infoPanel()).toBeNull();

        await open();
        await openChangesRow(rowIn('Workspace', 'Open Changes, ') as HTMLButtonElement);
        expect(infoPanel()).toBeNull();
    });

    it('scrolls from the comparison to the commits and opens an uncommitted file from Changed files', async () => {
        const scroll = vi.fn();
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: scroll });
        await start({ wrap: crowded, tweak: noPullRequest });
        await open();
        await press(rowIn('Workspace', 'Compared with main'));
        expect(scroll).toHaveBeenCalledOnce();
        expect((scroll.mock.instances[0] as HTMLElement).contains(block('Commits'))).toBe(true);
        expect(rowIn('Changed files', 'Open src/booking/price.ts in Changes')).toBeTruthy();
        await press(rowIn('Changed files', 'Open notes.md in Changes'));
        expect(model().scope).toBe('all');
        expect(model().revealRequest).toBe('notes.md');
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('changes');
        expect(infoPanel()).toBeNull();
    });

    it('opens the selected commit with the keyboard even when already selected', async () => {
        await start();
        await open();
        const row = rowIn('Commits', 'Open commit Charge a weekend surcharge');
        await act(async () => row.focus());
        await key(row, 'Enter');
        expect(model().scope).toBe(commitScope(FIXTURE_GIT_COMMITS[0]!.sha));
        await act(async () => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
        expect(document.activeElement?.getAttribute('data-drag-hover-key')).toBe('changes');
        await open();
        await press(rowIn('Commits', 'Open commit Charge a weekend surcharge'));
        expect(model().scope).toBe(commitScope(FIXTURE_GIT_COMMITS[0]!.sha));
    });

    it('limits long changed file lists and expands them on request', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        const result = await base.getGitChanges(...args);
                        if (!result.isRepository || args[2] !== 'all') return result;
                        const files = [
                            ...result.files,
                            ...Array.from({ length: 8 }, (_, index) => ({
                                ...result.files[0]!,
                                path: `extra/${index}.txt`,
                            })),
                        ];
                        return { ...result, files, fileCount: files.length };
                    },
                }),
        });
        await open();
        expect(text('Changed files')).not.toContain('7.txt');
        expect(text('Changed files')).toContain('Binary');
        const show = [...block('Changed files').querySelectorAll<HTMLElement>('[role="row"]')].find(button =>
            button.textContent?.includes('Show all')
        )!;
        await act(async () => show.focus());
        await key(show, 'Enter');
        expect(text('Changed files')).toContain('7.txt');
        await key(show, 'Enter');
        await vi.waitFor(() => expect(text('Changed files')).not.toContain('7.txt'));
    });

    it('labels truncated file expansion as Show first N files without a floating note', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        const result = await base.getGitChanges(...args);
                        if (!result.isRepository || args[2] !== 'all') return result;
                        const files = Array.from({ length: 8 }, (_, index) => ({
                            ...result.files[0]!,
                            path: `extra/${index}.txt`,
                        }));
                        return { ...result, files, fileCount: 2068, truncated: true };
                    },
                }),
        });
        await open();
        const section = text('Changed files');
        expect(section).toContain('2068');
        expect(section).toContain('Show first 8 files');
        expect(section).not.toContain('Show all 8 files');
        expect(section).not.toContain('Showing the first files');
    });

    it('keeps commits and expanded files in place when switching chats in the same worktree', async () => {
        await start({
            tweak: data => {
                withFixtureWorktrees(data);
                delete placeOf(data, 'c-10').archivedAt;
            },
        });
        await open();
        const show = [...block('Changed files').querySelectorAll<HTMLElement>('[role="row"]')].find(row =>
            row.textContent?.includes('Show all')
        )!;
        await press(show);
        expect(show.textContent).toBe('Show fewer files');

        const commits = block('Commits');
        const files = block('Changed files');
        const fileRows = [...files.querySelectorAll('[data-diff-row]')];
        expect(fileRows.length).toBeGreaterThan(5);
        const status = vi.spyOn(store.transport, 'getGitStatus');
        const changes = vi.spyOn(store.transport, 'getGitChanges');

        await draw('c-10');
        await settle();

        expect(block('Commits')).toBe(commits);
        expect(block('Changed files')).toBe(files);
        expect([...files.querySelectorAll('[data-diff-row]')]).toEqual(fileRows);
        expect(show.textContent).toBe('Show fewer files');
        expect(show.isConnected).toBe(true);
        expect(status).not.toHaveBeenCalled();
        expect(changes).not.toHaveBeenCalled();

        await draw(CHECKOUT_CHAT_ID);
        await settle();

        expect(files.isConnected).toBe(false);
        expect(changes).toHaveBeenCalledWith(FIXTURE_PROJECT_ID, { folderId: 'fld_car_rental' }, 'all');
    });

    it('does not present file counts from a mismatched comparison', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitChanges: async (...args) => {
                        const result = await base.getGitChanges(...args);
                        return result.isRepository && args[2] === 'all' ? { ...result, from: '0'.repeat(40) } : result;
                    },
                }),
        });
        await open();
        expect(rowIn('Workspace', 'Compared with main')).toBeTruthy();
        expect(text('Changed files')).toContain("Couldn't read changed files");
    });

    it('keeps the uncommitted and upstream actions separate from branch lists', async () => {
        await start({ wrap: crowded, tweak: noPullRequest });
        await open();
        expect(rowIn('Workspace', 'Compared with main').textContent).toContain('30 ahead');
        await openChangesRow(rowIn('Workspace', 'Open Changes, 3+ uncommitted files'));
        expect(model().scope).toBe('uncommitted');
        await open();
        await openChangesRow(rowIn('Workspace', 'Open Changes, 9 commits to push'));
        expect(model().scope).toBe('uncommitted');
    });

    it('preserves rail states alongside combined branch counts', async () => {
        const Rail = observer(function Rail() {
            const changes = useChangesSummary();

            return (
                <ul data-rail>
                    {[changes?.stageLine, changes?.syncLine, changes?.uncommittedLine]
                        .filter(line => line !== undefined)
                        .map(line => (
                            <li key={line}>{line}</li>
                        ))}
                </ul>
            );
        });
        const railLines = () => [...container.querySelectorAll('[data-rail] li')].map(entry => entry.textContent);
        const commitLines = () =>
            [...block('Workspace').querySelectorAll('[role="row"][aria-label^="Open Changes,"]')]
                .map(row => row.textContent ?? '')
                .filter(
                    line =>
                        !/\d+ commits?, \d+ files?|^Last run|^Changes|^Nothing is committed|^Everything is committed/.test(
                            line
                        )
                );
        const drawBoth = async (chatId: string) => {
            await act(async () => store.ui.forProject(FIXTURE_PROJECT_ID).openChat(chatId));
            await act(async () => {
                reactRoot.render(
                    <RootStoreProvider value={store}>
                        <Rail />
                        <Page chatId={chatId} />
                    </RootStoreProvider>
                );
            });
            await settle();
        };

        // A branch with commits that are not in its base and some to push, a tree too big to list: the lines of the tooltip are Info's.
        await start({ wrap: crowded, tweak: noPullRequest, undrawn: true });
        await drawBoth(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await vi.waitFor(() => expect(railLines()).toContain('9 commits to push'));

        expect(railLines()).toEqual(['30 commits not in main', '9 commits to push', '3+ uncommitted files']);
        expect(rowIn('Workspace', 'Compared with main').textContent).toContain('30 ahead');
        expect(commitLines().sort()).toEqual(['3+ uncommitted files', '9 commits to push']);

        // Checks that fail on the open pull request are what the rail's first line says, and Info's changes say it in the same words.
        await start({ undrawn: true });
        await drawBoth(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await vi.waitFor(() => expect(railLines()).toContain('3 uncommitted files'));

        expect(railLines()).toEqual(['Checks are failing on #128', '3 uncommitted files']);
        expect(commitLines().sort()).toEqual([...railLines()].sort());

        // A pull request that only stands open has its line, `Draft pull request #54, checks are running`, in the pull requests group as a row of its own: the changes do not say it twice.
        await start({
            undrawn: true,
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { worktree: 'draft' };
            },
        });
        await drawBoth(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await vi.waitFor(() => expect(railLines()).toContain('3 uncommitted files'));

        const facts = gitFactsOf(store.transport).of({
            projectId: FIXTURE_PROJECT_ID,
            folderId: store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!.folderId,
            workspaceId: store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!.id,
        });
        const summary = changesSummary(facts.status.value, facts.pr)!;

        expect(summary.stage).toBe('pullRequest');
        expect(railLines()).toEqual([summary.stageLine, '3 uncommitted files']);
        expect(commitLines()).toEqual(['3 uncommitted files']);
        expect(text('PRs')).toContain('#54');

        // A clean checkout has no uncommitted row.
        await start({ chat: CHECKOUT_CHAT_ID, undrawn: true });
        await drawBoth(CHECKOUT_CHAT_ID);
        await open();
        expect(railLines()).toEqual([]);
        expect(commitLines()).toEqual([]);
        expect(text('Workspace')).not.toContain('Everything is committed');
    });

    it('shows the number of commits behind the base only in the comparison', async () => {
        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitStatus: async (...args) => {
                        const status = await base.getGitStatus(...args);
                        return status.isRepository && status.base.state === 'ready'
                            ? {
                                  ...status,
                                  upstream: { name: 'origin/clowdy/ab12cd34', ahead: 0, behind: 0 },
                                  base: { ...status.base, behind: 7 },
                              }
                            : status;
                    },
                }),
        });
        await open();
        expect(rowIn('Workspace', 'Compared with main').textContent).toContain('7 behind');
        expect(text('Workspace')).not.toContain('commits to merge from main');
    });
});

describe('the last run in the changes group', () => {
    const withLastRun = (data: FixtureData) => void withFixtureLastRun(data);
    const openLastRun = async () => {
        await start({ chat: FIXTURE_LAST_RUN_CHAT_ID, tweak: withLastRun });
        await open();
        await vi.waitFor(() => expect(rowIn('Workspace', 'Last run')).not.toBeNull());
    };

    it('opens the last run in Changes', async () => {
        await openLastRun();
        expect(lines('Workspace').some(line => line.includes('clowdy/ab12cd34'))).toBe(true);
        expect(rowIn('Workspace', 'Last run')!.hasAttribute('aria-haspopup')).toBe(false);
        await openChangesRow(rowIn('Workspace', 'Last run')!);

        const chat = store.selectedProject!.chats.get(FIXTURE_LAST_RUN_CHAT_ID)!;
        const key = {
            projectId: FIXTURE_PROJECT_ID,
            folderId: chat.workspace!.folderId,
            workspaceId: chat.workspace!.id,
        };
        const changes = placeChangesOf(store.transport, gitFactsOf(store.transport).of(key));

        expect(changes.effectiveScope).toBe(FIXTURE_RUN_SCOPE);
        expect(changes.revealRequest).toBeUndefined();
        expect(store.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('changes');
        expect(infoPanel()).toBeNull();
    });

    it('is not there for a chat whose last run changed nothing', async () => {
        await start({ chat: 'c-12', tweak: withLastRun });
        await open();

        expect(rowIn('Workspace', 'Last run')).toBeNull();
    });
});

describe('the context row', () => {
    const compacts =
        (available: boolean, native = available) =>
        (data: FixtureData) => {
            withContext(92_300, 200_000)(data);

            for (const agent of data.agents) {
                agent.enabled = available;
                agent.status = available ? 'ready' : 'disabled';
                agent.canCompact = native;
            }
        };

    it('uses the Russian context usage and compaction wording in the summary', async () => {
        await start({ tweak: compacts(true) });
        await store.refreshAgents();
        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await open();

        const previous = getLocale();
        try {
            act(() => setLocale('ru'));
            const context = container.querySelector('[role="group"][aria-label="Контекст"]');
            expect(context?.querySelector('[role="meter"]')?.getAttribute('aria-valuetext')).toBe('Использовано 46%');

            const action = context!.querySelector<HTMLButtonElement>('button[aria-label="Сжать контекст"]')!;
            await act(async () => action.focus());
            await vi.waitFor(() => expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('Сжать'));
        } finally {
            act(() => setLocale(previous));
        }
    });

    it('compacts the context as the ring does and says so while it waits, with a bar of the same reading', async () => {
        await start({ tweak: compacts(true) });
        await store.refreshAgents();
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        const command = vi.spyOn(store, 'command');

        await open();

        const row = rowIn('Context usage', 'Compact context')!;

        expect(row).not.toBeNull();
        expect(row.getAttribute('aria-label')).toBe('Compact context');
        expect(row.hasAttribute('disabled')).toBe(false);
        expect(block('Context usage').querySelector('[role="meter"]')!.getAttribute('aria-valuenow')).toBe('46');

        await press(row);

        expect(command).toHaveBeenCalledWith({ type: 'chat.compact', chatId: FIXTURE_WORKSPACE_CHAT_ID });
        // Compacting opens nothing else: Info stays.
        expect(infoPanel()).not.toBeNull();
    });

    it('is off and says the summary is queued while a compact waits in the chat queue, as the ring does', async () => {
        await start({
            tweak: data => {
                compacts(true)(data);
                placeOf(data, FIXTURE_WORKSPACE_CHAT_ID).queue = [
                    {
                        id: 'q-1',
                        mode: 'queue',
                        command: 'compact',
                        text: 'Compact the conversation',
                        content: '/compact',
                        createdAt: 0,
                    },
                ];
            },
        });
        await store.refreshAgents();
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        const command = vi.spyOn(store, 'command');

        await open();

        const row = rowIn('Context usage', 'Compact context')!;

        expect(row).not.toBeNull();
        expect(row.hasAttribute('disabled') || row.getAttribute('aria-disabled') === 'true').toBe(true);
        expect(text('Context usage')).toContain('Summary queued');

        await press(row);

        expect(command).not.toHaveBeenCalled();
    });

    it('offers Compact context even when an enabled agent has no native compact command', async () => {
        await start({ tweak: compacts(true, false) });
        await store.refreshAgents();
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        await open();

        expect(rowIn('Context usage', 'Compact context')).not.toBeNull();
    });

    it('hides the compact button and reason when the agent cannot compact', async () => {
        await start({ tweak: compacts(false) });
        await store.refreshAgents();
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        await open();

        expect(rowIn('Context usage', 'Compact context')).toBeNull();
        expect(text('Context usage')).not.toContain("This agent can't summarize the context");
    });
});

describe('the git of a shut Info panel', () => {
    /** Counts what observes git for the page, and every read of git the page asks the daemon for. */
    const watch = () => {
        const facts = gitFactsOf(store.transport);
        const histories = branchPullRequestsOf(store.transport);
        const counts = { facts: 0, histories: 0 };
        const observeFacts = facts.observe.bind(facts);
        const observeHistory = histories.observe.bind(histories);

        vi.spyOn(facts, 'observe').mockImplementation(key => {
            counts.facts++;

            const release = observeFacts(key);

            return () => {
                counts.facts--;
                release();
            };
        });
        vi.spyOn(histories, 'observe').mockImplementation(key => {
            counts.histories++;

            const release = observeHistory(key);

            return () => {
                counts.histories--;
                release();
            };
        });

        const reads = [
            vi.spyOn(store.transport, 'getGitStatus'),
            vi.spyOn(store.transport, 'getGitChanges'),
            vi.spyOn(store.transport, 'getGitPullRequest'),
            vi.spyOn(store.transport, 'getGitBranchPullRequests'),
        ];

        return { counts, read: () => reads.reduce((sum, spy) => sum + spy.mock.calls.length, 0) };
    };

    it('does not add Info observers while the panel is shut', async () => {
        await start({ undrawn: true });

        const { counts, read } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await settle();

        expect(button()).not.toBeNull();
        expect(counts.facts).toBe(1);
        expect(read()).toBeGreaterThan(0);
    });

    it('observes the place while Info is open and lets it go when it shuts', async () => {
        await start({ undrawn: true });

        const { counts, read } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await vi.waitFor(() => expect(counts).toEqual({ facts: 1, histories: 1 }));
        const baseline = { ...counts };
        await open();

        expect(counts).toEqual({ facts: baseline.facts + 1, histories: baseline.histories + 1 });
        expect(read()).toBeGreaterThan(0);

        await press(button());
        await settle();

        expect(infoPanel()).toBeNull();
        expect(counts).toEqual(baseline);

        const readAfterShutting = read();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await settle();

        expect(read()).toBe(readAfterShutting);
    });

    it('draws the last answer of the place at once when it opens again', async () => {
        let held = false;

        await start({
            wrap: base =>
                overrideTransport(base, {
                    getGitStatus: (...args) =>
                        held ? new Promise<never>(() => undefined) : base.getGitStatus(...args),
                }),
        });
        await open();
        await press(button());

        expect(infoPanel()).toBeNull();

        // The reads of the next opening never end: what is drawn is what the facts kept.
        held = true;
        await press(button());

        expect(text('Workspace')).toContain('clowdy/ab12cd34');
        expect(text('Workspace')).toContain('3 uncommitted files');
    });

    it('lets go of the place of the chat it was drawn for when the page shows another chat, and observes the new one', async () => {
        await start({ undrawn: true });

        const { counts } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await vi.waitFor(() => expect(counts.facts).toBe(2));

        await draw(CHECKOUT_CHAT_ID);
        await settle();

        // Still open, now on the folder's own checkout: one place observed, not two.
        expect(infoPanel()).not.toBeNull();
        await vi.waitFor(() => expect(text('Workspace')).not.toContain('clowdy/ab12cd34'));
        expect(text('Workspace')).toContain('main');
        expect(text('Workspace')).not.toContain('Worktree');
        await vi.waitFor(() => expect(counts.facts).toBe(2));
    });

    it('leaves no observer when the page goes while Info is open', async () => {
        await start({ undrawn: true });

        const { counts } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await vi.waitFor(() => expect(counts.facts).toBe(2));

        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        await settle();

        expect(infoPanel()).toBeNull();
        expect(counts).toEqual({ facts: 0, histories: 0 });
    });
});

describe('the servers of a shut Info panel', () => {
    it('observes and reads the place’s servers only while Info is open', async () => {
        await start({ undrawn: true });

        const servers = serversOf(store.transport);
        const observe = servers.observe.bind(servers);
        let observers = 0;

        vi.spyOn(servers, 'observe').mockImplementation(key => {
            observers++;

            const release = observe(key);

            return () => {
                observers--;
                release();
            };
        });

        const read = vi.spyOn(store.transport, 'listServers');

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await settle();

        expect({ observers, reads: read.mock.calls.length }).toEqual({ observers: 0, reads: 0 });

        await open();

        expect(observers).toBe(1);
        expect(read).toHaveBeenCalled();

        await press(button());
        await settle();

        expect(infoPanel()).toBeNull();
        expect(observers).toBe(0);
    });
});

describe('the context meter', () => {
    it('names the meter and gives it the reading', async () => {
        await start({ tweak: withContext(92_300, 200_000) });
        await open();

        const meter = block('Context usage').querySelector('[role="meter"]')!;

        expect(meter.getAttribute('aria-label')).toBe('Context used');
        expect(meter.getAttribute('aria-valuetext')).toBe('46% full');
    });
});
