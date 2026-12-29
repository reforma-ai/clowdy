// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    type FixtureData,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { ConversationHeader } from './ConversationHeader';

import type { Chat, Run } from '@clowdy/protocol';
import type { KeyValueStorage } from '../../stores/storage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/*
 * The header over a conversation, on the fixture project. Threads: c-6 "Ship the checkout" > c-6a "Fix the price rounding" (working) > c-6a1 "Check the
 * currency table" (done). Sub-agents of c-1 "Simplify booking": r-na-02 (working, "Find where the price is computed"), r-na-03 (working, "Update the booking form") and
 * r-na-01 (done, "Map the booking flow"). A sub-agent is named by what it was asked to do. The test build has no MobX observer plugin, so the view is drawn again by hand after a change.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const open = async (change?: (data: FixtureData) => void) => {
    const data = createFixtureData();

    change?.(data);
    store.dispose();
    store = new RootStore(new FixtureTransport({ data }), { storage: memoryStorage() });
    await store.load();
};
const ui = () => store.ui.forProject(FIXTURE_PROJECT_ID);
const chatOf = (id: string): Chat => store.selectedProject!.chats.get(id)!;
const runOf = (id: string): Run => store.selectedProject!.runs.get(id)!;
const draw = (
    chat: Chat | undefined,
    subagent?: Run,
    extra?: { canJumpToLastPrompt?: boolean; onJumpToLastPrompt?: () => void }
) =>
    act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <ConversationHeader chat={chat} subagent={subagent} {...extra} />
            </RootStoreProvider>
        )
    );
const path = () => container.querySelector('nav[aria-label="Conversation path"]');
const pathText = () => [...(path()?.querySelectorAll('li') ?? [])].map(item => item.textContent);
const part = (label: string) =>
    [...(path()?.querySelectorAll('li') ?? [])].find(item => item.textContent === label) as HTMLElement | undefined;
const press = (label: string) => act(async () => part(label)!.querySelector('button')!.click());

beforeEach(async () => {
    store = new RootStore(new FixtureTransport({ data: createFixtureData() }), { storage: memoryStorage() });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
});

describe('ConversationHeader, a chat', () => {
    it('shows its title alone, as the page it is, with nothing to press', async () => {
        await draw(chatOf('c-6'));

        expect(pathText()).toEqual(['Ship the checkout']);
        expect(path()?.querySelector('button')).toBeNull();
        expect(path()?.querySelector('[aria-current="page"]')?.textContent).toBe('Ship the checkout');
    });

    it('has no status of the run, whether it works, waits for the person or is done', async () => {
        for (const id of ['c-1', 'c-3', 'c-6']) {
            await draw(chatOf(id));

            expect(container.querySelector('[data-tone]')).toBeNull();
            expect(container.textContent).toBe(chatOf(id).title);
        }
    });

    it('has no summary line, no Stop, no model and no mode', async () => {
        // Info is on the rail, leaving the header free of its former button.
        for (const id of ['c-3', 'c-1']) {
            await draw(chatOf(id));

            expect(container.querySelector('button[aria-label="Chat summary"]')).toBeNull();
            expect(container.textContent).toBe(chatOf(id).title);
        }
    });
});

describe('ConversationHeader, the checkout of the chat', () => {
    const mark = () => container.querySelector('[data-pr-state], [data-comparison-ahead]');

    // The one of the test page never answers, and without one everything is in view.
    beforeEach(() => vi.stubGlobal('IntersectionObserver', undefined));
    afterEach(() => vi.unstubAllGlobals());

    const openPhone = async (worktree: 'open' | 'none') => {
        await open(data => {
            withFixtureWorkspace(data);
            data.pullRequests['/Users/dev/car-rental'] = { checkout: 'none', worktree };
        });
        runInAction(() => (store.ui.compact = true));
    };

    it('has the pull request of its worktree on a phone', async () => {
        await openPhone('open');
        await draw(chatOf('c-9'));

        await vi.waitFor(async () => {
            // A new object for the chat draws the badge again.
            await draw({ ...chatOf('c-9') });
            expect(mark()?.getAttribute('data-pr-state')).toBe('open');
        });
    });

    it('has the commits of its worktree when it has no pull request', async () => {
        await openPhone('none');
        await draw(chatOf('c-9'));

        await vi.waitFor(() => expect(mark()?.hasAttribute('data-comparison-ahead')).toBe(true));
        expect(mark()?.tagName).toBe('BUTTON');
    });

    it('has neither beside a list that says it, nor for a checkout with nothing of its own', async () => {
        await openPhone('open');
        await draw(chatOf('c-1'));
        await act(async () => new Promise(done => setTimeout(done, 50)));
        expect(mark()).toBeNull();

        runInAction(() => (store.ui.compact = false));
        await draw(chatOf('c-9'));
        await act(async () => new Promise(done => setTimeout(done, 50)));
        expect(mark()).toBeNull();
    });
});

