// @vitest-environment happy-dom
import { docMentions, emptyComposerDoc } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_APPROVALS_CHAT_ID,
    FIXTURE_FORK_CHAT_ID,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    type FixtureData,
    type FixtureSetupScript,
    withFixtureApprovals,
    withFixtureFork,
    withFixtureSetup,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { SWIPE } from '../../stream/swipeReply';
import { filesStoreOf } from '../files/useFilesStore';
import { ChatView } from './ChatView';
import styles from './ConversationView.module.css';
import { docOfMessage, draftOf, dropDraft, editDraftKey, messageOf, saveDraft } from './composerDrafts';
import { filesOf, setFiles } from './composerFiles';
import { dropReplyQuote } from './composerQuotes';
import { hasQuestionDraftForChat } from './questionDraftStatus';
import { swipeToReply } from './swipeReplyPreference';
import { questionNoteKey } from './useOwnAnswer';

import type { Attachment, CommandResult, StreamItem, StreamItemBody } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { ReactNode } from 'react';
import type { KeyValueStorage } from '../../stores/storage';

// `Modal` cannot load under the desktop's Vitest (decorators), and no confirmation is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
// Streamdown highlights code with Shiki, whose WebAssembly cannot load under happy-dom and fails after the test that drew a fence; the messages' words are what is checked here.
vi.mock('../../stream/Markdown', () => ({ Markdown: ({ text }: { text: string }) => <div>{text}</div> }));
vi.mock('@clowdy/components/Toast', () => ({
    toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn(), info: vi.fn(), show: vi.fn() },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * ChatView on the fixture project: c-1 ran on Claude Code (orchestrator r-orch-1), c-4 has no orchestrator yet. The test build has no
 * MobX observer plugin, so the view is drawn again by hand after a change, as the observer does in the app.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
let data: FixtureData;
let transport: FixtureTransport;

const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const chatOf = (id: string) => store.selectedProject!.chats.get(id)!;

const render = (chatId: string, controls?: ReactNode) =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <ChatView key={chatId} chat={chatOf(chatId)} controls={controls} />
            </RootStoreProvider>
        );
    });

/** Draws the chat, then again once its messages have been fetched. */
async function draw(chatId: string, controls?: ReactNode) {
    await render(chatId, controls);
    await render(chatId, controls);
}

const field = () => container.querySelector('[contenteditable="true"]');
const notice = () => container.querySelector<HTMLElement>('[aria-label="This chat is read only"]');
const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(candidate => candidate.textContent === label);
// The notice's own buttons: the strip of the chat's working agents above it has a Stop per agent.
const noticeButton = (label: string) =>
    [...(notice()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
        candidate => candidate.textContent === label
    );

/** Starts the store on the fixtures, with the agents read, after `change` has had its say about them. */
async function start(change?: (agents: FixtureData['agents']) => void, tweak?: (data: FixtureData) => void) {
    data = createFixtureData();
    change?.(data.agents);
    tweak?.(data);
    transport = new FixtureTransport({ data });
    store = new RootStore(transport, { storage: memoryStorage() });
    await store.load();
    await store.refreshAgents();
}

/** Switches Claude Code off the way the daemon reports it. */
const claudeOff = (agents: FixtureData['agents']) => {
    const claude = agents.find(agent => agent.id === 'claude')!;

    claude.enabled = false;
    claude.status = 'disabled';
};

/** Switches Claude Code off and leaves no other provider that could take the chat over, so the message box gives way to the notice. */
const noProviderLeft = (agents: FixtureData['agents']) => {
    claudeOff(agents);

    for (const agent of agents) if (agent.id !== 'claude') agent.status = 'missing';
};

/** An event the way a browser makes it while files are dragged: the transfer lists `Files`. */
function dragEvent(type: string, files: File[] = []) {
    const event = new Event(type, { bubbles: true, cancelable: true });

    Object.defineProperty(event, 'dataTransfer', { value: { types: ['Files'], files, items: [], dropEffect: 'none' } });

    return event;
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
    vi.unstubAllGlobals();
});

describe('the composer overlay', () => {
    it('sends the visible document and cursor as context with a chat message', async () => {
        await start();
        ui().openChat('c-2');
        store.ui.setWindowFitsHalf(true);
        const project = store.selectedProject!;
        const place = { folder: project.project.folders[0]! };
        const manager = await filesStoreOf(store).startedManagerOf(project.id, place, 'docs');
        const doc = await manager.open('.clowdy/docs/decisions/pricing.md');
        doc!.setView('source');
        doc!.select({ from: { line: 2, column: 1 } });
        ui().openSidePanelTab('docs');
        await draw('c-2');
        const send = vi.spyOn(store, 'command');
        await act(async () =>
            (field() as HTMLElement & { editor: Editor }).editor.commands.insertContent('Check this')
        );
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());
        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'chat.send',
                text: 'Check this',
                editorContext: {
                    path: `${place.folder.path}/.clowdy/docs/decisions/pricing.md`,
                    lines: { kind: 'cursor', from: 2, to: 2 },
                    dirty: false,
                },
            }),
            'local'
        );
        filesStoreOf(store).dispose();
    });
    it('measures both the overlay and the message box edge as banners grow, scroll and collapse', async () => {
        const observers: { callback: ResizeObserverCallback; targets: Element[]; disconnected: boolean }[] = [];
        vi.stubGlobal(
            'ResizeObserver',
            class {
                entry: (typeof observers)[number];
                constructor(callback: ResizeObserverCallback) {
                    this.entry = { callback, targets: [], disconnected: false };
                    observers.push(this.entry);
                }
                observe(target: Element) {
                    this.entry.targets.push(target);
                }
                unobserve() {}
                disconnect() {
                    this.entry.disconnected = true;
                }
            }
        );
        await start();
        await draw('c-1', <span>Controls</span>);

        const overlay = container.querySelector<HTMLElement>(`.${styles.overlay}`)!;
        const banners = overlay.firstElementChild!.firstElementChild as HTMLElement;
        const observer = observers.find(candidate => candidate.targets.includes(overlay))!;
        expect(observer.targets).toContain(overlay.firstElementChild);
        expect(observer.targets).toContain(banners);
        const inset = (property = '--composer-inset') =>
            container.querySelector<HTMLElement>('[style*="--composer-inset"]')!.style.getPropertyValue(property);
        const surfaceInset = () => inset('--composer-surface-inset');
        expect(inset()).toBe('0px');
        expect(overlay.contains(field())).toBe(true);
        expect(overlay.textContent).toContain('Controls');

        let height = 143.5;
        let bannerBottom = 38;
        vi.spyOn(overlay, 'getBoundingClientRect').mockImplementation(() => ({ height, bottom: height }) as DOMRect);
        vi.spyOn(banners, 'getBoundingClientRect').mockImplementation(() => ({ bottom: bannerBottom }) as DOMRect);
        const resize = () => act(async () => observer.callback([], {} as ResizeObserver));
        await resize();
        expect(inset()).toBe('143.5px');
        expect(surfaceInset()).toBe('105.5px');

        height = 381.25;
        bannerBottom = 275.75;
        await resize();
        expect(inset()).toBe('381.25px');
        expect(surfaceInset()).toBe('105.5px');

        // A banner can change size even if the overlay is already at its maximum height.
        bannerBottom = 250;
        await resize();
        expect(surfaceInset()).toBe('131.25px');

        // A tall overlay follows its bottom as it grows, but does not pull a person away from a panel they scrolled up to.
        Object.defineProperty(overlay, 'scrollHeight', { configurable: true, value: 500 });
        Object.defineProperty(overlay, 'clientHeight', { configurable: true, value: 200 });
        await resize();
        expect(overlay.scrollTop).toBe(500);
        await act(async () => {
            overlay.scrollTop = 50;
            bannerBottom = 300;
            overlay.dispatchEvent(new Event('scroll', { bubbles: true }));
        });
        expect(surfaceInset()).toBe('81.25px');
        await resize();
        expect(overlay.scrollTop).toBe(50);

        await act(async () => {
            const claude = store.agents.find(agent => agent.id === 'claude')!;
            claude.enabled = false;
            claude.status = 'disabled';
        });
        await render('c-1');
        expect(overlay.contains(notice())).toBe(true);
        height = 77.75;
        bannerBottom = 0;
        await resize();
        expect(inset()).toBe('77.75px');
        expect(surfaceInset()).toBe('77.75px');

        await render('c-2');
        expect(observer.disconnected).toBe(true);
    });
});

describe('the line under the message box', () => {
    const line = () => container.querySelector<HTMLElement>('[data-testid="line"]');

    it('holds what the caller gives it, below the message box', async () => {
        await start();
        await draw('c-1', <span data-testid="line">Where it works</span>);

        expect(line()?.textContent).toBe('Where it works');
        expect(field()!.compareDocumentPosition(line()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('is there under the notice of a chat that is read only, and not there when the caller gives nothing', async () => {
        await start(claudeOff);
        await draw('c-1', <span data-testid="line">Where it works</span>);

        expect(notice()).not.toBeNull();
        expect(notice()!.compareDocumentPosition(line()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        await draw('c-1');

        expect(line()).toBeNull();
    });
});

describe('following sent messages', () => {
    it('leaves the position alone when an empty message is submitted', async () => {
        await start();
        await draw('c-2');
        const scroll = container.querySelector<HTMLElement>('[data-stick-at-bottom]')!;
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 2000 });
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 400 });
        scroll.scrollTop = 100;
        await act(async () => scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })));
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        await act(async () =>
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        );
        expect(scroll.scrollTop).toBe(100);
    });

    it('returns to the latest messages when the person sends after scrolling up', async () => {
        await start();
        await draw('c-2');
        const scroll = container.querySelector<HTMLElement>('[data-stick-at-bottom]')!;
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 2000 });
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 400 });
        scroll.scrollTop = 100;
        await act(async () => scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true })));
        await act(async () => scroll.dispatchEvent(new Event('scroll')));
        expect(scroll.scrollTop).toBe(100);
        await act(async () => {
            (field() as HTMLElement & { editor: Editor }).editor.commands.insertContent('A long message '.repeat(80));
        });
        await act(async () =>
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        );
        expect(scroll.scrollTop).toBe(2000);
        expect(scroll.dataset.stickAtBottom).toBe('true');
    });
});

describe('git over the message box', () => {
    const withPullRequest = (data: FixtureData) => {
        data.pullRequests['/Users/dev/car-rental'] = { checkout: 'open' };
    };

    it('has no plate of the pull request or of the changes against the base, whatever the branch has', async () => {
        await start(undefined, withPullRequest);
        await draw('c-1');
        await render('c-1');

        expect(container.querySelector('[aria-label="Pull request and changes"]')).toBeNull();
        const overlay = container.querySelector(`.${styles.overlay}`)!;
        expect(overlay.textContent).not.toContain('Files changed');
        expect(overlay.textContent).not.toContain('PR #128');
    });
});

