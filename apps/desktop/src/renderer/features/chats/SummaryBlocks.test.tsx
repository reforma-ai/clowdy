// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    FIXTURE_WORKTREE_PATH,
    type FixtureData,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { type Transport, TransportError } from '../../daemon/transport';
import { tildePath } from '../../shared/displayPath';
import { RootStore, RootStoreProvider } from '../../stores';
import { branchPullRequestsOf } from '../changes/branchPullRequests';
import { gitFactsOf } from '../changes/gitFacts';
import { openEffects } from '../openWith';
import { currentPlace } from '../sidePanel/currentPlace';
import { ConversationHeader } from './ConversationHeader';

import type { KeyValueStorage } from '../../stores/storage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest: the popover's content and its blocks are, to follow the facts they read.
vi.mock('./SummaryContent', async importOriginal => ({
    SummaryContent: observer((await importOriginal<typeof import('./SummaryContent')>()).SummaryContent),
}));
vi.mock('./SummaryBlocks', async importOriginal => {
    const actual = await importOriginal<typeof import('./SummaryBlocks')>();

    return {
        ...actual,
        SummaryEnvironment: observer(actual.SummaryEnvironment),
        SummaryContext: observer(actual.SummaryContext),
        SummaryChanges: observer(actual.SummaryChanges),
        SummaryPullRequests: observer(actual.SummaryPullRequests),
    };
});
vi.mock('../changes/PullRequestChip', async importOriginal => ({
    PullRequestChip: observer((await importOriginal<typeof import('../changes/PullRequestChip')>()).PullRequestChip),
}));

/*
 * The blocks of the chat summary that tell where the chat works and in what state it is, on the fixture project. c-9 works in the worktree of Car Rental that the fixture lists (two
 * commits ahead of origin/main and one behind, three files not committed, an open pull request #128 with a title and checks), c-1 in the folder's own checkout, clean on `main`, with no
 * pull request.
 */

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
}

const settle = async () => {
    for (let round = 0; round < 4; round++)
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });
};
const draw = (chatId: string) =>
    act(async () => {
        const project = store.selectedProject!;
        const chat = project.chats.get(chatId)!;

        reactRoot.render(
            <RootStoreProvider value={store}>
                <ConversationHeader
                    chat={chat}
                    run={chat.orchestratorRunId ? project.runs.get(chat.orchestratorRunId) : undefined}
                />
            </RootStoreProvider>
        );
    });
const start = async ({ chat = FIXTURE_WORKSPACE_CHAT_ID, tweak, wrap, undrawn }: Start = {}) => {
    const data = withFixtureWorkspace(createFixtureData());

    tweak?.(data);

    const base = new FixtureTransport({ data });

    // A page of its own for each start, so a popover left open by the one before is gone.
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
const button = () => container.querySelector<HTMLButtonElement>('button[aria-label="Chat summary"]')!;
const popover = () => document.body.querySelector<HTMLElement>('[data-placement]');
const dialog = () => document.body.querySelector<HTMLElement>('[role="dialog"][aria-label="Chat summary"]');
const key = (target: Element, name: string) =>
    act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true }));
        target.dispatchEvent(new KeyboardEvent('keyup', { key: name, bubbles: true }));
    });
/** Opens the popover and waits for the facts of the place to be read. */
const open = async () => {
    await press(button());
    await settle();
};
const block = (name: string) =>
    popover()?.querySelector<HTMLElement>(`[role="group"][aria-label="${name}"]`) as HTMLElement;
const text = (name: string) => block(name)?.textContent ?? '';
const lines = (name: string) =>
    [...block(name).children].map(child => child.textContent).filter((line): line is string => Boolean(line));
/** Everything the three git blocks say, for a state that all of them name. */
const gitText = () => ['Environment', 'Changes', 'Pull requests of the branch'].map(text);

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
    vi.restoreAllMocks();
});