describe('ConversationHeader, a thread', () => {
    it('shows the saved role in the thread header only when known', async () => {
        const badge = () => container.querySelector('[data-slot="delegation-role"]');
        await draw({ ...chatOf('c-6a'), delegationRole: { id: 'research', label: 'Research' } });
        expect(badge()?.textContent).toBe('Research');
        expect(badge()?.getAttribute('title')).toBe('Research');
        await draw({ ...chatOf('c-6a'), delegationRole: { id: 'research', label: 'Research' } }, runOf('r-na-02'));
        expect(badge()).toBeNull();
        await draw(chatOf('c-6a'));
        expect(badge()).toBeNull();
        await draw(chatOf('c-6'));
        expect(badge()).toBeNull();
    });

    it('shows the chat it belongs to and then its own title', async () => {
        await draw(chatOf('c-6a'));

        expect(pathText()).toEqual(['Ship the checkout', 'Fix the price rounding']);
        expect(path()?.querySelector('[aria-current="page"]')?.textContent).toBe('Fix the price rounding');
    });

    it('shows the whole path of a thread of a thread, and each part above the page opens that chat', async () => {
        await draw(chatOf('c-6a1'));

        expect(pathText()).toEqual(['Ship the checkout', 'Fix the price rounding', 'Check the currency table']);

        await press('Fix the price rounding');
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6a'));

        await press('Ship the checkout');
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6'));
    });

    it('names a parent in the archive without opening it', async () => {
        await open(data => {
            data.chats.find(chat => chat.id === 'c-6a')!.archivedAt = Date.now();
        });
        await draw(chatOf('c-6a1'));

        expect(pathText()).toEqual(['Ship the checkout', 'Fix the price rounding', 'Check the currency table']);
        expect(part('Fix the price rounding')!.querySelector('button')!.disabled).toBe(true);
        expect(part('Ship the checkout')!.querySelector('button')!.disabled).toBe(false);
    });

    it('starts its path below a parent that is gone', async () => {
        await open(data => {
            data.chats = data.chats.filter(chat => chat.id !== 'c-6a');
        });
        await draw(chatOf('c-6a1'));

        expect(pathText()).toEqual(['Check the currency table']);
    });
});