describe('a chat on a provider that cannot run', () => {
    it('shows the notice in place of the message box and keeps the conversation readable', async () => {
        await start(noProviderLeft);
        await draw('c-1');

        expect(notice()).not.toBeNull();
        expect(notice()!.textContent).toContain('Claude Code is turned off in Clowdy');
        expect(notice()!.textContent).toContain('The conversation stays readable');
        expect(field()).toBeNull();
        expect(button('Hand off to a new chat')).toBeDefined();
        expect(button('Open Providers')).toBeDefined();

        // The messages are still there, above the notice.
        expect(container.textContent).toContain('Simplify the booking flow: one form instead of three steps');
        expect(container.textContent).toContain('A sub-agent is on the form');
    });

    it('keeps the message box under the notice while another provider can take the chat over', async () => {
        await start(claudeOff);
        await draw('c-1');

        expect(notice()!.textContent).toContain('Claude Code is turned off in Clowdy');
        expect(field()).not.toBeNull();
    });

    it('says why for each reason', async () => {
        await start(agents => {
            agents.find(agent => agent.id === 'claude')!.signIn = { status: 'signed-out', checkedAt: 1 };
        });
        await draw('c-1');

        expect(notice()!.textContent).toContain('Claude Code is not signed in');
    });

    it('opens Settings on Providers from Open Providers', async () => {
        await start(claudeOff);
        await draw('c-1');

        expect(store.ui.settingsOpen).toBe(false);

        await act(async () => button('Open Providers')!.click());

        expect(store.ui.settingsOpen).toBe(true);
        expect(store.ui.settingsPage).toBe('providers');
    });

    it('opens the new-chat page with a bounded reference from Hand off to a new chat', async () => {
        await start(claudeOff);
        await draw('c-1');

        expect(ui().draft).toBe(false);

        await act(async () => button('Hand off to a new chat')!.click());

        await vi.waitFor(() => expect(ui().draft).toBe(true));
        expect(ui().pendingFiles).toEqual([]);
        const text = messageOf(ui().newChatDrafts.get(ui().draftId!)!.doc);
        expect(text).toContain('`c-1`');
        expect(docMentions(ui().newChatDrafts.get(ui().draftId!)!.doc)[0]?.data).toMatchObject({
            through: expect.any(String),
            checkpoint: expect.any(String),
        });
    });

    it('takes no files: no veil while files are dragged over, and a drop or a paste adds nothing', async () => {
        await start(noProviderLeft);
        await draw('c-1');

        const zone = notice()!.closest('[class*="zone"]')!;
        const file = new File(['a'], 'a.txt');

        await act(async () => void zone.dispatchEvent(dragEvent('dragenter')));

        expect(container.textContent).not.toContain('Drop files');

        const drop = dragEvent('drop', [file]);

        await act(async () => void zone.dispatchEvent(drop));

        expect(container.textContent).not.toContain('a.txt');
        expect(drop.defaultPrevented).toBe(false);
    });

    it('is a named region whose message is announced and whose buttons come in the order of their weight', async () => {
        await start(claudeOff);
        await draw('c-1');

        expect(notice()!.tagName).toBe('SECTION');

        // Only the words are the live part: a button that starts to spin or a Stop that comes and goes is not read out again.
        const announced = notice()!.querySelector('[role="status"]')!;

        expect(announced.textContent).toContain('Claude Code is turned off in Clowdy');
        expect(announced.querySelector('button')).toBeNull();

        // The buttons are named by their words, and the first one to reach with the keyboard is the way on the owner asked for.
        expect([...notice()!.querySelectorAll('button')].map(candidate => candidate.textContent)).toEqual([
            'Hand off to a new chat',
            'Open Providers',
            'Stop',
        ]);
    });

    it('offers Stop while the orchestrator still works, and sends the same command as the message box', async () => {
        await start(claudeOff);
        await draw('c-1');

        const command = vi.spyOn(store, 'command');

        expect(store.selectedProject!.runs.get('r-orch-1')!.status).toBe('running');

        await act(async () => noticeButton('Stop')!.click());

        expect(command).toHaveBeenCalledWith({ type: 'run.cancel', runId: 'r-orch-1' });

        // The run ends, and the way to stop it goes with it.
        await draw('c-1');

        expect(noticeButton('Stop')).toBeUndefined();
        expect(button('Hand off to a new chat')).toBeDefined();
    });

    it('has no Stop when the orchestrator is not working', async () => {
        await start(claudeOff, fixtures => {
            fixtures.runs.find(run => run.id === 'r-orch-1')!.status = 'succeeded';
        });
        await draw('c-1');

        expect(notice()).not.toBeNull();
        expect(noticeButton('Stop')).toBeUndefined();
    });

    it('does not take the person to the new-chat page when they left the chat while the hand-off was loading', async () => {
        await start(claudeOff);

        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });

        // Only the chat's own stream is held: the strip above the notice reads the streams of the agents at work.
        vi.spyOn(transport, 'getItems').mockImplementation(async (...args) => {
            if ('runId' in args[0] && args[0].runId === 'r-orch-1') await gate;

            return FixtureTransport.prototype.getItems.apply(transport, args);
        });

        await render('c-1');
        await act(async () => button('Hand off to a new chat')!.click());
        // On to another chat before the conversation has come.
        await render('c-3');
        await act(async () => release());

        expect(ui().draft).toBe(false);
        expect(ui().pendingFiles).toEqual([]);
    });

    it('brings the message box back when the person has signed in again, on the next reading of the agents', async () => {
        await start(agents => {
            agents.find(agent => agent.id === 'claude')!.signIn = { status: 'signed-out', checkedAt: 1 };
        });
        await draw('c-1');

        expect(notice()!.textContent).toContain('Claude Code is not signed in');

        data.agents.find(agent => agent.id === 'claude')!.signIn = {
            status: 'signed-in',
            account: { email: 'dev@example.com' },
            checkedAt: 2,
        };
        await act(async () => store.refreshAgents());
        await draw('c-1');

        expect(notice()).toBeNull();
        expect(field()).not.toBeNull();
    });

    it('brings the message box back when the provider is switched on again', async () => {
        await start(noProviderLeft);
        await draw('c-1');

        expect(field()).toBeNull();

        await act(async () => {
            await store.command({ type: 'agent.update', id: 'claude', enabled: true });
            await store.refreshAgents();
        });
        await draw('c-1');

        expect(notice()).toBeNull();
        expect(field()).not.toBeNull();
    });
});

describe('a chat that can be written to', () => {
    it('shows the message box and no notice when the provider is ready', async () => {
        await start();
        await draw('c-1');

        expect(notice()).toBeNull();
        expect(field()).not.toBeNull();
    });

    it('does not flash the notice while the agents are still loading', async () => {
        await start(claudeOff);
        store.agentsStatus = 'loading';
        await draw('c-1');

        expect(notice()).toBeNull();
        expect(field()).not.toBeNull();
    });

    it('keeps the message box for a chat with no orchestrator yet, whatever its provider', async () => {
        await start(agents => {
            claudeOff(agents);
            agents.find(agent => agent.id === 'codex')!.status = 'missing';
        });
        await draw('c-4');

        expect(notice()).toBeNull();
        expect(field()).not.toBeNull();
    });
});

describe('a worktree setup that failed', () => {
    const button = (text: string) =>
        [...container.querySelectorAll('button')].find(candidate => candidate.textContent === text);
    const failing = (script: FixtureSetupScript) => (fixture: FixtureData) => {
        withFixtureSetup(withFixtureWorkspace(fixture), script);
    };

    it('is tried again from its card, for the same message', async () => {
        await start(undefined, failing('failed'));
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        const command = vi.spyOn(store, 'command');

        expect(container.querySelector('[role="alert"]')).toBeNull();
        await act(async () => button('Try again')!.click());
        expect(command).toHaveBeenCalledWith(
            { type: 'chat.retrySetup', chatId: FIXTURE_WORKSPACE_CHAT_ID },
            store.daemonIdForTransport(transport)
        );

        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        expect(button('Try again')).toBeUndefined();
        expect(container.textContent?.split('Add the weekend surcharge')).toHaveLength(2);
        expect(container.textContent).toContain('Prepared the worktree');
    });

    it('is left out by Continue anyway, which only a failed command offers', async () => {
        await start(undefined, failing('failed'));
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        const command = vi.spyOn(store, 'command');

        await act(async () => button('Continue anyway')!.click());
        expect(command).toHaveBeenCalledWith(
            {
                type: 'chat.retrySetup',
                chatId: FIXTURE_WORKSPACE_CHAT_ID,
                skipFailed: true,
            },
            store.daemonIdForTransport(transport)
        );
        await draw(FIXTURE_WORKSPACE_CHAT_ID);
        expect(container.textContent).toContain('Prepared without setup');
    });

    it('offers only another try when there is no worktree to go on in', async () => {
        await start(undefined, failing('blocked'));
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        expect(button('Try again')).toBeDefined();
        expect(button('Continue anyway')).toBeUndefined();
    });

    it('offers nothing through a relay that does not know the command', async () => {
        await start(undefined, failing('failed'));
        Object.defineProperty(store.transport, 'capabilities', { value: { setupRetry: false }, configurable: true });
        await draw(FIXTURE_WORKSPACE_CHAT_ID);

        expect(button('Show log')).toBeDefined();
        expect(button('Try again')).toBeUndefined();
    });
});

describe('a chat whose conversation outgrew the context window', () => {
    const OVERFLOW = "The conversation no longer fits the model's context window. Compact it or start a new chat.";

    /** The second fixture chat's orchestrator failed its last turn with `failure`, and its stream ends on the error. */
    const failed = (failure?: string) => (fixture: FixtureData) => {
        const run = fixture.runs.find(candidate => candidate.id === 'r-orch-2')!;
        const items = fixture.items['r-orch-2']!;

        run.status = 'failed';
        run.error = OVERFLOW;

        if (failure) run.failureCode = failure;

        items.push({
            id: 'r-orch-2-overflow',
            runId: 'r-orch-2',
            seq: items.length + 1,
            at: Date.now(),
            body: { kind: 'error', text: OVERFLOW },
        });
    };
    const alertOf = () =>
        [...container.querySelectorAll<HTMLElement>('[role="alert"]')].find(candidate =>
            candidate.textContent?.includes('no longer fits')
        );

    it('offers Compact on the failure, which compacts the chat', async () => {
        await start(undefined, failed('context_too_long'));
        await draw('c-2');

        const compact = [...alertOf()!.querySelectorAll('button')].find(
            candidate => candidate.textContent === 'Compact'
        );
        const command = vi.spyOn(store, 'command');

        await act(async () => compact!.click());

        expect(command).toHaveBeenCalledWith({ type: 'chat.compact', chatId: 'c-2' });

        // The compact turn starts, and the failure no longer offers it.
        await draw('c-2');

        expect(alertOf()?.querySelector('button')).toBeFalsy();
    });

    it('offers Compact on context_too_long even without native compact support, and offers nothing for another failure or a disabled agent', async () => {
        await start(undefined, failed());
        await draw('c-2');

        expect(alertOf()).toBeDefined();
        expect(alertOf()!.querySelector('button')).toBeNull();

        await start(agents => {
            delete agents.find(agent => agent.id === 'claude')!.canCompact;
        }, failed('context_too_long'));
        await draw('c-2');

        expect(alertOf()!.querySelector('button')?.textContent).toBe('Compact');

        await start(agents => {
            const claude = agents.find(agent => agent.id === 'claude')!;
            claude.enabled = false;
            claude.status = 'disabled';
        }, failed('context_too_long'));
        await draw('c-2');

        expect(alertOf()!.querySelector('button')).toBeNull();
    });
});

describe('a chat whose orchestrator waits for background work', () => {
    it('counts what is open above the message box, shows no live line at the end of the stream, and leaves the message box to use', async () => {
        await start();
        ui().openSidePanelTab('changes');
        await draw('c-5');

        // The commands are folded under one line that counts them. Opened, each has a row, and only the first can be stopped alone: the other is counted.
        const commands = [
            ...container.querySelectorAll<HTMLButtonElement>('[aria-label="Work in progress"] button[aria-expanded]'),
        ].find(button => button.textContent === 'Background work2 running')!;

        expect(commands.getAttribute('aria-expanded')).toBe('false');

        await act(async () => commands.click());

        expect(
            [
                ...container.querySelectorAll(
                    '[aria-label="Work in progress"] [aria-label="Background work"] [role="row"]'
                ),
            ].map(row => row.textContent)
        ).toEqual(['Command: bun run testStop', 'Command: bun run typecheck']);
        expect(container.textContent).not.toContain('Waiting for background work…');
        expect(notice()).toBeNull();
        expect(field()).not.toBeNull();
    });

    it('draws neither once the run has been stopped', async () => {
        await start();
        await draw('c-5');
        await act(async () => {
            await store.command({ type: 'run.cancel', runId: 'r-orch-5' });
        });
        await vi.waitFor(() => expect(store.selectedProject!.runs.get('r-orch-5')?.status).toBe('cancelled'));
        await draw('c-5');

        expect(container.querySelector('[aria-label="Work in progress"]')).toBeNull();
        expect(container.textContent).not.toContain('Waiting for background work…');
    });
});

describe('the header of a chat', () => {
    it('is its title over the stream, with nothing to press and no status of its run', async () => {
        await start();
        await draw('c-1');

        const path = container.querySelector<HTMLElement>('nav[aria-label="Conversation path"]')!;

        expect(path.textContent).toBe('Simplify booking');
        expect(path.querySelector('button')).toBeNull();
        expect(container.querySelector('header [data-tone]')).toBeNull();
    });
});