describe('the environment block', () => {
    it('names the space, the folder with its path and the branch of a chat in a worktree, with the Worktree badge', async () => {
        await start();
        await open();

        const environment = block('Environment');

        expect(environment).not.toBeNull();
        expect(text('Environment')).toContain('Car Rental');
        // The home folder is `~` where the path allows it.
        expect(tildePath(FIXTURE_WORKTREE_PATH, HOME).startsWith('~/')).toBe(true);
        expect(text('Environment')).toContain(tildePath(FIXTURE_WORKTREE_PATH, HOME));
        expect(text('Environment')).not.toContain(HOME);
        expect(text('Environment')).toContain('clowdy/ab12cd34');
        expect(text('Environment')).toContain('Worktree');
        expect(text('Environment')).toContain('2 ahead, 1 behind origin/main');
    });

    it('has no Worktree badge for a chat in the folder own checkout', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();

        expect(text('Environment')).toContain('~/car-rental');
        expect(text('Environment')).toContain('main');
        expect(text('Environment')).not.toContain('Worktree');
        expect(text('Environment')).toContain('Even with origin/main');
    });

    it('says a place that is no repository is none, and a worktree that is not made yet is not', async () => {
        await start({ tweak: noRepository });
        await open();

        expect(text('Environment')).toContain('Not a git repository');
        expect(text('Environment')).not.toContain('origin/main');

        await start({ tweak: worktreeNotMade });
        await open();

        expect(text('Environment')).toContain('Worktree not made yet');
        // Until it is made the chat stands in the folder, which is the path the block shows.
        expect(text('Environment')).toContain('~/car-rental');
        expect(text('Environment')).not.toContain(tildePath(FIXTURE_WORKTREE_PATH, HOME));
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

        expect(text('Environment')).toContain('clowdy/ab12cd34');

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
        expect(text('Environment')).toContain('clowdy/ab12cd34');
        expect(text('Environment')).not.toContain("Couldn't read");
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

        expect(text('Environment')).toContain("Couldn't read the branch");
        expect(text('Changes')).toContain("Couldn't read the changes");
    });
});

describe('the context block', () => {
    it('shows the percent, the tokens, a bar of the same number and the model, as the ring has them', async () => {
        await start({ tweak: withContext(92_300, 200_000) });
        await open();

        expect(text('Context')).toContain('46% full');
        expect(text('Context')).toContain('~92.3K / 200K');

        const meter = block('Context').querySelector('[role="meter"]')!;

        expect(meter.getAttribute('aria-valuenow')).toBe('46');
        expect(meter.getAttribute('data-tone')).toBe('primary');

        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;

        expect(chat.model).toBeDefined();
        expect(text('Context').length).toBeGreaterThan('Context46% full~92.3K / 200K'.length);
    });

    it('takes the warning and the danger tone from the same percents as the ring', async () => {
        await start({ tweak: withContext(170_000, 200_000) });
        await open();

        expect(text('Context')).toContain('85% full');
        expect(block('Context').querySelector('[role="meter"]')!.getAttribute('data-tone')).toBe('warning');

        await start({ tweak: withContext(190_000, 200_000) });
        await open();

        expect(text('Context')).toContain('95% full');
        expect(block('Context').querySelector('[role="meter"]')!.getAttribute('data-tone')).toBe('danger');
    });

    it('says there is no reading yet, with no bar, for an orchestrator that has not reported its window', async () => {
        await start();
        await open();

        expect(text('Context')).toContain('No reading yet');
        expect(block('Context').querySelector('[role="meter"]')).toBeNull();
    });
});