describe('ConversationHeader, a sub-agent', () => {
    it('shows the path of its chat and then its own name as the people read it', async () => {
        await draw(chatOf('c-1'), runOf('r-na-03'));

        expect(pathText()).toEqual(['Simplify booking', 'Update the booking form']);
        expect(path()?.querySelector('[aria-current="page"]')?.textContent).toBe('Update the booking form');
        expect(container.textContent).not.toContain('General agent');
        expect(container.textContent).not.toContain('general-purpose');
        expect(container.textContent).not.toContain('Orchestrator');
    });

    it('opens its chat from the first part, which leaves the sub-agent', async () => {
        ui().openRun('r-na-02');
        await draw(chatOf('c-1'), runOf('r-na-02'));
        await press('Simplify booking');

        await vi.waitFor(() => expect(ui().chatId).toBe('c-1'));
        expect(ui().runId).toBeNull();
    });

    it('is named by what it was asked to do, once: no line for it under the path', async () => {
        await draw(chatOf('c-1'), runOf('r-na-02'));

        expect(pathText()).toEqual(['Simplify booking', 'Find where the price is computed']);
        expect(container.textContent!.split('Find where the price is computed')).toHaveLength(2);
    });

    it('is named by its type when it was given no purpose', async () => {
        await draw(chatOf('c-1'), { ...runOf('r-na-02'), summary: '' });

        expect(pathText()).toEqual(['Simplify booking', 'Explore agent']);
    });

    it('has no status of the sub-agent either', async () => {
        for (const run of [
            runOf('r-na-02'),
            runOf('r-na-01'),
            { ...runOf('r-na-02'), status: 'waiting_user' as const },
        ]) {
            await draw(chatOf('c-1'), run);

            expect(container.querySelector('[data-tone]')).toBeNull();
        }
    });

    it('goes below a thread: every chat above it, then the sub-agent', async () => {
        await open(data => {
            data.runs.push({
                ...data.runs.find(run => run.id === 'r-na-02')!,
                id: 'r-na-70',
                parentRunId: 'r-orch-6a',
                rootRunId: 'r-orch-6a',
            });
        });
        await draw(chatOf('c-6a'), runOf('r-na-70'));

        expect(pathText()).toEqual(['Ship the checkout', 'Fix the price rounding', 'Find where the price is computed']);

        await press('Ship the checkout');
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6'));
    });

    it('adds the sub-agents it runs inside, and each opens its own page', async () => {
        await open(data => {
            data.runs.push({
                ...data.runs.find(run => run.id === 'r-na-02')!,
                id: 'r-na-71',
                parentRunId: 'r-na-03',
            });
        });
        await draw(chatOf('c-1'), runOf('r-na-71'));

        expect(pathText()).toEqual(['Simplify booking', 'Update the booking form', 'Find where the price is computed']);

        await press('Update the booking form');
        await vi.waitFor(() => expect(ui().runId).toBe('r-na-03'));
    });

    it('names an archived chat above a sub-agent without opening it, and opens the ones that are not', async () => {
        await open(data => {
            data.chats.find(chat => chat.id === 'c-6')!.archivedAt = Date.now();
            data.runs.push({
                ...data.runs.find(run => run.id === 'r-na-02')!,
                id: 'r-na-72',
                parentRunId: 'r-orch-6a',
                rootRunId: 'r-orch-6a',
            });
        });
        await draw(chatOf('c-6a'), runOf('r-na-72'));

        expect(pathText()).toEqual(['Ship the checkout', 'Fix the price rounding', 'Find where the price is computed']);
        expect(part('Ship the checkout')!.querySelector('button')!.disabled).toBe(true);
        expect(part('Fix the price rounding')!.querySelector('button')!.disabled).toBe(false);
    });

    it('goes below a thread twice over: its chats, the sub-agent it runs inside, and its own name', async () => {
        await open(data => {
            const general = {
                ...data.runs.find(run => run.id === 'r-na-03')!,
                id: 'r-na-73',
                parentRunId: 'r-orch-6a',
                rootRunId: 'r-orch-6a',
            };

            data.runs.push(general, { ...general, id: 'r-na-74', parentRunId: 'r-na-73' });
        });
        await draw(chatOf('c-6a'), runOf('r-na-74'));

        expect(pathText()).toEqual([
            'Ship the checkout',
            'Fix the price rounding',
            'Update the booking form',
            'Update the booking form',
        ]);

        await press('Ship the checkout');
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6'));
    });

    it('is the sub-agent alone when its chat is gone', async () => {
        await draw(undefined, runOf('r-na-02'));

        expect(pathText()).toEqual(['Find where the price is computed']);
    });
});