describe('a thread', () => {
    const path = () => container.querySelector<HTMLElement>('nav[aria-label="Conversation path"]');

    it('has the header of the chat it belongs to over its stream: the path down to it, each part above it opening that chat', async () => {
        await start();
        await draw('c-6a1');

        expect([...path()!.querySelectorAll('li')].map(item => item.textContent)).toEqual([
            'Ship the checkout',
            'Fix the price rounding',
            'Check the currency table',
        ]);

        await act(async () =>
            [...path()!.querySelectorAll('button')]
                .find(candidate => candidate.textContent === 'Fix the price rounding')!
                .click()
        );

        await vi.waitFor(() => expect(ui().chatId).toBe('c-6a'));
    });

    it('is a chat like any other: a message box, and the cards of the messages its parent sent', async () => {
        await start();
        await draw('c-6b');

        expect(field()).not.toBeNull();
        expect(container.querySelector('[data-slot="thread-message"]')?.textContent).toContain(
            'Message from Ship the checkout'
        );
    });

    it('sends what the person writes to the thread itself', async () => {
        await start();
        await draw('c-6b');

        const command = vi.spyOn(store, 'command');

        await act(async () => {
            (
                container.querySelector('[contenteditable="true"]') as HTMLElement & {
                    editor: { commands: { insertContent: (text: string) => void } };
                }
            ).editor.commands.insertContent('One more case');
        });
        await act(async () => {
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });

        expect(command).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'chat.send', chatId: 'c-6b', text: 'One more case' }),
            'local'
        );
    });

    it('has no parent in its path on a top-level chat and folds its active threads by default', async () => {
        await start();
        ui().openSidePanelTab('changes');
        await draw('c-6');

        expect(path()?.textContent).toBe('Ship the checkout');
        const banner = container.querySelector('[aria-label="Work in progress"]')!;
        const toggle = banner.querySelector<HTMLButtonElement>('button[aria-expanded]')!;

        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(toggle.textContent).toBe('Agents2 running');
        expect(banner.textContent).not.toContain('Fix the price rounding');

        await act(async () => toggle.click());
        await draw('c-6');

        expect(banner.textContent).toContain('Fix the price rounding');
    });
});

describe('the messages of a chat', () => {
    // The row under a message: the time it was written beside Copy.
    const rows = () =>
        [...container.querySelectorAll<HTMLElement>('time')].map(time => time.parentElement as HTMLElement);
    const rowOf = (words: string) => rows().find(row => row.parentElement?.textContent?.includes(words));

    it('have a row under what the person wrote and under the answer of a finished turn, the last one always showing', async () => {
        await start();
        await draw('c-2');

        const asked = rowOf('Build the first version');
        const answered = rowOf('The booking page, the fleet list and the price calculation are in.');

        expect(asked?.dataset.align).toBe('end');
        expect(answered?.dataset.align).toBe('start');
        expect(rows()).toHaveLength(2);
        expect(asked?.dataset.show).toBe('hover');
        expect(answered?.dataset.show).toBe('always');
        // Days old: the day is in the time, not the clock alone (the year too in the first days of January, `Sept` in September).
        expect(answered?.querySelector('time')?.textContent).toMatch(/^\d{1,2} \p{L}{3,4}( \d{4})?, \d{2}:\d{2}$/u);
        // Copy is on the row.
        expect(asked?.querySelector('[aria-label="Copy message"]')).not.toBeNull();
    });

    it('have no row under what a thread wrote to the chat or under the notice of threads that stopped', async () => {
        await start();
        await draw('c-6');

        // The chat's own message has its row, and the answer that ends each of the three turns has one: the thread's words and the notice have none.
        expect(rowOf('Ship the new checkout')?.dataset.align).toBe('end');
        expect(rowOf('The rounding helper is shared with the invoices')).toBeUndefined();
        expect(rowOf('Write the refund tests')).toBeUndefined();
        expect(rowOf('Four threads are working.')?.dataset.align).toBe('start');
        expect(rowOf('The refund tests are in.')?.dataset.align).toBe('start');
        expect(rowOf('I told the rounding thread')?.dataset.show).toBe('always');
        expect(rows()).toHaveLength(4);
    });
});

describe('Reply in a chat', () => {
    const reply = (words: string) =>
        [...container.querySelectorAll<HTMLElement>('time')]
            .map(time => time.parentElement as HTMLElement)
            .find(row => row.parentElement?.textContent?.includes(words))
            ?.querySelector<HTMLButtonElement>('button[aria-label="Reply"]');
    const editor = () =>
        (field() as HTMLElement & { editor: { getText: (options?: { blockSeparator?: string }) => string } }).editor;
    const written = () => editor().getText({ blockSeparator: '\n' });

    // The card over the message box. A sent reply has one of the same kind in its bubble.
    const card = () =>
        [...container.querySelectorAll<HTMLElement>('[role="group"][aria-label^="Replying to"]')].find(
            group => !group.closest('[data-message]')
        ) ?? null;
    const wheel = (target: Element, deltaX: number) =>
        target.dispatchEvent(new WheelEvent('wheel', { deltaX, deltaY: 0, bubbles: true, cancelable: true }));
    // A swipe replies when it is over, once the wheel has been quiet for a while.
    const quiet = () =>
        act(async () => {
            await new Promise(resolve => setTimeout(resolve, SWIPE.idleMs + 50));
        });

    // What is typed and not sent, and the message replied to, are kept per chat for the whole session.
    beforeEach(() => {
        saveDraft('c-2', emptyComposerDoc());
        dropReplyQuote('c-2');
        swipeToReply.setEnabled(true);
    });

    afterEach(() => {
        dropReplyQuote('c-2');
        swipeToReply.setEnabled(true);
    });

    it('puts the message under Reply above the message box as a card, with the focus in the box and nothing in the draft', async () => {
        await start();
        await draw('c-2');
        await act(async () => reply('Build the first version')!.click());

        expect(card()?.textContent).toContain('You');
        expect(card()?.textContent).toContain('Build the first version');
        expect(written()).toBe('');
        expect(messageOf(draftOf('c-2'))).toBe('');
        expect(document.activeElement).toBe(field());
    });

    it('replies to an answer as it was written too, named by its agent, in place of the first card and beside what is already typed', async () => {
        await start();
        await draw('c-2');
        await act(async () => reply('Build the first version')!.click());
        await act(async () => {
            (
                field() as HTMLElement & { editor: { commands: { insertContent: (text: string) => void } } }
            ).editor.commands.insertContent('See this');
        });
        await act(async () => reply('The booking page, the fleet list and the price calculation are in.')!.click());

        expect(container.querySelectorAll('[role="group"][aria-label^="Replying to"]')).toHaveLength(1);
        expect(card()?.getAttribute('aria-label')).toBe('Replying to Claude Code');
        expect(card()?.textContent).toContain('The booking page, the fleet list and the price calculation are in.');
        expect(written()).toBe('See this');
    });

    it('sends the card as a quote in front of what was typed', async () => {
        await start();
        await draw('c-2');

        const send = vi.spyOn(store, 'command');

        await act(async () => reply('The booking page, the fleet list and the price calculation are in.')!.click());
        await act(async () => {
            (
                field() as HTMLElement & { editor: { commands: { insertContent: (text: string) => void } } }
            ).editor.commands.insertContent('Now the invoices');
        });
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());

        expect(send).toHaveBeenCalledWith(
            expect.objectContaining({
                type: 'chat.send',
                chatId: 'c-2',
                text: '> The booking page, the fleet list and the price calculation are in.\n\nNow the invoices',
            }),
            'local'
        );
        expect(card()).toBeNull();
    });

    it('takes a long swipe to the left, let go, for a press on its Reply: the card of that message, and none for a swipe to the right', async () => {
        await start();
        await draw('c-2');

        const message = [...container.querySelectorAll<HTMLElement>('[data-message]')].find(node =>
            node.textContent?.includes('Build the first version')
        )!;

        for (let i = 0; i < 30; i++) wheel(message, -10);

        await quiet();

        expect(card()).toBeNull();

        for (let i = 0; i < 30; i++) wheel(message, 10);

        // Not yet: the fingers may still be moving.
        expect(card()).toBeNull();

        await quiet();

        expect(card()?.textContent).toContain('You');
        expect(card()?.textContent).toContain('Build the first version');
        expect(message.style.translate).toBe('');
    });

    it.each([
        { reason: 'the setting is off', compact: false, enabled: false },
        { reason: 'the chat is on a phone', compact: true, enabled: true },
    ])('keeps the Reply button and ignores a message swipe when $reason', async ({ compact, enabled }) => {
        swipeToReply.setEnabled(enabled);
        await start();
        store.ui.setCompact(compact);
        await draw('c-2');

        const message = container.querySelector<HTMLElement>('[data-message]')!;
        const events = Array.from({ length: 30 }, () => wheel(message, 10));

        // Long enough for a swipe that was taken to have replied.
        await quiet();

        expect(events.every(taken => taken)).toBe(true);
        expect(card()).toBeNull();
        expect(message.style.translate).toBe('');
        // The button still replies.
        await act(async () => reply('Build the first version')!.click());

        expect(card()).not.toBeNull();
    });

    it('has no Reply in a chat that is read only, where the message box is gone: Copy stays', async () => {
        await start(noProviderLeft);
        await draw('c-2');

        expect(field()).toBeNull();
        expect(container.querySelector('button[aria-label="Reply"]')).toBeNull();
        expect(container.querySelector('button[aria-label="Copy message"]')).not.toBeNull();

        // No swipe either: there is no box to reply into.
        const message = container.querySelector<HTMLElement>('[data-message]')!;
        const events = Array.from({ length: 30 }, () => wheel(message, 10));

        await quiet();

        expect(events.some(event => !event)).toBe(false);
        expect(message.style.translate).toBe('');
        expect(card()).toBeNull();
    });

    it('quotes the words selected inside one message from the toolbar, and collapses the selection', async () => {
        const frames: FrameRequestCallback[] = [];

        vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
        vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(
            () => [{ left: 10, right: 90, top: 100, bottom: 120, width: 80, height: 20 }] as unknown as DOMRectList
        );
        vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(
            () => ({ left: 10, right: 90, top: 100, bottom: 120, width: 80, height: 20 }) as DOMRect
        );

        try {
            await start();
            await draw('c-2');

            const walker = document.createTreeWalker(container.querySelector('[data-message]')!, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode()!;

            while (!node.textContent?.includes('Build the first version')) node = walker.nextNode()!;

            const range = document.createRange();

            range.setStart(node, 6);
            range.setEnd(node, 15);
            window.getSelection()!.removeAllRanges();
            window.getSelection()!.addRange(range);
            document.dispatchEvent(new Event('selectionchange'));
            await act(async () => frames.splice(0).forEach(callback => callback(0)));
            await act(async () => document.body.querySelector<HTMLButtonElement>('[role="toolbar"] button')!.click());
            // The editor takes the focus on a frame of its own.
            await act(async () => frames.splice(0).forEach(callback => callback(0)));

            const quoted = node.textContent!.slice(6, 15);

            expect(field()?.querySelector('blockquote')?.textContent).toBe(quoted);
            expect(written()).toBe(`${quoted}\n`);
            expect(window.getSelection()!.isCollapsed).toBe(true);
            expect(document.activeElement).toBe(field());
            expect(document.body.querySelector('[role="toolbar"]')).toBeNull();
        } finally {
            window.getSelection()!.removeAllRanges();
            vi.unstubAllGlobals();
            vi.restoreAllMocks();
        }
    });
});