describe('the changes block', () => {
    it('counts the files not committed and what is committed on the branch, and opens the Changes tab on a press', async () => {
        await start();
        await open();

        expect(text('Changes')).toContain('3 uncommitted files');
        expect(text('Changes')).toMatch(/\d+ files on the branch/);
        expect(text('Changes')).toMatch(/\+\d+/);
        expect(text('Changes')).toMatch(/−\d+/);

        const ui = store.ui.forProject(FIXTURE_PROJECT_ID);
        const chat = store.selectedProject!.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!;
        const panelPlace = { folder: store.selectedProject!.project.folders[0]! };

        // The chat is the open one, another place stands in the panel for Files and the terminal, and the panel is shut.
        act(() => ui.openChat(chat.id));
        act(() => ui.setSidePanelPlace(panelPlace));
        act(() => ui.closeSidePanel());

        await press(block('Changes').querySelector('button')!);

        expect(ui.sidePanelOpen).toBe(true);
        expect(ui.sidePanelTab).toBe('changes');
        // The Changes tab shows the place of the open chat, which is what the block counted; the place the person put in the panel is theirs and stays.
        expect(currentPlace(store.selectedProject!, ui).workspace?.id).toBe(chat.workspace!.id);
        expect(ui.sidePanelPlace).toBe(panelPlace);
        expect(popover()).toBeNull();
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

        expect(text('Changes')).toContain('3+ uncommitted files');
    });

    it('says nothing is changed for a clean checkout', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();

        expect(text('Changes')).toContain('Everything is committed');
        expect(text('Changes')).toContain('Nothing is committed on the branch yet');
    });

    it('says why there is nothing to count for a place that is no repository and a worktree that is not made', async () => {
        await start({ tweak: noRepository });
        await open();

        expect(lines('Changes')).toEqual(['Changes', 'Not a git repository']);
        expect(block('Changes').querySelector('button')).toBeNull();

        await start({ tweak: worktreeNotMade });
        await open();

        expect(lines('Changes')).toEqual(['Changes', 'No changes until the worktree is made']);
    });
});