describe('ConversationHeader, a long path', () => {
    const deep = (data: FixtureData) => {
        const base = data.chats.find(chat => chat.id === 'c-6a1')!;

        for (const [index, parent] of ['c-6a1', 'c-x1', 'c-x2'].entries())
            data.chats.push({ ...base, id: `c-x${index + 1}`, title: `Deeper ${index + 1}`, parentChatId: parent });
    };

    it('does not fold a path of exactly four parts', async () => {
        await open(deep);
        await draw(chatOf('c-x1'));

        expect(pathText()).toEqual([
            'Ship the checkout',
            'Fix the price rounding',
            'Check the currency table',
            'Deeper 1',
        ]);
        expect(container.querySelector('nav li:nth-child(2) button')?.textContent).toBe('Fix the price rounding');
    });

    it('moves the keyboard to the first part the … uncovered', async () => {
        await open(deep);
        await draw(chatOf('c-x3'));
        await act(async () => container.querySelector<HTMLButtonElement>('nav li:nth-child(2) button')!.click());

        expect(document.activeElement?.textContent).toBe('Fix the price rounding');
    });

    it('folds its middle into …, keeping the first part, the last two and the page', async () => {
        await open(deep);
        await draw(chatOf('c-x3'));

        expect(pathText()).toEqual(['Ship the checkout', '…Show 3 more', 'Deeper 2', 'Deeper 3']);
        expect(path()?.querySelector('[aria-current="page"]')?.textContent).toBe('Deeper 3');
    });

    it('shows every part once the … is pressed, and each opens its page', async () => {
        await open(deep);
        await draw(chatOf('c-x3'));
        await act(async () => container.querySelector<HTMLButtonElement>('nav li:nth-child(2) button')!.click());

        expect(pathText()).toEqual([
            'Ship the checkout',
            'Fix the price rounding',
            'Check the currency table',
            'Deeper 1',
            'Deeper 2',
            'Deeper 3',
        ]);

        await press('Check the currency table');
        await vi.waitFor(() => expect(ui().chatId).toBe('c-6a1'));
    });

    it('folds the path of a sub-agent too, and the sub-agent stays as the last part', async () => {
        await open(deep);
        await draw(chatOf('c-x3'), runOf('r-na-02'));

        expect(pathText()).toEqual([
            'Ship the checkout',
            '…Show 4 more',
            'Deeper 3',
            'Find where the price is computed',
        ]);
        expect(path()?.querySelector('[aria-current="page"]')?.textContent).toBe('Find where the price is computed');
    });
});

describe('ConversationHeader, renaming the chat', () => {
    const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Chat title"]');
    const doubleClick = (label: string) =>
        act(async () => {
            part(label)!
                .querySelector('span[title]')!
                .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        });
    const type = (value: string) =>
        act(async () => {
            const input = field()!;

            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
    const key = (name: string) =>
        act(async () => {
            field()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
        });
    const leave = () => act(async () => field()!.dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
    let command: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        command = vi.spyOn(store, 'command').mockResolvedValue({ ok: true, requestId: 'r', data: {} });
    });

    it('turns the title into a field on a double click, with the name in it', async () => {
        await draw(chatOf('c-1'));

        expect(field()).toBeNull();

        await doubleClick('Simplify booking');

        expect(field()?.value).toBe('Simplify booking');
        expect(command).not.toHaveBeenCalled();
    });

    it('renames the chat on Enter, with the name trimmed, and the field goes', async () => {
        await draw(chatOf('c-1'));
        await doubleClick('Simplify booking');
        await type('  Simplify the booking  ');
        await key('Enter');

        expect(command).toHaveBeenCalledExactlyOnceWith({
            type: 'chat.rename',
            chatId: 'c-1',
            title: 'Simplify the booking',
        });
        expect(field()).toBeNull();
    });

    it('renames the chat when the field is left, once', async () => {
        await draw(chatOf('c-1'));
        await doubleClick('Simplify booking');
        await type('Booking');
        await leave();

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'chat.rename', chatId: 'c-1', title: 'Booking' });
        expect(field()).toBeNull();
    });

    it('keeps the name on Escape, also when the field is left after it', async () => {
        await draw(chatOf('c-1'));
        await doubleClick('Simplify booking');
        await type('Booking');
        await key('Escape');

        expect(command).not.toHaveBeenCalled();
        expect(field()).toBeNull();
        expect(path()?.textContent).toBe('Simplify booking');
    });

    it('sends nothing for a name that is empty or has not changed', async () => {
        await draw(chatOf('c-1'));
        await doubleClick('Simplify booking');
        await type('   ');
        await key('Enter');
        await doubleClick('Simplify booking');
        await key('Enter');

        expect(command).not.toHaveBeenCalled();
    });

    it('renames a thread from its own page, which is the last part of its path', async () => {
        await draw(chatOf('c-6a1'));
        await doubleClick('Check the currency table');

        expect(field()?.value).toBe('Check the currency table');

        await type('Currencies');
        await key('Enter');

        expect(command).toHaveBeenCalledExactlyOnceWith({ type: 'chat.rename', chatId: 'c-6a1', title: 'Currencies' });
    });

    it('does not rename what is not the chat of the page: a part above it, a sub-agent', async () => {
        await draw(chatOf('c-6a1'));
        await act(async () => {
            part('Ship the checkout')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        });

        expect(field()).toBeNull();

        await draw(chatOf('c-1'), runOf('r-na-02'));
        await doubleClick('Find where the price is computed');

        expect(field()).toBeNull();
    });
});