describe('Fork in a chat', () => {
    // The fork chat of the fixtures (c-7) is a fork of First version (c-2) at its final answer, which is the one answer that can be forked.
    const withFork = (fixtures: FixtureData) => void withFixtureFork(fixtures);
    const forkButtons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Fork"]')];
    const handoffButtons = () => [
        ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Hand off to a new chat"]'),
    ];
    const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const menuItem = (name: string) => menuItems().find(row => row.textContent?.startsWith(name))!;
    /** A press with a mouse: what React Aria opens a menu on and picks an item with. */
    const press = (target: HTMLElement) =>
        act(async () => {
            target.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            target.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            target.click();
        });
    /** Opens the Fork menu of the first answer that can be forked and presses Fork in it. */
    const fork = async () => {
        await press(forkButtons()[0]);
        await press(menuItem('Fork'));
    };
    const divider = () => container.querySelector<HTMLElement>('[data-slot="fork-divider"]');
    const ANSWER = 'The booking page, the fleet list and the price calculation are in.';
    const refusal = {
        ok: false as const,
        requestId: 'x',
        error: { code: 'unavailable' as const, message: 'Claude Code is switched off' },
    };

    /** Holds the answer to `chat.fork` until `release`, and lets every other command through. */
    function holdFork(result?: Awaited<ReturnType<RootStore['command']>>) {
        const command = store.command.bind(store);
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        const spy = vi.spyOn(store, 'command').mockImplementation(async input => {
            if (input.type !== 'chat.fork') return command(input);

            await gate;

            return result ?? command(input);
        });

        return { spy, release, forks: () => spy.mock.calls.filter(([input]) => input.type === 'chat.fork') };
    }

    beforeEach(() => vi.mocked(toast.error).mockClear());

    it('draws a Fork under the answer the daemon marked and nowhere else', async () => {
        await start(undefined, withFork);
        await draw('c-2');

        expect(forkButtons()).toHaveLength(1);

        const row = forkButtons()[0].closest('[data-message]')!;

        expect(row.textContent).toContain(ANSWER);
        // Copy and Reply stay before it.
        expect([...row.querySelectorAll('button')].map(node => node.getAttribute('aria-label'))).toEqual([
            'Copy message',
            'Reply',
            'Open in Ask',
            'Fork',
        ]);
    });

    it('draws none in a chat whose answers carry no flag', async () => {
        await start(undefined, withFork);
        await draw('c-1');

        expect(container.querySelectorAll('[data-message]').length).toBeGreaterThan(0);
        expect(forkButtons()).toHaveLength(0);
    });

    it('draws none in a chat that is read only, where a fork could not be gone on in', async () => {
        await start(claudeOff, withFork);
        await draw('c-2');

        expect(container.querySelector('button[aria-label="Copy message"]')).not.toBeNull();
        expect(forkButtons()).toHaveLength(0);
    });

    it('sends chat.fork with the chat and the answer, and opens the new chat', async () => {
        await start(undefined, withFork);
        await draw('c-2');

        const command = vi.spyOn(store, 'command');
        const answer = data.items['r-orch-2'][5];

        await fork();

        expect(command).toHaveBeenCalledWith(
            expect.objectContaining({ type: 'chat.fork', chatId: 'c-2', itemId: answer.id })
        );

        const opened = ui().chatId!;

        // Not the fork the fixtures hold (c-7): the one the press made.
        expect(opened).not.toBe('c-2');
        expect(opened).not.toBe(FIXTURE_FORK_CHAT_ID);
        expect(chatOf(opened)).toMatchObject({
            title: '(1) First version',
            forkedFrom: { chatId: 'c-2', atSeq: answer.seq },
        });
        expect(toast.error).not.toHaveBeenCalled();
    });

    it("shows the daemon's words when it refuses, and stays on the chat", async () => {
        await start(undefined, withFork);
        await draw('c-2');
        holdFork(refusal).release();

        const before = ui().chatId;

        await fork();

        expect(toast.error).toHaveBeenCalledExactlyOnceWith({ message: 'Claude Code is switched off' });
        expect(ui().chatId).toBe(before);
        expect(forkButtons()[0].hasAttribute('data-pending')).toBe(false);
    });

    it('says it could not fork when the refusal has no words', async () => {
        await start(undefined, withFork);
        await draw('c-2');
        holdFork({ ...refusal, error: { ...refusal.error, message: '' } }).release();
        await fork();

        expect(toast.error).toHaveBeenCalledExactlyOnceWith({ message: "Couldn't fork the chat" });
    });

    it('spins while the command runs, takes no second press, and lets the person fork again afterwards', async () => {
        await start(undefined, withFork);
        await draw('c-2');

        const held = holdFork(refusal);

        await fork();

        expect(forkButtons()[0].hasAttribute('data-pending')).toBe(true);

        // The button that spins opens no menu, so there is no second fork to press.
        await press(forkButtons()[0]);

        expect(menuItems()).toEqual([]);
        expect(held.forks()).toHaveLength(1);

        await act(async () => held.release());

        expect(forkButtons()[0].hasAttribute('data-pending')).toBe(false);

        await fork();

        expect(held.forks()).toHaveLength(2);
    });

    it('waits for the store to know the new chat before it opens it', async () => {
        await start(undefined, withFork);
        await draw('c-2');

        // The answer to the command comes before the event that adds the chat to the store.
        const late = { ...chatOf(FIXTURE_FORK_CHAT_ID), id: 'c-late' };

        holdFork({ ok: true, requestId: 'x', data: { chat: late } }).release();

        const before = ui().chatId;

        await fork();

        expect(ui().chatId).toBe(before);

        const project = store.selectedProject!;

        await act(async () =>
            project.applyEvent({
                cursor: project.cursor + 1,
                at: 1,
                projectId: FIXTURE_PROJECT_ID,
                data: { type: 'chat.upserted', chat: late },
            })
        );

        await vi.waitFor(() => expect(ui().chatId).toBe('c-late'));
    });

    it('sends one fork for two presses of Fork made before the button has drawn its spinner', async () => {
        await start(undefined, withFork);
        await draw('c-2');

        const held = holdFork(refusal);

        await press(forkButtons()[0]);

        const item = menuItem('Fork');

        // Both presses land in one batch of updates, so the second sees a button that does not yet know a fork has started.
        await act(async () => {
            item.click();
            item.click();
        });

        expect(held.forks()).toHaveLength(1);

        await act(async () => held.release());
    });

    it('opens the new chat anyway when the event feed has not brought it after five seconds', async () => {
        await start(undefined, withFork);
        await draw('c-2');

        const late = { ...chatOf(FIXTURE_FORK_CHAT_ID), id: 'c-late' };

        holdFork({ ok: true, requestId: 'x', data: { chat: late } }).release();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

        try {
            await fork();
            await act(async () => vi.advanceTimersByTimeAsync(4900));

            expect(ui().chatId).not.toBe('c-late');

            await act(async () => vi.advanceTimersByTimeAsync(200));

            expect(ui().chatId).toBe('c-late');
        } finally {
            vi.useRealTimers();
        }
    });

    it('does not take the person to the new chat when they left the chat while it was being made', async () => {
        await start(undefined, withFork);
        await draw('c-2');

        const held = holdFork();

        await fork();
        await render('c-3');

        const before = ui().chatId;

        await act(async () => held.release());

        expect(ui().chatId).toBe(before);
        // The chat was made all the same.
        expect(
            [...store.selectedProject!.chats.values()].some(
                chat => chat.forkedFrom?.chatId === 'c-2' && chat.id !== FIXTURE_FORK_CHAT_ID
            )
        ).toBe(true);
    });

    describe('to another agent', () => {
        const openAgents = async (index = 0) => {
            await press(forkButtons()[index]);
            await press(menuItem('Hand off to'));
        };
        const handoffText = () => messageOf(ui().newChatDrafts.get(ui().draftId!)!.doc);

        it('opens the new-chat page with a reference bounded at the chosen answer and sends nothing', async () => {
            await start(undefined, withFork);
            // The fork chat holds two answers that can be forked at: the one it inherited, and its own.
            await draw(FIXTURE_FORK_CHAT_ID);

            const command = vi.spyOn(store, 'command');

            expect(forkButtons()).toHaveLength(2);

            await openAgents(0);
            await vi.waitFor(() => expect(ui().draft).toBe(true));

            expect(ui().draftEngine).toBe('claude');
            expect(ui().pendingFiles).toEqual([]);
            const selected = data.items[chatOf(FIXTURE_FORK_CHAT_ID).orchestratorRunId!].find(
                item => item.body.kind === 'assistant' && item.body.text === ANSWER
            )!;
            expect(handoffText()).toContain(`\`${FIXTURE_FORK_CHAT_ID}\``);
            expect(docMentions(ui().newChatDrafts.get(ui().draftId!)!.doc)[0]?.data).toMatchObject({
                through: selected.id,
                checkpoint: expect.any(String),
            });
            expect(handoffText()).not.toContain('Add the weekend surcharge to the price.');
            expect(command).not.toHaveBeenCalled();
        });

        it('uses the later answer as the boundary when it is selected', async () => {
            await start(undefined, withFork);
            await draw(FIXTURE_FORK_CHAT_ID);
            await openAgents(1);
            await vi.waitFor(() => expect(ui().draft).toBe(true));

            expect(ui().draftEngine).toBe('claude');
            const selected = data.items[chatOf(FIXTURE_FORK_CHAT_ID).orchestratorRunId!].find(
                item =>
                    item.body.kind === 'assistant' &&
                    item.body.text === 'The weekend surcharge is in `src/booking/price.ts`.'
            )!;
            expect(docMentions(ui().newChatDrafts.get(ui().draftId!)!.doc)[0]?.data).toMatchObject({
                through: selected.id,
            });
        });

        it('does not fork the chat: Fork stays the one that does', async () => {
            await start(undefined, withFork);
            await draw('c-2');

            const command = vi.spyOn(store, 'command');

            await openAgents();
            await vi.waitFor(() => expect(ui().draft).toBe(true));

            expect(command.mock.calls.filter(([input]) => input.type === 'chat.fork')).toEqual([]);
        });
    });

    describe('where the agent cannot cut its session', () => {
        // First version's answer loses its flag, as the answer of an agent with no `session/fork` (Grok Build), one from before the rewind points or one of a stopped turn has none.
        const unflagged = (fixtures: FixtureData) => {
            const { canFork: _flag, ...answer } = fixtures.items['r-orch-2'][5];

            fixtures.items['r-orch-2'][5] = answer;
        };

        it("opens a bounded reference on the chat's own agent directly on click without showing a choice menu", async () => {
            await start(undefined, unflagged);
            await draw('c-2');

            expect(forkButtons()).toHaveLength(0);
            expect(handoffButtons()).toHaveLength(1);

            const command = vi.spyOn(store, 'command');

            await press(handoffButtons()[0]);

            expect(menuItems()).toHaveLength(0);
            await vi.waitFor(() => expect(ui().draft).toBe(true));

            expect(ui().draftEngine).toBe('claude');
            expect(ui().pendingFiles).toEqual([]);
            const text = messageOf(ui().newChatDrafts.get(ui().draftId!)!.doc);
            expect(text).toContain('`c-2`');
            expect(docMentions(ui().newChatDrafts.get(ui().draftId!)!.doc)[0]?.data).toMatchObject({
                through: data.items['r-orch-2'][5].id,
            });
            // The daemon is asked for nothing: no chat exists until the first message of the page.
            expect(command).not.toHaveBeenCalled();
        });

        it('draws none in a chat that is read only', async () => {
            await start(claudeOff, unflagged);
            await draw('c-2');

            expect(forkButtons()).toHaveLength(0);
            expect(handoffButtons()).toHaveLength(0);
        });
    });

    describe('the divider', () => {
        it('stands where the inherited history ends, after the answer the chat was forked at and before its own first message', async () => {
            await start(undefined, withFork);
            await draw(FIXTURE_FORK_CHAT_ID);

            expect(divider()?.textContent).toBe('Forked from First version');
            expect(divider()?.previousElementSibling?.textContent).toContain(ANSWER);
            expect(divider()?.nextElementSibling?.textContent).toContain('Add the weekend surcharge to the price.');
        });

        it('opens the source chat from its title', async () => {
            await start(undefined, withFork);
            await draw(FIXTURE_FORK_CHAT_ID);
            await act(async () => divider()!.querySelector('button')!.click());

            await vi.waitFor(() => expect(ui().chatId).toBe('c-2'));
        });

        it('names a source that is in the archive without opening it', async () => {
            await start(undefined, fixtures => {
                withFixtureFork(fixtures);
                fixtures.chats.find(chat => chat.id === 'c-2')!.archivedAt = 1;
            });
            await draw(FIXTURE_FORK_CHAT_ID);

            expect(divider()?.textContent).toBe('Forked from First version');
            expect(divider()?.querySelector('button')).toBeNull();
        });

        it('says only Forked once the source is gone', async () => {
            await start(undefined, fixtures => {
                withFixtureFork(fixtures);
                fixtures.chats.splice(
                    fixtures.chats.findIndex(chat => chat.id === 'c-2'),
                    1
                );
            });
            await draw(FIXTURE_FORK_CHAT_ID);

            expect(divider()?.textContent).toBe('Forked');
            expect(divider()?.querySelector('button')).toBeNull();
        });

        it('is drawn in a chat that is read only too', async () => {
            await start(claudeOff, withFork);
            await draw(FIXTURE_FORK_CHAT_ID);

            expect(divider()?.textContent).toBe('Forked from First version');
            expect(forkButtons()).toHaveLength(0);
        });

        it('is not drawn in a chat that was not forked, the source of a fork included', async () => {
            await start(undefined, withFork);
            await draw('c-2');

            expect(divider()).toBeNull();
        });

        it('shows the fork the person just made, with the divider after the answer they forked at', async () => {
            await start(undefined, withFork);
            await draw('c-2');
            await fork();

            const made = ui().chatId!;

            await draw(made);

            expect(divider()?.textContent).toBe('Forked from First version');
            expect(divider()?.previousElementSibling?.textContent).toContain(ANSWER);
            // Nothing of its own yet: the divider ends the history, and only the line about the old history's prompt cache follows it.
            expect(divider()?.nextElementSibling?.getAttribute('data-slot')).toBe('idle-notice');
            expect(divider()?.nextElementSibling?.nextElementSibling).toBeNull();
        });
    });
});

