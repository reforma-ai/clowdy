// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamView } from './StreamView';
import { turnMarks } from './turnMarks';

import type { StreamItem, StreamItemBody, ThreadNotice } from '@clowdy/protocol';
import type { StreamLinks } from './StreamLinks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
/** What the clamp of a notice measures: the height of its content, and the height it is allowed. */
let layout = { scrollHeight: 0, clientHeight: 0 };

beforeEach(() => {
    layout = { scrollHeight: 0, clientHeight: 0 };
    vi.stubGlobal(
        'ResizeObserver',
        class {
            observe = () => undefined;
            disconnect = () => undefined;
            unobserve = () => undefined;
        }
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get: () => layout.scrollHeight,
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
        configurable: true,
        get: () => layout.clientHeight,
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight');
    Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight');
});

const item = (n: number, body: StreamItemBody): StreamItem => ({
    id: `i-${n}`,
    runId: 'r',
    seq: n,
    at: n * 20_000,
    body,
});
const message = item(0, {
    kind: 'user',
    text: 'Use the **staging** keys',
    from: { kind: 'thread', chatId: 'c-parent', title: 'Ship the checkout' },
});
const notices: ThreadNotice[] = [
    { chatId: 'c-a', title: 'Write the refund tests', outcome: 'finished', text: '14 cases, all passing.' },
    { chatId: 'c-b', title: 'Migrate the payments table', outcome: 'failed', text: 'The column already exists' },
    { chatId: 'c-c', title: 'Fix login', outcome: 'interrupted' },
    {
        chatId: 'c-d',
        title: 'Load test',
        outcome: 'finished',
        text: 'The short run held.',
        background: ['k6 run long.js', 'bun run report'],
    },
];
const notice = item(1, { kind: 'user', text: '', from: { kind: 'threadNotice', threads: notices } });

const draw = (items: StreamItem[], links: StreamLinks = {}) =>
    act(async () => root.render(<StreamView items={items} links={links} />));
const cards = (slot: string) => [...container.querySelectorAll<HTMLElement>(`[data-slot="${slot}"]`)];
const phaseTrigger = () =>
    [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(button =>
        /threads? finished/i.test(button.textContent ?? '')
    )!;
const expandPhase = async () => {
    await act(async () => phaseTrigger().click());
};
const linkNamed = (scope: HTMLElement, name: string) =>
    [...scope.querySelectorAll('button')].find(
        button => button.textContent === name || button.getAttribute('aria-label') === name
    );

describe('a message from an independent chat', () => {
    it('shows and opens its sender in the receiver stream', async () => {
        const onOpenChat = vi.fn();
        await draw(
            [
                item(0, {
                    kind: 'user',
                    text: 'Please check',
                    from: { kind: 'chat', chatId: 'c-other', title: 'Other chat' },
                }),
            ],
            { onOpenChat, hasChat: () => true }
        );
        const [card] = cards('thread-message');
        expect(card.textContent).toContain('Please check');
        await act(async () => linkNamed(card, 'Other chat')!.click());
        expect(onOpenChat).toHaveBeenCalledWith('c-other');
        expect(container.querySelector('time')).toBeNull();
    });
});

describe('a message from another thread', () => {
    it("is a card titled with who wrote it, not the person's bubble, with the words as Markdown", async () => {
        await draw([message]);

        const [card] = cards('thread-message');

        expect(card.textContent).toContain('Message from Ship the checkout');
        expect(card.querySelector('[data-streamdown="strong"]')?.textContent).toBe('staging');
        // No time under it: it is not the person's message, so it has no row of actions.
        expect(container.querySelector('time')).toBeNull();
        expect(card.getAttribute('data-turn')).toBe('i-0');
    });

    it("is styled as a bubble with the sender's provider mark when known, falling back to the robot icon", async () => {
        await draw([message]);

        const fallbackMark = cards('thread-message')[0].querySelector('svg');

        expect(fallbackMark).not.toBeNull();
        expect(cards('thread-message')[0].querySelector('[data-provider]')).toBeNull();

        await draw([message], {
            chatOfId: id => ({ id, title: 'Ship the checkout', engine: 'antigravity' }),
        });

        const providerMark = cards('thread-message')[0].querySelector('svg[data-provider="antigravity"]');

        expect(providerMark).not.toBeNull();
    });

    it('holds the icon in the attribution line under the bubble', async () => {
        await draw([message, notice]);
        await expandPhase();

        expect(cards('thread-message')).toHaveLength(1);
        expect(cards('thread-notice')).toHaveLength(notices.length);

        const head = cards('thread-message')[0].lastElementChild as HTMLElement;

        expect(head.querySelector('svg')).not.toBeNull();
        expect(head.textContent).toContain('Message from');

        for (const card of cards('thread-notice')) {
            const noticeHead = card.firstElementChild as HTMLElement;

            expect(noticeHead.querySelector('svg')).not.toBeNull();
            expect(noticeHead.textContent).toMatch(/Finished|Failed|Interrupted/);
        }
    });

    it('opens the chat that wrote it from its name', async () => {
        const onOpenChat = vi.fn();

        await draw([message], { onOpenChat, hasChat: () => true });
        await act(async () => linkNamed(cards('thread-message')[0], 'Ship the checkout')!.click());

        expect(onOpenChat).toHaveBeenCalledWith('c-parent');
    });

    it("clamps a long message, as the person's long messages are, with a toggle that opens the rest", async () => {
        layout = { scrollHeight: 900, clientHeight: 300 };
        await draw([message]);

        const toggle = linkNamed(cards('thread-message')[0], 'Show full message')!;

        expect(toggle.getAttribute('aria-expanded')).toBe('false');

        await act(async () => toggle.click());

        expect(linkNamed(cards('thread-message')[0], 'Show less')?.getAttribute('aria-expanded')).toBe('true');
    });

    it('draws the words of a thread message in a bubble above the sender attribution, and keeps thread notices collapsed until opened', async () => {
        layout = { scrollHeight: 900, clientHeight: 300 };
        await draw([message, notice]);
        await expandPhase();

        const [refunds, , login] = cards('thread-notice');

        expect(cards('thread-message')[0].children).toHaveLength(2);
        expect(cards('thread-message')[0].firstElementChild?.className).toContain('messageBubble');
        expect(cards('thread-message')[0].lastElementChild?.className).toContain('messageHead');
        expect(linkNamed(cards('thread-message')[0], 'Show full message')?.getAttribute('data-align')).toBe('end');
        // Collapsed notices render only their single header line until expanded.
        expect(refunds.children).toHaveLength(1);
        expect(login.children).toHaveLength(1);
        expect(linkNamed(login, 'Show message')).toBeUndefined();
    });

    it('has no toggle for a message that fits, and omits the bubble when the text is blank', async () => {
        await draw([message]);

        expect(linkNamed(cards('thread-message')[0], 'Show full message')).toBeUndefined();

        await draw([
            item(0, {
                kind: 'user',
                text: '   ',
                from: { kind: 'thread', chatId: 'c-parent', title: 'Ship the checkout' },
            }),
        ]);

        expect(cards('thread-message')[0].children).toHaveLength(1);
        expect(cards('thread-message')[0].textContent).toContain('Message from Ship the checkout');
    });

    it('is named by what the chat is called now, not by the title it had when the message was written', async () => {
        await draw([message], { onOpenChat: vi.fn(), chatOfId: id => ({ id, title: 'Ship the whole checkout' }) });

        expect(cards('thread-message')[0].textContent).toContain('Message from Ship the whole checkout');
        expect(cards('thread-message')[0].textContent).not.toContain('Ship the checkout');
    });

    it('keeps the title it was written with when the chat is gone or has no title', async () => {
        await draw([message], { chatOfId: () => undefined });

        expect(cards('thread-message')[0].textContent).toContain('Message from Ship the checkout');

        await draw([message], { chatOfId: id => ({ id, title: '  ' }) });

        expect(cards('thread-message')[0].textContent).toContain('Message from Ship the checkout');
    });

    it('names a chat that is gone in plain words', async () => {
        await draw([message], { onOpenChat: vi.fn(), hasChat: () => false });

        expect(linkNamed(cards('thread-message')[0], 'Ship the checkout')).toBeUndefined();
        expect(cards('thread-message')[0].textContent).toContain('Message from Ship the checkout');
    });
});

describe('threads that stopped', () => {
    it('folds multiple stopped threads into one phase line and renders one compact row per thread when expanded', async () => {
        await draw([notice]);

        expect(phaseTrigger().textContent).toContain('4 threads finished');
        expect(cards('thread-notice')).toHaveLength(0);

        await expandPhase();

        expect(
            cards('thread-notice').map(card => ({
                title: card.querySelector('[class*="noticeTitle"]')?.textContent,
                status: card.querySelector('[class*="noticeStatus"]')?.textContent,
                outcome: card.getAttribute('data-outcome'),
            }))
        ).toEqual([
            { title: 'Write the refund tests', status: 'Finished', outcome: 'finished' },
            { title: 'Migrate the payments table', status: 'Failed', outcome: 'failed' },
            { title: 'Fix login', status: 'Interrupted', outcome: 'interrupted' },
            { title: 'Load test', status: 'Finished', outcome: 'finished' },
        ]);
        expect(cards('thread-notice').every(card => card.querySelector('svg'))).toBe(true);
        expect(container.textContent).not.toContain('·');
    });

    it('renders a single stopped thread as one compact row without wrapping it in a phase group', async () => {
        const single = item(1, { kind: 'user', text: '', from: { kind: 'threadNotice', threads: [notices[0]] } });
        await draw([single]);

        const group = container.querySelector('[role="group"][aria-label="Threads that stopped"]')!;
        expect(group.getAttribute('data-turn')).toBe('i-1');
        expect(cards('thread-notice')).toHaveLength(1);
        expect(cards('thread-notice')[0].querySelector('[class*="noticeTitle"]')?.textContent).toBe(
            'Write the refund tests'
        );
    });

    it('keeps each notice collapsed to one header line by default, and omits the toggle when there is no message', async () => {
        await draw([notice]);
        await expandPhase();

        const [refunds, failed, login, load] = cards('thread-notice');

        expect(refunds.textContent).not.toContain('14 cases, all passing.');
        expect(failed.textContent).not.toContain('The column already exists');
        expect(load.textContent).not.toContain('Still running');
        expect(load.textContent).not.toContain('Not the final result');
        expect(linkNamed(refunds, 'Show message')).toBeDefined();
        expect(linkNamed(failed, 'Show message')).toBeDefined();
        expect(linkNamed(login, 'Show message')).toBeUndefined();
    });

    it('expands the full message and background status when Show message is pressed, and collapses on Hide message', async () => {
        await draw([notice]);
        await expandPhase();

        const [refunds, , , load] = cards('thread-notice');

        await act(async () => linkNamed(refunds, 'Show message')!.click());

        expect(refunds.textContent).toContain('14 cases, all passing.');
        expect(linkNamed(refunds, 'Hide message')?.getAttribute('aria-expanded')).toBe('true');

        await act(async () => linkNamed(load, 'Show message')!.click());

        expect(load.textContent).toContain('Not the final result');
        expect(load.textContent).toContain('Still running: k6 run long.js, bun run report');
        expect(load.textContent).toContain('The short run held.');

        await act(async () => linkNamed(refunds, 'Hide message')!.click());

        expect(refunds.textContent).not.toContain('14 cases, all passing.');
    });

    it('opens the thread from a press on its title, and keeps the title plain text when the project no longer has it', async () => {
        const onOpenChat = vi.fn();

        await draw([notice], { onOpenChat, hasChat: chatId => chatId !== 'c-a' });
        await expandPhase();
        await act(async () => linkNamed(cards('thread-notice')[1], 'Migrate the payments table')!.click());

        expect(onOpenChat).toHaveBeenCalledWith('c-b');
        expect(linkNamed(cards('thread-notice')[0], 'Write the refund tests')).toBeUndefined();
        expect(linkNamed(cards('thread-notice')[0], 'Show message')).toBeDefined();
    });

    it('names a thread that stopped by what it is called now', async () => {
        await draw([notice], {
            chatOfId: id => (id === 'c-a' ? { id, title: 'Refund tests' } : undefined),
        });
        await expandPhase();

        expect(cards('thread-notice')[0].textContent).toContain('Refund tests');
        expect(cards('thread-notice')[1].textContent).toContain('Migrate the payments table');
    });

    it("marks a thread that stopped with its provider icon instead of the subagent outcome mark, falling back when the thread's provider is unknown", async () => {
        await draw([notice], {
            chatOfId: id => {
                if (id === 'c-a') return { id, title: 'Write the refund tests', engine: 'antigravity' };
                if (id === 'c-b') return { id, title: 'Migrate the payments table', engine: 'codex' };
                if (id === 'c-d') return { id, title: 'Load test', engine: undefined };
                return undefined;
            },
        });
        await expandPhase();

        const [finished, failed, interrupted, unstarted] = cards('thread-notice');

        expect(finished.querySelector('[data-provider="antigravity"]')).not.toBeNull();
        expect(finished.querySelector('svg[data-outcome]')).toBeNull();
        expect(failed.querySelector('[data-provider="codex"]')).not.toBeNull();
        expect(interrupted.querySelector('[data-provider]')).toBeNull();
        expect(interrupted.querySelector('svg[data-outcome="interrupted"]')).not.toBeNull();
        expect(unstarted.querySelector('[data-provider]')).toBeNull();
        expect(unstarted.querySelector('svg[data-outcome="finished"]')).not.toBeNull();
    });

    it('shows Moved to root chats for moved threads and reveals background-only notices without text', async () => {
        const extraNotice = item(2, {
            kind: 'user',
            text: '',
            from: {
                kind: 'threadNotice',
                threads: [
                    { chatId: 'c-m', title: 'Independent work', outcome: 'moved' },
                    { chatId: 'c-bg', title: 'Long watcher', outcome: 'finished', background: ['bun run watch'] },
                ],
            },
        });

        await draw([extraNotice]);
        await expandPhase();

        const [moved, bgOnly] = cards('thread-notice');

        expect(moved.querySelector('[class*="noticeStatus"]')?.textContent).toBe('Moved to root chats');
        expect(linkNamed(moved, 'Show message')).toBeUndefined();
        expect(linkNamed(bgOnly, 'Show message')).toBeDefined();
        expect(bgOnly.textContent).not.toContain('Still running');

        await act(async () => linkNamed(bgOnly, 'Show message')!.click());

        expect(bgOnly.textContent).toContain('Not the final result');
        expect(bgOnly.textContent).toContain('Still running: bun run watch');
    });

    it('has no title button where nothing opens chats', async () => {
        await draw([notice]);
        await expandPhase();

        expect(linkNamed(cards('thread-notice')[0], 'Write the refund tests')).toBeUndefined();
    });

    it('is a turn of the rail after an answer, named by the threads that stopped, with a matching data-turn anchor', async () => {
        const reply = item(1, { kind: 'assistant', text: 'Started them.', done: true });
        const afterReply = item(2, { kind: 'user', text: '', from: { kind: 'threadNotice', threads: notices } });

        expect(turnMarks([message, reply, afterReply]).map(mark => mark.title)).toEqual([
            'Use the staging keys',
            'Write the refund tests finished, Migrate the payments table failed, Fix login was interrupted, Load test finished',
        ]);

        await draw([message, reply, afterReply]);
        expect(container.querySelector('[data-turn="i-2"]')).not.toBeNull();
    });
});