describe('ConversationHeader, the menu of the chat', () => {
    const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label="Chat actions"]');
    const items = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const choose = async (name: string) => {
        await act(async () => trigger()!.click());
        await act(async () =>
            items()
                .find(item => item.textContent === name)!
                .click()
        );
    };

    it('archives the chat on show and goes on to the next one', async () => {
        const chat = chatOf('c-2');
        const command = vi.spyOn(store, 'command');

        ui().openChat(chat.id);
        await draw(chat);
        await choose('Archive');

        expect(command).toHaveBeenCalledWith({ type: 'chat.setArchived', chatId: chat.id, archived: true });
        await vi.waitFor(() => expect(ui().chatId).not.toBe(chat.id));
    });

    it('renames the chat in its title', async () => {
        await draw(chatOf('c-2'));
        await choose('Rename');
        await vi.waitFor(async () => {
            await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
            expect(container.querySelector('input[aria-label="Chat title"]')).not.toBeNull();
        });
        expect(trigger()).toBeNull();
    });

    it('offers to move a thread to the top, and archives nothing that works', async () => {
        await draw(chatOf('c-6a'));
        await act(async () => trigger()!.click());

        const named = (name: string) => items().find(item => item.textContent === name);
        expect(named('Move to root chats')).toBeDefined();
        expect(named('Archive')!.getAttribute('aria-disabled')).toBe('true');
    });

    it('is not there on a sub-agent or a chat in the archive', async () => {
        await draw(chatOf('c-1'), runOf('r-na-02'));
        expect(trigger()).toBeNull();
        await draw({ ...chatOf('c-2'), archivedAt: 1 });
        expect(trigger()).toBeNull();
    });
});

describe('ConversationHeader, Info access', () => {
    it('does not show the former summary button on a chat, thread, or sub-agent', async () => {
        await draw(chatOf('c-1'));
        expect(container.querySelector('button[aria-label="Chat summary"]')).toBeNull();
        await draw(chatOf('c-6a'));
        expect(container.querySelector('button[aria-label="Chat summary"]')).toBeNull();
        await draw(chatOf('c-1'), runOf('r-na-02'));
        expect(container.querySelector('button[aria-label="Chat summary"]')).toBeNull();
    });
});

describe('ConversationHeader, jump to last prompt', () => {
    const jumpButton = () =>
        [...container.querySelectorAll('button')].find(button => button.textContent === 'Jump to last prompt') ?? null;

    it('shows the muted text link on the right when enabled and calls the handler on press', async () => {
        const onJump = vi.fn();

        await draw(chatOf('c-1'), undefined, { canJumpToLastPrompt: false, onJumpToLastPrompt: onJump });
        expect(jumpButton()).toBeNull();

        await draw(chatOf('c-1'), undefined, { canJumpToLastPrompt: true, onJumpToLastPrompt: onJump });
        const button = jumpButton();
        expect(button).not.toBeNull();
        expect(button?.dataset.variant).toBe('inline');
        expect(button?.dataset.color).toBe('secondary');
        expect(button?.hasAttribute('aria-label')).toBe(false);

        await act(async () => button!.click());
        expect(onJump).toHaveBeenCalledOnce();
    });

    it('renders beside the delegation role badge on a thread', async () => {
        const onJump = vi.fn();

        await draw({ ...chatOf('c-6a'), delegationRole: { id: 'research', label: 'Research' } }, undefined, {
            canJumpToLastPrompt: true,
            onJumpToLastPrompt: onJump,
        });
        const badge = container.querySelector('[data-slot="delegation-role"]');
        const button = jumpButton();

        expect(badge).not.toBeNull();
        expect(button).not.toBeNull();
        expect(badge!.compareDocumentPosition(button!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
});