describe('Edit in a chat', () => {
    const FIRST = 'Build the first version: fleet list, booking page, price calculation.';
    const SECOND = 'Now add the weekend surcharge to the price.';
    const STEER = 'And keep it on one line';
    const SURCHARGE = 'The surcharge is in `src/booking/price.ts`.';
    const ANSWER = 'The booking page, the fleet list and the price calculation are in.';
    const notes: Attachment = { id: 'a-notes', name: 'notes.txt', mediaType: 'text/plain', size: 40 };
    const build: Attachment = { id: 'a-build', name: 'build.log', mediaType: 'text/plain', size: 90 };
    const accepted: CommandResult = { ok: true, requestId: 'x', data: { chatId: 'c-2', runId: 'r-orch-2' } };
    const refusal = (message: string): CommandResult => ({
        ok: false,
        requestId: 'x',
        error: { code: 'conflict', message },
    });

    /**
     * First version with a second turn, whose message starts it and can be edited, and an answer to it; then a message the person wrote while it ran, a
     * steer, which cannot. The first message of the chat can be edited from the seed.
     */
    const withTurns =
        (files: Attachment[] = []) =>
        (fixtures: FixtureData) => {
            fixtures.attachments.push(
                ...files.map(attachment => ({ projectId: FIXTURE_PROJECT_ID, attachment, content: 'file' }))
            );
            const items = fixtures.items['r-orch-2'];
            const now = Date.now();
            const next = (
                offset: number,
                body: StreamItemBody,
                flags: Pick<StreamItem, 'canEdit' | 'canFork'> = {}
            ): StreamItem => ({
                id: `r-orch-2-${items.length + 1}`,
                runId: 'r-orch-2',
                seq: items.length + 1,
                at: now - offset * 60_000,
                body,
                ...flags,
            });

            items.push(
                next(
                    500,
                    { kind: 'user', text: SECOND, ...(files.length > 0 && { attachments: files }) },
                    { canEdit: true }
                )
            );
            items.push(next(498, { kind: 'assistant', done: true, text: SURCHARGE }, { canFork: true }));
            items.push(next(30, { kind: 'user', text: STEER }));
        };

    const editButtons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit message"]')];
    const frame = () => container.querySelector<HTMLElement>('[role="group"][aria-label="Editing message"]');
    const editField = () => frame()?.querySelector<HTMLElement & { editor: Editor }>('[contenteditable="true"]');
    const bottomField = () =>
        [...container.querySelectorAll<HTMLElement & { editor: Editor }>('[contenteditable="true"]')].find(
            candidate => !frame()?.contains(candidate)
        );
    const submitButton = () => frame()?.querySelector<HTMLButtonElement>('button[aria-label="Submit edit"]');
    const tilesIn = (scope: Element | null | undefined) => [
        ...(scope?.querySelectorAll('[data-slot="attachments"] > *') ?? []),
    ];
    const itemsOf = () => data.items['r-orch-2'];
    const editsSent = (spy: { mock: { calls: Array<Parameters<RootStore['command']>> } }) =>
        spy.mock.calls.filter(([input]) => input.type === 'chat.edit');

    /**
     * Presses Edit under the message with these words, and waits for the editor to take the focus, which it does a frame or two after it is made: a loaded
     * machine delays that past any fixed number of frames. The wait ends at once when the focus is there; a box that never gets it is left to the test's own check.
     */
    async function openEdit(words: string) {
        const row = [...container.querySelectorAll<HTMLElement>('[data-message]')].find(message =>
            message.textContent?.includes(words)
        )!;

        await act(async () => row.querySelector<HTMLButtonElement>('button[aria-label="Edit message"]')!.click());

        const deadline = Date.now() + 2000;

        do {
            await act(async () => new Promise(requestAnimationFrame));
        } while (document.activeElement !== editField() && Date.now() < deadline);
    }

    const typeIn = (target: HTMLElement & { editor: Editor }, words: string) =>
        act(async () => {
            target.editor.chain().focus('end').insertContent(words).run();
        });
    const press = (target: Element, key: string, mods: { metaKey?: boolean } = {}) =>
        act(async () => {
            target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...mods }));
        });

    /** Answers `chat.edit` as `answer` says, after the real command when `real`, and lets every other command through. */
    function stubEdit(answer: (run: () => Promise<CommandResult>) => Promise<CommandResult> | CommandResult) {
        const command = store.command.bind(store);

        return vi
            .spyOn(store, 'command')
            .mockImplementation(async input =>
                input.type === 'chat.edit' ? answer(() => command(input)) : command(input)
            );
    }

    beforeEach(() => {
        vi.mocked(toast.error).mockClear();
        vi.mocked(toast.warning).mockClear();
        saveDraft('c-2', emptyComposerDoc());
    });

    it('keeps a reply source when editing the words after its quote', async () => {
        const reply = { chatId: 'c-1', itemId: 'source-item', role: 'assistant' as const, text: 'Original' };
        await start(undefined, fixtures => {
            withTurns()(fixtures);
            const message = fixtures.items['r-orch-2'].find(
                item => item.body.kind === 'user' && item.body.text === SECOND
            )!;
            message.body = { kind: 'user', text: '> Original\n\nWhy?', reply };
        });
        await draw('c-2');
        await openEdit('Why?');
        await typeIn(editField()!, ' now');
        const command = stubEdit(() => accepted);

        await act(async () => submitButton()!.click());

        expect(editsSent(command)[0][0]).toMatchObject({ type: 'chat.edit', reply });
    });

    it('drops the reply source when the edited message no longer contains its quote', async () => {
        const reply = { chatId: 'c-1', itemId: 'source-item', role: 'assistant' as const, text: 'Original' };
        await start(undefined, fixtures => {
            withTurns()(fixtures);
            const message = fixtures.items['r-orch-2'].find(
                item => item.body.kind === 'user' && item.body.text === SECOND
            )!;
            message.body = { kind: 'user', text: '> Original\n\nWhy?', reply };
        });
        await draw('c-2');
        await openEdit('Why?');
        await act(async () => editField()!.editor.commands.setContent('<p>Changed</p>'));
        const command = stubEdit(() => accepted);

        await act(async () => submitButton()!.click());

        expect(editsSent(command)[0][0]).not.toHaveProperty('reply');
    });

    describe('composer history arrows', () => {
        it('recalls the last sent message and clears it on Down', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            await press(bottomField()!, 'ArrowUp');
            expect(bottomField()?.editor.getText()).toBe(STEER);
            await press(bottomField()!, 'ArrowDown');
            expect(bottomField()?.editor.getText()).toBe('');
        });

        it('walks older and newer prompts only from the respective cursor boundaries', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            const field = bottomField()!;
            await press(field, 'ArrowUp');
            expect(field.editor.getText()).toBe(STEER);
            await press(field, 'ArrowUp');
            expect(field.editor.getText()).toBe(STEER);
            await act(async () => {
                field.editor.commands.setTextSelection(1);
            });
            await press(field, 'ArrowUp');
            expect(field.editor.getText()).toBe(SECOND);
            await act(async () => {
                field.editor.commands.setTextSelection(1);
            });
            await press(field, 'ArrowDown');
            expect(field.editor.getText()).toBe(SECOND);
            await act(async () => {
                field.editor.commands.focus('end');
            });
            await press(field, 'ArrowDown');
            expect(field.editor.getText()).toBe(STEER);
            await press(field, 'ArrowDown');
            expect(field.editor.getText()).toBe('');
        });

        it('advances past consecutive identical prompts', async () => {
            await start(undefined, fixtures => {
                withTurns()(fixtures);
                const items = fixtures.items['r-orch-2'];
                const last = items.at(-1)!;
                items.push({ ...last, id: 'repeated-steer', seq: last.seq + 1 });
            });
            await draw('c-2');
            const field = bottomField()!;
            await press(field, 'ArrowUp');
            await act(async () => {
                field.editor.commands.setTextSelection(1);
            });
            await press(field, 'ArrowUp');
            await act(async () => {
                field.editor.commands.setTextSelection(1);
            });
            await press(field, 'ArrowUp');
            expect(field.editor.getText()).toBe(SECOND);
        });

        it('does not replace an existing draft or erase an edited recall', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            await press(bottomField()!, 'ArrowUp');
            await typeIn(bottomField()!, ' again');
            await press(bottomField()!, 'ArrowUp');
            await press(bottomField()!, 'ArrowDown');

            expect(bottomField()?.editor.getText()).toBe(`${STEER} again`);
        });

        it('does not recall into an attachment-only draft', async () => {
            await start(undefined, withTurns());
            setFiles('c-2', [{ key: notes.id, ...notes, status: 'ready', attachment: notes }]);
            try {
                await draw('c-2');

                await press(bottomField()!, 'ArrowUp');
                expect(bottomField()?.editor.getText()).toBe('');
                expect(tilesIn(container)).toHaveLength(1);
            } finally {
                await act(async () => {
                    setFiles('c-2', []);
                });
            }
        });

        it('leaves modified arrows available for text navigation', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            await press(bottomField()!, 'ArrowUp', { metaKey: true });
            expect(bottomField()?.editor.getText()).toBe('');
        });

        it('opens the edit frame instead of recalling a message stopped before an answer', async () => {
            await start(undefined, fixtures => {
                withTurns()(fixtures);
                fixtures.items['r-orch-2'].splice(-2);
                const run = fixtures.runs.find(candidate => candidate.id === 'r-orch-2')!;
                run.status = 'cancelled';
                run.statusReason = 'Cancelled by user';
            });
            await draw('c-2');

            await press(bottomField()!, 'ArrowUp');
            expect(editField()?.editor.getText()).toBe(SECOND);
            expect(bottomField()?.editor.getText()).toBe('');
            await press(editField()!, 'ArrowDown');
            expect(editField()?.editor.getText()).toBe(SECOND);
        });

        it('does not duplicate an early stopped message when the provider cannot edit it', async () => {
            await start(undefined, fixtures => {
                withTurns()(fixtures);
                fixtures.items['r-orch-2'].splice(-2);
                delete fixtures.items['r-orch-2'].at(-1)!.canEdit;
                const run = fixtures.runs.find(candidate => candidate.id === 'r-orch-2')!;
                run.status = 'cancelled';
                run.statusReason = 'Cancelled by user';
            });
            await draw('c-2');

            await press(bottomField()!, 'ArrowUp');
            expect(frame()).toBeNull();
            expect(bottomField()?.editor.getText()).toBe('');
        });

        it('recalls a stopped turn with visible activity rather than opening its edit frame', async () => {
            await start(undefined, fixtures => {
                withTurns()(fixtures);
                fixtures.items['r-orch-2'].pop();
                const run = fixtures.runs.find(candidate => candidate.id === 'r-orch-2')!;
                run.status = 'cancelled';
                run.statusReason = 'Cancelled by user';
            });
            await draw('c-2');

            await press(bottomField()!, 'ArrowUp');
            expect(frame()).toBeNull();
            expect(bottomField()?.editor.getText()).toBe(SECOND);
        });
    });

    describe('the button', () => {
        it("is drawn under the person's messages the daemon marked, after Reply, and under no other", async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            expect(editButtons()).toHaveLength(2);

            const row = editButtons()[0].closest('[data-message]')!;

            expect(row.textContent).toContain(FIRST);
            expect([...row.querySelectorAll('button')].map(node => node.getAttribute('aria-label'))).toEqual([
                'Copy message',
                'Reply',
                'Edit message',
            ]);
            // The steer has a row and no flag.
            expect(
                [...container.querySelectorAll('[data-message]')]
                    .find(message => message.textContent?.includes(STEER))
                    ?.querySelector('button[aria-label="Edit message"]')
            ).toBeNull();
        });

        it('is drawn in no chat whose messages carry no flag', async () => {
            await start();
            await draw('c-6');

            expect(container.querySelectorAll('[data-message]').length).toBeGreaterThan(0);
            expect(editButtons()).toHaveLength(0);
        });

        it('is drawn in no chat that is read only, where the message cannot be sent again', async () => {
            await start(claudeOff, withTurns());
            await draw('c-2');

            expect(container.querySelector('button[aria-label="Copy message"]')).not.toBeNull();
            expect(editButtons()).toHaveLength(0);
        });

        it('is not drawn while the agent works', async () => {
            await start();
            await draw('c-1');

            expect(editButtons()).toHaveLength(0);
            expect(container.querySelector('[aria-label="Edit message"]')).toBeNull();
        });
    });

    describe('opening it', () => {
        it("puts the frame where the bubble stood, with the message's words in a box that has the focus, and keeps the rest of the stream", async () => {
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            const second = itemsOf()[7];

            expect(frame()).not.toBeNull();
            expect(frame()?.dataset.turn).toBe(second.id);
            expect(frame()?.textContent).toContain('Editing message');
            expect(editField()?.editor.getText()).toBe(SECOND);
            expect(document.activeElement).toBe(editField());
            // The caret is at the end of the words.
            expect(editField()?.editor.state.selection.$from.parentOffset).toBe(SECOND.length);
            // The bubble is gone from its place: the words are in the box alone. What came before and after is still drawn.
            expect(
                [...container.querySelectorAll('[data-message]')].some(message => message.textContent?.includes(SECOND))
            ).toBe(false);
            expect(container.textContent).toContain(ANSWER);
            expect(container.textContent).toContain(SURCHARGE);
            expect(container.textContent).toContain(STEER);
            // It stands between the first turn, which ends with the compaction line, and the answer to the second.
            expect(frame()?.previousElementSibling?.textContent).toContain('Context compacted');
            expect(frame()?.nextElementSibling?.textContent).toContain(SURCHARGE);
        });

        it('is the message box without what belongs to the chat: no queue, running agents, mode or model, and a placeholder of its own', async () => {
            await start(undefined, fixtures => {
                withTurns()(fixtures);
                fixtures.chats.find(chat => chat.id === 'c-2')!.queue = [
                    { id: 'q-1', mode: 'queue', text: 'Then the footer', content: 'Then the footer', createdAt: 0 },
                ];
            });
            await draw('c-2');

            expect(container.textContent).toContain('Then the footer');

            await openEdit(SECOND);

            // The queue is drawn once: in the box at the bottom, not in the frame.
            expect(frame()?.textContent).not.toContain('Then the footer');
            expect(container.textContent?.split('Then the footer')).toHaveLength(2);
            expect(frame()?.querySelector('[aria-label="Agent mode"]')).toBeNull();
            expect(frame()?.querySelector('[aria-label="Attach files"]')).not.toBeNull();
            expect(submitButton()).toBeDefined();
            expect(editField()?.getAttribute('aria-label')).toBe('Edit message');
        });

        it('takes the Edit of every other message away while it is open, and gives it back when it is closed', async () => {
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            expect(editButtons()).toHaveLength(0);

            await act(async () =>
                frame()!.querySelector<HTMLButtonElement>('button[aria-label="Stop editing"]')!.click()
            );

            expect(frame()).toBeNull();
            expect(editButtons()).toHaveLength(2);
        });

        it('leaves the box at the bottom where it is, with its own words, and it goes on working', async () => {
            saveDraft('c-2', {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'what I was typing' }] }],
            });
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            expect(bottomField()?.editor.getText()).toBe('what I was typing');
            expect(editField()?.editor.getText()).toBe(SECOND);

            // The edit's words stay out of the chat's draft, and the chat's out of the edit's.
            await typeIn(editField()!, ' in blue');
            await typeIn(bottomField()!, ' below');

            expect(messageOf(draftOf('c-2'))).toBe('what I was typing below');
            expect(messageOf(draftOf(editDraftKey('c-2', itemsOf()[7].id)))).toBe(`${SECOND} in blue`);

            // A message from the box at the bottom is sent as always, and the frame is still open.
            const command = vi.spyOn(store, 'command');

            await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click());

            expect(command).toHaveBeenCalledWith(
                expect.objectContaining({ type: 'chat.send', chatId: 'c-2', text: 'what I was typing below' }),
                'local'
            );
            expect(editsSent(command)).toHaveLength(0);
            expect(frame()).not.toBeNull();
            expect(editField()?.editor.getText()).toBe(`${SECOND} in blue`);
        });
    });

    describe('closing it without sending', () => {
        it("is what Escape does, with no command sent, and the chat's own draft is as it was", async () => {
            saveDraft('c-2', {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'what I was typing' }] }],
            });
            await start(undefined, withTurns());
            await draw('c-2');

            const command = vi.spyOn(store, 'command');

            await openEdit(SECOND);
            await typeIn(editField()!, ' in blue');
            await press(editField()!, 'Escape');

            expect(frame()).toBeNull();
            expect(editButtons()).toHaveLength(2);
            expect(command).not.toHaveBeenCalled();
            expect(container.textContent).toContain(SECOND);
            expect(bottomField()?.editor.getText()).toBe('what I was typing');
            expect(messageOf(draftOf('c-2'))).toBe('what I was typing');
        });

        it('is what the X of the frame does too, and what was typed does not come back when the message is edited again', async () => {
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            const key = editDraftKey('c-2', itemsOf()[7].id);

            await typeIn(editField()!, ' in blue');
            await act(async () =>
                frame()!.querySelector<HTMLButtonElement>('button[aria-label="Stop editing"]')!.click()
            );

            expect(frame()).toBeNull();
            // The session's draft and files are released.
            expect(messageOf(draftOf(key))).toBe('');
            expect(filesOf(key)).toEqual([]);

            await openEdit(SECOND);

            expect(editField()?.editor.getText()).toBe(SECOND);
        });

        it('is what leaving the chat does: nothing of the session is left behind', async () => {
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            const key = editDraftKey('c-2', itemsOf()[7].id);

            await typeIn(editField()!, ' in blue');
            await render('c-3');

            expect(messageOf(draftOf(key))).toBe('');
            expect(filesOf(key)).toEqual([]);
        });
    });

    describe('sending it', () => {
        it('sends chat.edit with the chat, the message and the words, closes the frame, and takes the later messages out when the daemon cuts the stream', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            const command = vi.spyOn(store, 'command');
            const first = itemsOf()[0].id;

            await openEdit(FIRST);
            await typeIn(editField()!, ' (the short one)');
            await press(editField()!, 'Enter');

            expect(editsSent(command).map(([input]) => input)).toEqual([
                { type: 'chat.edit', chatId: 'c-2', itemId: first, text: `${FIRST} (the short one)` },
            ]);

            await vi.waitFor(() => expect(frame()).toBeNull());
            await render('c-2');

            // The cut: the answer, the second turn and the steer are gone; the edited message stands where the first one did, as a new one.
            expect(container.textContent).not.toContain(ANSWER);
            expect(container.textContent).not.toContain(SECOND);
            expect(container.textContent).not.toContain(SURCHARGE);
            expect(container.textContent).not.toContain(STEER);
            expect(container.textContent).toContain(`${FIRST} (the short one)`);
            expect(toast.error).not.toHaveBeenCalled();
            // Nothing says the message was lost: the edit itself removed it.
            expect(toast.warning).not.toHaveBeenCalled();
            // The agent works on the new turn, so the new message offers no Edit.
            expect(editButtons()).toHaveLength(0);
            // The session is released.
            expect(messageOf(draftOf(editDraftKey('c-2', first)))).toBe('');
        });

        it('sends on Cmd+Enter and from the send button the same way', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            const command = stubEdit(async () => accepted);

            await openEdit(SECOND);
            await press(editField()!, 'Enter', { metaKey: true });

            expect(editsSent(command)).toHaveLength(1);
            expect(frame()).toBeNull();

            await openEdit(FIRST);
            await act(async () => submitButton()!.click());

            expect(editsSent(command)).toHaveLength(2);
        });

        it('sends the files of the message that are left in the box, by their ids', async () => {
            await start(undefined, withTurns([notes, build]));
            await draw('c-2');

            const command = stubEdit(async () => accepted);

            await openEdit(SECOND);

            expect(tilesIn(frame())).toHaveLength(2);
            expect(frame()?.querySelector('[role="group"][aria-label="notes.txt"]')).not.toBeNull();
            expect(frame()?.querySelector('[role="group"][aria-label="build.log"]')).not.toBeNull();

            // One is taken off the message.
            await act(async () =>
                frame()!.querySelector<HTMLButtonElement>('[data-slot="attachments"] button')!.click()
            );
            await press(editField()!, 'Enter');

            expect(editsSent(command).map(([input]) => input)).toEqual([
                { type: 'chat.edit', chatId: 'c-2', itemId: itemsOf()[7].id, text: SECOND, attachmentIds: ['a-build'] },
            ]);
        });

        it('holds the editor open with its words and files when the daemon refuses, and says why', async () => {
            await start(undefined, withTurns([notes]));
            await draw('c-2');
            stubEdit(async () => refusal('Stop the agent to edit this message'));
            await openEdit(SECOND);
            await typeIn(editField()!, ' in blue');
            await press(editField()!, 'Enter');

            expect(toast.error).toHaveBeenCalledExactlyOnceWith({ message: 'Stop the agent to edit this message' });
            expect(frame()).not.toBeNull();
            expect(editField()?.editor.getText()).toBe(`${SECOND} in blue`);
            expect(tilesIn(frame())).toHaveLength(1);
            expect(submitButton()?.hasAttribute('data-pending')).toBe(false);
            // The stream is as it was: nothing was cut.
            expect(container.textContent).toContain(SURCHARGE);
        });

        it('says it could not edit when the refusal has no words, and a second try can go through', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            let attempt = 0;
            const command = stubEdit(async () => (++attempt === 1 ? refusal('') : accepted));

            await openEdit(SECOND);
            await press(editField()!, 'Enter');

            expect(toast.error).toHaveBeenCalledExactlyOnceWith({ message: "Couldn't edit the message" });
            expect(frame()).not.toBeNull();

            await press(editField()!, 'Enter');

            expect(editsSent(command)).toHaveLength(2);
            expect(frame()).toBeNull();
        });

        it('spins while the command is on its way, and cannot be closed meanwhile', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            let release!: () => void;
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });

            stubEdit(async () => {
                await gate;

                return refusal('The agent is busy');
            });
            await openEdit(SECOND);
            await press(editField()!, 'Enter');

            expect(submitButton()?.hasAttribute('data-pending')).toBe(true);

            await press(editField()!, 'Escape');
            await act(async () =>
                frame()!.querySelector<HTMLButtonElement>('button[aria-label="Stop editing"]')!.click()
            );

            expect(frame()).not.toBeNull();

            await act(async () => release());

            expect(submitButton()?.hasAttribute('data-pending')).toBe(false);
            expect(frame()).not.toBeNull();
        });

        it('sends one command for two submits made before the button has drawn its spinner', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            let release!: () => void;
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });
            const command = stubEdit(async () => {
                await gate;

                return refusal('The agent is busy');
            });

            await openEdit(SECOND);
            // Both land in one batch of updates, so the second sees a box that does not yet know an edit has started.
            await act(async () => {
                editField()!.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
                );
                editField()!.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
                );
            });

            expect(editsSent(command)).toHaveLength(1);

            await act(async () => release());
        });

        it('cannot send an empty message', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            const command = vi.spyOn(store, 'command');

            await openEdit(SECOND);
            await act(async () => editField()!.editor.commands.clearContent());

            expect(submitButton()?.disabled).toBe(true);

            await press(editField()!, 'Enter');

            expect(editsSent(command)).toHaveLength(0);
            expect(frame()).not.toBeNull();
        });
    });

    describe('the files of the message when the editor is closed', () => {
        it('are not deleted from the daemon, and the message keeps them, whether or not one was taken off in the editor', async () => {
            await start(undefined, withTurns([notes, build]));
            await draw('c-2');

            const deleted = vi.spyOn(transport, 'deleteAttachment');

            await openEdit(SECOND);
            await act(async () =>
                frame()!.querySelector<HTMLButtonElement>('[data-slot="attachments"] button')!.click()
            );
            await press(editField()!, 'Escape');

            expect(deleted).not.toHaveBeenCalled();
            expect(frame()).toBeNull();
            // The message still shows both, since nothing was sent.
            const message = [...container.querySelectorAll('[data-message]')].find(candidate =>
                candidate.textContent?.includes(SECOND)
            );

            expect(tilesIn(message)).toHaveLength(2);
        });

        it('are all there when the editor is opened again after an earlier one was closed with one taken off', async () => {
            await start(undefined, withTurns([notes, build]));
            await draw('c-2');
            await openEdit(SECOND);
            await act(async () =>
                frame()!.querySelector<HTMLButtonElement>('[data-slot="attachments"] button')!.click()
            );
            await press(editField()!, 'Escape');
            await openEdit(SECOND);

            expect(tilesIn(frame())).toHaveLength(2);
        });

        /** Picks a file in the open editor of the second message, which already has `notes`, and waits for it to be uploaded: the id the daemon gave it. */
        async function uploadExtra() {
            const input = frame()!.querySelector<HTMLInputElement>('input[type="file"]')!;

            Object.defineProperty(input, 'files', {
                value: [new File(['x'], 'extra.txt', { type: 'text/plain' })],
                configurable: true,
            });
            await act(async () => {
                input.dispatchEvent(new Event('change', { bubbles: true }));
            });
            await vi.waitFor(() =>
                expect(filesOf(editDraftKey('c-2', itemsOf()[7].id)).map(file => file.status)).toEqual([
                    'ready',
                    'ready',
                ])
            );

            return filesOf(editDraftKey('c-2', itemsOf()[7].id)).find(file => file.name === 'extra.txt')!.attachment!
                .id;
        }

        it('are told from what the editor uploaded and nobody sent, which goes when the editor is closed', async () => {
            await start(undefined, withTurns([notes]));
            await draw('c-2');

            const deleted = vi.spyOn(transport, 'deleteAttachment');

            await openEdit(SECOND);

            const uploaded = await uploadExtra();

            await press(editField()!, 'Escape');

            expect(deleted).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, uploaded);
        });

        it('are told the same when the person leaves the chat, and what the message had is left alone', async () => {
            await start(undefined, withTurns([notes]));
            await draw('c-2');

            const deleted = vi.spyOn(transport, 'deleteAttachment');

            await openEdit(SECOND);

            const uploaded = await uploadExtra();

            await render('c-3');

            expect(deleted).toHaveBeenCalledExactlyOnceWith(FIXTURE_PROJECT_ID, uploaded);
        });

        it('are all kept when the person leaves the chat while the edit that uses them is on its way: the daemon would refuse an edit whose file was deleted', async () => {
            await start(undefined, withTurns([notes]));
            await draw('c-2');

            let release!: () => void;
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });
            const deleted = vi.spyOn(transport, 'deleteAttachment');
            const command = stubEdit(async () => {
                await gate;

                return accepted;
            });

            await openEdit(SECOND);
            await uploadExtra();
            await press(editField()!, 'Enter');
            await render('c-3');

            expect(editsSent(command)).toHaveLength(1);
            expect(deleted).not.toHaveBeenCalled();

            await act(async () => release());

            expect(deleted).not.toHaveBeenCalled();
            expect(toast.error).not.toHaveBeenCalled();
        });
    });

    describe('a message that goes while the editor is open', () => {
        it("closes the editor with a toast when the stream cuts it, someone else's edit or a fork", async () => {
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            const second = itemsOf()[7];

            await act(async () => store.streams.applyTruncation('r-orch-2', second.seq));
            await render('c-2');

            expect(frame()).toBeNull();
            expect(toast.warning).toHaveBeenCalledExactlyOnceWith({ message: 'The message is no longer available' });
            expect(messageOf(draftOf(editDraftKey('c-2', second.id)))).toBe('');
            expect(editButtons()).toHaveLength(1);
        });

        it('closes it too when the message can no longer be edited', async () => {
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            const { canEdit: _canEdit, ...second } = itemsOf()[7];

            await act(async () => store.streams.applyItem(second));
            await render('c-2');

            expect(frame()).toBeNull();
            expect(toast.warning).toHaveBeenCalledExactlyOnceWith({ message: 'The message is no longer available' });
        });

        it('says nothing while the edit that removes it is on its way, even when the cut comes before the answer to the command', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            let release!: () => void;
            const gate = new Promise<void>(resolve => {
                release = resolve;
            });

            // The daemon cuts the stream and tells the app, and the answer to the command comes later.
            stubEdit(async run => {
                const result = await run();

                await gate;

                return result;
            });
            await openEdit(FIRST);
            await press(editField()!, 'Enter');
            await render('c-2');

            expect(container.textContent).not.toContain(SECOND);
            expect(toast.warning).not.toHaveBeenCalled();

            await act(async () => release());
            await render('c-2');

            expect(frame()).toBeNull();
            expect(toast.warning).not.toHaveBeenCalled();
            expect(toast.error).not.toHaveBeenCalled();
        });

        it('closes the editor, with no word about the message, when the chat turns read only', async () => {
            await start(undefined, withTurns());
            await draw('c-2');
            await openEdit(SECOND);

            const key = editDraftKey('c-2', itemsOf()[7].id);
            const claude = store.agents.find(agent => agent.id === 'claude')!;

            await act(async () => {
                claude.enabled = false;
                claude.status = 'disabled';
            });
            await render('c-2');

            expect(frame()).toBeNull();
            expect(toast.warning).not.toHaveBeenCalled();
            expect(messageOf(draftOf(key))).toBe('');
        });
    });

    describe('an agent that starts working while the editor is open', () => {
        it('holds Submit until it stops, since the daemon would refuse the edit, and keeps the words in the box meanwhile', async () => {
            await start(undefined, withTurns());
            await draw('c-2');

            const command = vi.spyOn(store, 'command');
            const run = store.selectedProject!.runs.get('r-orch-2')!;

            await openEdit(SECOND);
            await typeIn(editField()!, ' in blue');
            // The daemon's update replaces the run, as the store keeps runs as they come.
            await act(async () => {
                store.selectedProject!.runs.set(run.id, { ...run, status: 'running' });
            });
            await render('c-2');

            expect(frame()).not.toBeNull();
            expect(submitButton()?.disabled).toBe(true);

            await press(editField()!, 'Enter');

            expect(editsSent(command)).toHaveLength(0);
            expect(toast.error).not.toHaveBeenCalled();

            await act(async () => {
                store.selectedProject!.runs.set(run.id, { ...run, status: 'succeeded' });
            });
            await render('c-2');

            expect(submitButton()?.disabled).toBe(false);
            expect(editField()?.editor.getText()).toBe(`${SECOND} in blue`);
        });
    });
});