describe('the pull requests block', () => {
    const rows = () => [...block('Pull requests of the branch').querySelectorAll('[role="row"]')];

    it('lists the branch pull request with its state, title, number and checks, and opens it on GitHub, shutting the popover', async () => {
        await start();
        await open();

        expect(rows()).toHaveLength(1);
        expect(rows()[0]!.textContent).toContain('Charge a weekend surcharge');
        expect(rows()[0]!.textContent).toContain('PR #128');
        expect(rows()[0]!.getAttribute('aria-label')).toContain('Open pull request 128 on GitHub: Open');
        expect(rows()[0]!.querySelector('svg[data-state="open"]')).not.toBeNull();
        expect(rows()[0]!.querySelector('[data-check="failed"]')).not.toBeNull();
        expect(rows()[0]!.querySelector('[data-check="passed"]')).not.toBeNull();

        await press(rows()[0]!);

        expect(opened).toEqual(['https://github.com/acme/car-rental/pull/128']);
        expect(popover()).toBeNull();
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

    it('says plainly that the branch has none', async () => {
        await start({ chat: CHECKOUT_CHAT_ID });
        await open();

        expect(rows()).toHaveLength(0);
        expect(lines('Pull requests of the branch')).toEqual(['Pull requests', 'No pull request']);
    });

    it('says why a place on a detached HEAD has no pull request', async () => {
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

        expect(text('Environment')).toContain('Detached at abcdef1');
        expect(rows()).toHaveLength(0);
        expect(lines('Pull requests of the branch')).toEqual([
            'Pull requests',
            'No pull request while no branch is checked out',
        ]);
    });

    it('says what the Changes tab says when gh is missing or signed out', async () => {
        const script = (worktree: 'no_gh' | 'not_signed_in') => (data: FixtureData) => {
            data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree };
        };

        await start({ tweak: script('not_signed_in') });
        await open();
        expect(text('Pull requests of the branch')).toContain('Sign in with gh');

        await start({ tweak: script('no_gh') });
        await open();
        expect(text('Pull requests of the branch')).toContain('Install gh to see pull requests');
    });

    it('says when nothing could be read, and when the place has no repository or no worktree yet', async () => {
        await start({
            tweak: data => {
                data.pullRequests[CAR_RENTAL] = { checkout: 'none', worktree: 'unavailable' };
            },
        });
        await open();

        expect(rows()).toHaveLength(0);
        expect(text('Pull requests of the branch')).toContain("Couldn't read pull requests");

        await start({ tweak: noRepository });
        await open();
        expect(text('Pull requests of the branch')).toContain('Not a git repository');

        await start({ tweak: worktreeNotMade });
        await open();
        expect(text('Pull requests of the branch')).toContain('No pull request until the worktree is made');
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
        expect(rows()[0]!.textContent).toContain('Charge a weekend surcharge');
    });
});

describe('the git of a shut popover', () => {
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

    it('leaves no observer and asks the daemon for no git while the header is drawn and the popover is shut', async () => {
        await start({ undrawn: true });

        const { counts, read } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await settle();

        expect(button()).not.toBeNull();
        expect(counts).toEqual({ facts: 0, histories: 0 });
        expect(read()).toBe(0);
    });

    it('observes the place while the popover is open and lets it go when it shuts', async () => {
        await start({ undrawn: true });

        const { counts, read } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await open();

        expect(counts).toEqual({ facts: 1, histories: 1 });
        expect(read()).toBeGreaterThan(0);

        await press(button());
        await settle();

        expect(popover()).toBeNull();
        expect(counts).toEqual({ facts: 0, histories: 0 });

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

        expect(popover()).toBeNull();

        // The reads of the next opening never end: what is drawn is what the facts kept.
        held = true;
        await press(button());

        expect(text('Environment')).toContain('clowdy/ab12cd34');
        expect(text('Changes')).toContain('3 uncommitted files');
    });

    it('lets go of the place of the chat it was drawn for when the page shows another chat, and observes the new one', async () => {
        await start({ undrawn: true });

        const { counts } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await vi.waitFor(() => expect(counts).toEqual({ facts: 1, histories: 1 }));

        await draw(CHECKOUT_CHAT_ID);
        await settle();

        // Still open, now on the folder's own checkout: one place observed, not two.
        expect(popover()).not.toBeNull();
        await vi.waitFor(() => expect(text('Environment')).toContain('Even with origin/main'));
        expect(text('Environment')).not.toContain('Worktree');
        await vi.waitFor(() => expect(counts).toEqual({ facts: 1, histories: 1 }));
    });

    it('leaves no observer when the page goes while the popover is open', async () => {
        await start({ undrawn: true });

        const { counts } = watch();

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        await open();
        await vi.waitFor(() => expect(counts).toEqual({ facts: 1, histories: 1 }));

        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        await settle();

        expect(popover()).toBeNull();
        expect(counts).toEqual({ facts: 0, histories: 0 });
    });
});

describe('the button and the popover for the keyboard', () => {
    it('opens from the keyboard, takes the focus in and gives it back to the button on Escape', async () => {
        await start();

        const trigger = button();

        expect(trigger.getAttribute('aria-expanded')).toBe('false');

        trigger.focus();
        await key(trigger, 'Enter');
        await vi.waitFor(() => expect(dialog()).not.toBeNull());
        await vi.waitFor(() => expect(dialog()!.contains(document.activeElement)).toBe(true));

        expect(trigger.getAttribute('aria-expanded')).toBe('true');

        await key(document.activeElement!, 'Escape');
        await vi.waitFor(() => expect(dialog()).toBeNull());
        await vi.waitFor(() => expect(document.activeElement).toBe(trigger));

        expect(trigger.getAttribute('aria-expanded')).toBe('false');
    });

    it('names the meter and gives it the reading', async () => {
        await start({ tweak: withContext(92_300, 200_000) });
        await open();

        const meter = block('Context').querySelector('[role="meter"]')!;

        expect(meter.getAttribute('aria-label')).toBe('Context used');
        expect(meter.getAttribute('aria-valuetext')).toBe('46% full');
    });
});