describe('requests for permission', () => {
    const withApprovals = (fixtures: FixtureData) => void withFixtureApprovals(fixtures);
    /** The last card that asks for this (`Run this command`, `Change these files`, `Use <tool>`): the chat has an answered request for a command before its open one. */
    const card = (heading: string) =>
        [...container.querySelectorAll<HTMLElement>(`div[role="group"][aria-label="${heading}"]`)].at(-1) ?? null;
    const cardButton = (heading: string, label: string) =>
        [...(card(heading)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
            candidate => candidate.textContent === label
        );

    it('draws each request in the stream, and a click on a decision sends it with the run and the request, and an allowed card leaves the stream', async () => {
        await start(undefined, withApprovals);
        await draw(FIXTURE_APPROVALS_CHAT_ID);

        expect(card('Run this command')).not.toBeNull();
        expect(card('Change these files')).not.toBeNull();
        expect(card('Use mcp__docs__publish')).not.toBeNull();

        const command = vi.spyOn(store, 'command');

        await act(async () => cardButton('Run this command', 'Allow once')!.click());
        await render(FIXTURE_APPROVALS_CHAT_ID);

        expect(command).toHaveBeenCalledWith({
            type: 'run.decide',
            runId: 'r-orch-8',
            approvalId: 'apv-2',
            decision: 'allow_once',
        });
        // An allowed request is not kept in the history: the card is gone, the command it let through stays.
        expect(card('Run this command')).toBeNull();
        // The other two still wait, and so does the run.
        expect(cardButton('Change these files', 'Allow once')).toBeDefined();
        expect(store.selectedProject!.runs.get('r-orch-8')?.status).toBe('waiting_user');
    });

    it('lets the person decide while the run is in another state, because the card goes by its own', async () => {
        await start(undefined, fixtures => {
            withFixtureApprovals(fixtures);
            fixtures.runs.find(run => run.id === 'r-orch-8')!.status = 'waiting_background';
        });
        await draw(FIXTURE_APPROVALS_CHAT_ID);

        expect(cardButton('Change these files', 'Deny')).toBeDefined();

        const command = vi.spyOn(store, 'command');

        await act(async () => cardButton('Change these files', 'Deny')!.click());

        expect(command).toHaveBeenCalledWith({
            type: 'run.decide',
            runId: 'r-orch-8',
            approvalId: 'apv-3',
            decision: 'reject',
        });
    });

    it('tells the person when the daemon refuses a decision, and leaves the card open', async () => {
        await start(undefined, withApprovals);
        await draw(FIXTURE_APPROVALS_CHAT_ID);
        vi.spyOn(store, 'command').mockResolvedValue({
            ok: false,
            error: { code: 'conflict', message: 'The agent is gone' },
        } as CommandResult);

        await act(async () => cardButton('Run this command', 'Deny')!.click());
        await render(FIXTURE_APPROVALS_CHAT_ID);

        expect(toast.error).toHaveBeenCalledWith({ message: 'The agent is gone' });
        expect(cardButton('Run this command', 'Deny')?.disabled).toBe(false);
    });
});

describe('a chat whose orchestrator waits for an answer', () => {
    // c-3 is a chat with Autopilot off whose orchestrator waits at the question "Where should bookings be stored?".
    const form = () => container.querySelector('form');
    const send = () => form()?.querySelector<HTMLButtonElement>('button[aria-label="Next"]');
    const cancel = () =>
        [...(form()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(b => b.textContent === 'Cancel');
    // The message box stands in the overlay under the stream; while a question waits it is out of the way, not taken apart.
    const messageBox = () =>
        container
            .querySelector<HTMLElement>(`.${styles.overlay} [contenteditable="true"]`)
            ?.closest<HTMLElement>('[hidden]') ?? null;

    it.each([
        { name: 'same text', draft: 'Keep the bookings local', extraFile: false, older: false, pending: false },
        { name: 'older answer', draft: 'Keep the bookings local', extraFile: false, older: true, pending: false },
        {
            name: 'edited text',
            draft: 'Keep the bookings local for now',
            extraFile: false,
            older: false,
            pending: true,
        },
        { name: 'unsent file', draft: 'Keep the bookings local', extraFile: true, older: false, pending: true },
    ])(
        'keeps the unsent draft indicator only for content the question did not send ($name)',
        async ({ name, draft, extraFile, older, pending }) => {
            const chatId = 'c-3';
            const runId = 'r-orch-3';
            const questionId = `q-draft-${name.replaceAll(' ', '-')}`;
            const key = questionNoteKey(chatId, questionId);
            await start(undefined, data => {
                data.runs.find(run => run.id === runId)!.status = 'succeeded';
                const item = data.items[runId]?.find(entry => entry.body.kind === 'question');
                if (item?.body.kind === 'question') {
                    item.body = {
                        ...item.body,
                        questionId,
                        answer: 'SQLite',
                        note: { text: 'Keep the bookings local' },
                    };
                }
            });
            if (older) {
                const items = data.items[runId]!;
                const question = items.find(item => item.body.kind === 'question')!;
                Object.assign(transport, {
                    getHistory: async (_runId: string, before?: number) =>
                        before === undefined
                            ? {
                                  items: items.filter(item => item.seq > question.seq),
                                  before: question.seq + 1,
                                  cursor: 'history',
                              }
                            : { items: items.filter(item => item.seq < before), cursor: 'history' },
                });
            }
            saveDraft(key, docOfMessage(draft));
            const attachment = { id: 'new-bookings', name: 'bookings.txt', mediaType: 'text/plain', size: 10 };
            if (extraFile) setFiles(key, [{ key: attachment.id, ...attachment, attachment, status: 'ready' }]);

            try {
                await draw(chatId);

                if (older)
                    expect(store.streams.of(runId).items.some(item => item.body.kind === 'question')).toBe(false);
                expect({
                    pending: hasQuestionDraftForChat(chatId),
                    text: messageOf(draftOf(key)),
                    files: filesOf(key).map(file => file.key),
                }).toEqual({ pending, text: draft, files: extraFile ? ['new-bookings'] : [] });
            } finally {
                await act(async () => {
                    dropDraft(key);
                    setFiles(key, []);
                });
            }
        }
    );

    it('draws the question in the stream as the words of the agent with the form under them, and hides the message box', async () => {
        await start();
        await draw('c-3');

        expect(container.querySelectorAll('form')).toHaveLength(1);
        expect(form()?.closest(`.${styles.overlay}`)).toBeNull();
        expect(container.textContent).toContain('Where should bookings be stored?');
        expect(container.textContent).not.toContain('Answer in the box below');
        expect(messageBox()).not.toBeNull();
    });

    it('answers the run with the option that was picked and returns focus to the message box', async () => {
        await start(undefined, data => data.chatTaskLinks.push({ chatId: 'c-3', taskId: 't-20' }));
        ui().openSidePanelTab('changes');
        await draw('c-3');

        const command = vi.spyOn(store, 'command');
        const banner = container.querySelector('[aria-label="Chat tasks"]')!;
        expect(banner.closest('[hidden]')).not.toBeNull();

        await act(async () =>
            [...container.querySelectorAll<HTMLElement>('[role="row"]')]
                .find(r => r.textContent?.includes('SQLite'))!
                .click()
        );
        await act(async () => {
            send()!.focus();
            send()!.click();
        });

        expect(command).toHaveBeenCalledWith({
            type: 'run.answer',
            runId: 'r-orch-3',
            questionId: 'q-store',
            answer: 'SQLite',
        });

        await draw('c-3');

        expect(form()).toBeNull();
        expect(messageBox()).toBeNull();
        await vi.waitFor(() => expect(document.activeElement).toBe(field()));
        expect(container.querySelector('[aria-label="Chat tasks"]')).toBe(banner);
        expect(banner.closest('[hidden]')).toBeNull();
        expect(container.textContent).toContain('SQLite');
    });

    it('preserves focus elsewhere when an answer finishes submitting', async () => {
        await start();
        await draw('c-3');
        const { promise, resolve } = Promise.withResolvers<void>();
        const submit = store.command.bind(store);
        vi.spyOn(store, 'command').mockImplementationOnce(async command => {
            await promise;
            return submit(command);
        });
        const elsewhere = document.body.appendChild(document.createElement('button'));
        try {
            await act(async () => form()?.querySelector<HTMLElement>('[role="row"]')?.click());
            await act(async () => send()!.click());
            elsewhere.focus();
            await act(async () => resolve());
            await draw('c-3');
            await act(async () => new Promise(requestAnimationFrame));

            expect(form()).toBeNull();
            expect(document.activeElement).toBe(elsewhere);
        } finally {
            resolve();
            elsewhere.remove();
        }
    });

    it('returns the unsent note to the message box when the question is cancelled', async () => {
        await start();
        saveDraft('c-3', docOfMessage('Keep this draft'));
        const heldFile = {
            key: 'file-already-in-the-box',
            name: 'bookings.txt',
            mediaType: 'text/plain',
            size: 18,
        } as const;
        setFiles('c-3', [{ ...heldFile, status: 'error' }]);
        await draw('c-3');

        const command = vi.spyOn(store, 'command');

        await act(async () => cancel()!.click());

        expect(command).toHaveBeenCalledWith({ type: 'run.cancelQuestion', runId: 'r-orch-3', questionId: 'q-store' });
        await draw('c-3');
        expect(container.textContent).toContain('SQLite');
        expect(messageBox()).toBeNull();
        expect(container.querySelector(`.${styles.overlay} [contenteditable="true"]`)?.textContent).toBe(
            'Keep this draft'
        );
        expect(filesOf('c-3')).toEqual([{ ...heldFile, status: 'error' }]);
        dropDraft('c-3');
        setFiles('c-3', []);
    });

    it('shows the attach button only while the own answer is selected', async () => {
        await start();
        await draw('c-3');

        const own = container.querySelector('[data-own-answer]');

        expect(own?.querySelector('[contenteditable="true"]')).not.toBeNull();
        expect(own?.querySelector('textarea')).toBeNull();
        expect(own?.querySelector('button[aria-label="Attach files"]')).toBeNull();
        await act(async () => own?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus());
        expect(own?.querySelector('button[aria-label="Attach files"]')).not.toBeNull();
        await act(async () => form()?.querySelector<HTMLElement>('[role="row"]')?.click());
        expect(own?.querySelector('button[aria-label="Attach files"]')).toBeNull();
    });

    it('leaves an in-progress composer draft untouched when the agent asks a question', async () => {
        await start();
        const runs = store.selectedProject!.runs;
        const waiting = runs.get('r-orch-3')!;
        runs.set(waiting.id, { ...waiting, status: 'running' });
        await draw('c-3');
        const editor = field() as HTMLElement & { editor: Editor };
        await act(async () => {
            editor.editor.commands.insertContent('Half a thought');
        });
        runs.set(waiting.id, waiting);
        await draw('c-3');

        expect(form()?.querySelector('[contenteditable][aria-label="Additional note"]')).toBeNull();
        expect(messageBox()?.textContent).toContain('Half a thought');
        const command = vi.spyOn(store, 'command');
        await act(async () => form()?.querySelector<HTMLElement>('[role="row"]')?.click());
        await act(async () => send()!.click());
        expect(command).toHaveBeenCalledWith({
            type: 'run.answer',
            runId: waiting.id,
            questionId: 'q-store',
            answer: 'SQLite',
        });
        dropDraft('c-3');
    });

    it('sends a per-question note from the separated footer tray on a single-question card', async () => {
        await start();
        await draw('c-3');

        const command = vi.spyOn(store, 'command');
        await act(async () => form()?.querySelector<HTMLElement>('[role="row"]')?.click());
        const trigger = form()?.querySelector<HTMLButtonElement>('[data-question-note-tray] button');
        expect(trigger).not.toBeNull();
        await act(async () => trigger!.click());

        const noteEditor = form()?.querySelector<HTMLElement>('[data-question-note-tray] [contenteditable="true"]') as
            | (HTMLElement & { editor: Editor })
            | null;
        expect(noteEditor).not.toBeNull();
        await act(async () => {
            noteEditor!.editor.commands.insertContent('Enable WAL mode');
        });
        await act(async () => send()!.click());

        expect(command).toHaveBeenCalledWith({
            type: 'run.answer',
            runId: 'r-orch-3',
            questionId: 'q-store',
            answers: {
                'q-store': {
                    answer: 'SQLite',
                    note: { text: 'Enable WAL mode' },
                },
            },
        });
    });

    it('keeps an unsent per-question note recoverable when a question is cancelled while the composer is occupied', async () => {
        await start();
        const runs = store.selectedProject!.runs;
        const waiting = runs.get('r-orch-3')!;
        runs.set(waiting.id, { ...waiting, status: 'running' });
        await draw('c-3');
        await act(async () => {
            (field() as HTMLElement & { editor: Editor }).editor.commands.insertContent('Existing composer draft');
        });
        runs.set(waiting.id, waiting);
        await draw('c-3');

        await act(async () => form()?.querySelector<HTMLElement>('[role="row"]')?.click());
        await act(async () => form()?.querySelector<HTMLButtonElement>('[data-question-note-tray] button')?.click());
        const noteEditor = form()?.querySelector<HTMLElement>('[data-question-note-tray] [contenteditable="true"]') as
            | (HTMLElement & { editor: Editor })
            | null;
        await act(async () => {
            noteEditor!.editor.commands.insertContent('Do not lose this sub-note');
        });

        const cancelBtn = [...(form()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find(
            button => button.textContent === 'Cancel'
        );
        await act(async () => cancelBtn!.click());

        expect(container.textContent).toContain('Do not lose this sub-note');
        expect(messageBox()?.textContent).toContain('Existing composer draft');
        dropDraft('c-3');
        dropDraft('question:c-3:q-store:q-store:');
    });

    it('cancels the auto-answer timeout when the user selects an option', async () => {
        await start(undefined, data => {
            const item = data.items['r-orch-3']?.find(entry => entry.body.kind === 'question');
            if (item?.body.kind === 'question') {
                item.body.autoAnswerAt = Date.now() + 180_000;
            }
        });
        await draw('c-3');

        expect(form()?.textContent).toContain('Auto-answer in');
        const command = vi.spyOn(store, 'command');
        await act(async () => form()?.querySelector<HTMLElement>('[role="row"]')?.click());

        expect(command).toHaveBeenCalledWith({
            type: 'run.cancelQuestionTimeout',
            runId: 'r-orch-3',
            questionId: 'q-store',
        });
        expect(form()?.textContent).not.toContain('Auto-answer in');
    });

    it('cancels the auto-answer timeout when switching into a chat with a waiting question', async () => {
        await start(undefined, data => {
            const item = data.items['r-orch-3']?.find(entry => entry.body.kind === 'question');
            if (item?.body.kind === 'question') {
                item.body.autoAnswerAt = Date.now() + 180_000;
            }
        });

        // Start in a neighboring chat: c-3's auto-answer timer stays untouched while user is in c-1.
        await draw('c-1');
        const command = vi.spyOn(store, 'command');
        expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'run.cancelQuestionTimeout' }));

        // Switching to c-3 cancels the waiting question's timeout right away.
        await draw('c-3');
        expect(command).toHaveBeenCalledWith({
            type: 'run.cancelQuestionTimeout',
            runId: 'r-orch-3',
            questionId: 'q-store',
        });
        expect(form()?.textContent).not.toContain('Auto-answer in');
    });

    it('keeps the timer running when a question appears in the open chat until the user moves the pointer or scrolls', async () => {
        await start(undefined, data => {
            const item = data.items['r-orch-3']?.find(entry => entry.body.kind === 'question');
            if (item?.body.kind === 'question') {
                item.body.autoAnswerAt = Date.now() + 180_000;
            }
        });
        await draw('c-3');

        const command = vi.spyOn(store, 'command');
        const page = container.firstElementChild as HTMLElement;

        // Stationary pointer events do not cancel the countdown.
        await act(async () => {
            page.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 300, clientY: 200 }));
            page.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 301, clientY: 200 }));
        });
        expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'run.cancelQuestionTimeout' }));
        expect(form()?.textContent).toContain('Auto-answer in');

        // Real pointer movement in the chat cancels the countdown once.
        await act(async () => {
            page.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 320, clientY: 200 }));
            page.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 340, clientY: 200 }));
        });
        expect(command).toHaveBeenCalledTimes(1);
        expect(command).toHaveBeenCalledWith({
            type: 'run.cancelQuestionTimeout',
            runId: 'r-orch-3',
            questionId: 'q-store',
        });
        expect(form()?.textContent).not.toContain('Auto-answer in');
    });

    it('keeps the timer running while Settings covers the chat and cancels it once the chat is revealed', async () => {
        await start(undefined, data => {
            const item = data.items['r-orch-3']?.find(entry => entry.body.kind === 'question');
            if (item?.body.kind === 'question') {
                item.body.autoAnswerAt = Date.now() + 180_000;
            }
        });
        await act(async () => {
            store.ui.openSettings();
        });
        await draw('c-3');

        const command = vi.spyOn(store, 'command');
        expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'run.cancelQuestionTimeout' }));
        expect(form()?.textContent).toContain('Auto-answer in');

        await act(async () => {
            store.ui.closeSettings();
        });
        await render('c-3');

        expect(command).toHaveBeenCalledWith({
            type: 'run.cancelQuestionTimeout',
            runId: 'r-orch-3',
            questionId: 'q-store',
        });
        expect(form()?.textContent).not.toContain('Auto-answer in');
    });
});
