import { installLongPressContextMenu } from '@clowdy/components/Popover';
// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamView, type StreamViewHandle, type StreamViewProps } from './StreamView';
import styles from './StreamView.module.css';
import { SWIPE } from './swipeReply';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const item = (n: number, body: StreamItemBody): StreamItem => ({
    id: `i-${n}`,
    runId: 'r',
    seq: n,
    at: n * 20_000,
    body,
});
const items = [
    item(0, { kind: 'user', text: 'Fix the form' }),
    item(1, { kind: 'assistant', text: 'Looking at it.', done: true }),
    item(2, { kind: 'tool', toolCallId: 't1', name: 'Read', input: { file_path: 'src/form.tsx' }, state: 'done' }),
    item(3, { kind: 'assistant', text: 'The form is fixed.', done: true }),
];

const draw = (props: { active?: boolean; working?: boolean }) =>
    act(async () => root.render(<StreamView items={items} {...props} />));
const worked = () =>
    [...container.querySelectorAll('button')].find(button => button.textContent?.startsWith('Worked for'));

it.each(['reply', undefined] as const)(
    'keeps work on the right side of a substantial reply after a steer (%s)',
    async presentation => {
        const reply = [
            'Merging to main builds Canary and updates the pending Stable release PR. You can keep merging changes to main while that PR collects the changes since the last Stable release.',
            'When you are ready, merge the release PR to publish Stable. The release workflow builds and publishes only the targets that changed. An Android shell update needs to be installed once before the app can use web updates.',
        ].join('\n\n');
        const progress = 'The rename is in place and tests are running.';
        const report = 'Renamed Nightly to Canary.';
        const call = (seq: number) =>
            item(seq, { kind: 'tool', toolCallId: `call-${seq}`, name: 'Read', input: {}, state: 'done' });
        const messages = [
            item(1, { kind: 'user', text: 'How do I publish Stable?' }),
            call(2),
            call(3),
            item(4, { kind: 'user', text: 'Also rename Nightly to Canary' }),
            item(5, { kind: 'assistant', text: reply, done: true, presentation }),
            item(6, { kind: 'assistant', text: progress, done: true, presentation }),
            ...Array.from({ length: 12 }, (_, index) => call(index + 7)),
            item(19, { kind: 'assistant', text: report, done: true, presentation: 'reply' }),
        ];
        await act(async () => root.render(<StreamView items={messages} active />));
        expect(container.textContent).toContain(progress);

        await act(async () => root.render(<StreamView items={messages} active={false} />));
        const isWorked = (element: Element) => element.textContent?.startsWith(m.desktop_conversation_worked());
        const rows = [...container.querySelectorAll('[data-message-id], button')].flatMap(element => {
            const message = element.getAttribute('data-message-id');
            return message ? [message] : isWorked(element) ? ['worked'] : [];
        });
        expect(rows).toEqual(['i-1', 'worked', 'i-4', 'i-5', 'worked', 'i-19']);

        const [, laterWork] = [...container.querySelectorAll('button')].filter(isWorked);
        await act(async () => laterWork.click());
        expect(container.querySelector('[data-message-id="i-6"]')).not.toBeNull();
    }
);

describe('message navigation', () => {
    it('opens the source of a sent reply card', async () => {
        const open = vi.fn();
        const reply = { chatId: 'source-chat', itemId: 'source-item', role: 'assistant' as const, text: 'Original' };
        const message = item(0, { kind: 'user', text: '> Original\n\nWhy?', reply });
        await act(async () =>
            root.render(<StreamView items={[message]} links={{ hasChat: () => true, onOpenMessage: open }} />)
        );

        await act(async () =>
            container.querySelector<HTMLButtonElement>('[aria-label="Go to quoted message"]')!.click()
        );

        expect(open).toHaveBeenCalledExactlyOnceWith('source-chat', 'source-item');
    });

    it('reveals a message inside folded work before navigating to it', async () => {
        const revealed = vi.fn();
        const rects = vi
            .spyOn(HTMLElement.prototype, 'getClientRects')
            .mockImplementation(() => [{ top: 100, height: 20, width: 100 }] as unknown as DOMRectList);
        const scroll = vi.spyOn(HTMLElement.prototype, 'scrollTo').mockImplementation(() => {});
        try {
            await act(async () =>
                root.render(<StreamView items={items} revealMessage="i-1" onMessageRevealed={revealed} />)
            );
            await vi.waitFor(() => expect(revealed).toHaveBeenCalledWith(true));
            expect(container.querySelector('[data-message-id="i-1"]')).not.toBeNull();
            expect(scroll).toHaveBeenCalled();
        } finally {
            rects.mockRestore();
            scroll.mockRestore();
        }
    });

    it('reports a source message that no longer exists', async () => {
        const revealed = vi.fn();
        await act(async () =>
            root.render(<StreamView items={items} revealMessage="missing" onMessageRevealed={revealed} />)
        );
        expect(revealed).toHaveBeenCalledWith(false);
    });
});

it('identifies an automatic continuation in the conversation', async () => {
    await act(async () =>
        root.render(
            <StreamView
                items={[
                    item(1, {
                        kind: 'user',
                        text: 'Words for the agent',
                        from: { kind: 'autopilot', reason: { kind: 'merge', number: 129 } },
                    }),
                    item(2, { kind: 'user', text: 'My message' }),
                ]}
            />
        )
    );
    expect(container.textContent).toContain('Autopilot: PR #129 is ready to merge');
    expect(container.textContent).not.toContain('Words for the agent');
    expect(container.textContent).toContain('My message');
    expect(container.textContent).not.toContain('Autopilot: My message');
});

describe('user message entrance', () => {
    it('animates marked messages once and leaves history and a message returning from edit still', async () => {
        const first = item(1, { kind: 'user', text: 'Earlier' });
        const next = item(2, { kind: 'user', text: 'Just sent' });
        const shown = vi.fn();
        const render = (messages: StreamItem[], entranceIds: string[] = [], editing?: StreamViewProps['editing']) =>
            act(async () =>
                root.render(
                    <StreamView items={messages} entranceIds={entranceIds} onEntrancesShown={shown} editing={editing} />
                )
            );

        await render([first]);
        expect(container.querySelector('[data-turn="i-1"]')?.hasAttribute('data-entering')).toBe(false);
        await render([first, next], [next.id]);
        expect(container.querySelector('[data-turn="i-2"]')?.hasAttribute('data-entering')).toBe(true);
        expect(shown).toHaveBeenCalledWith([next.id]);
        await render([first, next], [], { itemId: next.id, editor: <div>Editing</div>, onCancel: () => {} });
        await render([first, next]);
        expect(container.querySelector('[data-turn="i-2"]')?.hasAttribute('data-entering')).toBe(false);
    });

    it('can animate the first message when its marker arrives after the bubble', async () => {
        const first = item(1, { kind: 'user', text: 'First message' });
        await act(async () => root.render(<StreamView items={[first]} />));
        await act(async () => root.render(<StreamView items={[first]} entranceIds={[first.id]} />));
        expect(container.querySelector('[data-turn="i-1"]')?.hasAttribute('data-entering')).toBe(true);
    });
});

describe('composer overlay', () => {
    it('applies the measured inset and restores standalone behavior for zero or invalid heights', async () => {
        const render = (composerInset?: number, composerSurfaceInset?: number) =>
            act(async () =>
                root.render(
                    <StreamView
                        items={items}
                        composerInset={composerInset}
                        composerSurfaceInset={composerSurfaceInset}
                    />
                )
            );

        await render(248);
        const stream = container.firstElementChild as HTMLElement;

        expect(stream.dataset.composerOverlay).toBe('true');
        expect(stream.style.getPropertyValue('--composer-inset')).toBe('248px');
        expect(stream.style.getPropertyValue('--composer-surface-inset')).toBe('248px');

        for (const height of [148, 248, 420]) {
            await render(height, 108);
            expect(stream.style.getPropertyValue('--composer-inset')).toBe(`${height}px`);
            expect(stream.style.getPropertyValue('--composer-surface-inset')).toBe('108px');
        }

        for (const [surface, expected] of [
            [-10, 0],
            [300, 248],
            [Number.NaN, 248],
        ]) {
            await render(248, surface);
            expect(stream.style.getPropertyValue('--composer-surface-inset')).toBe(`${expected}px`);
        }

        for (const inset of [0, -10, Number.NaN, undefined]) {
            await render(inset, 108);
            expect(stream.hasAttribute('data-composer-overlay')).toBe(false);
            expect(stream.style.getPropertyValue('--composer-inset')).toBe('0px');
            expect(stream.style.getPropertyValue('--composer-surface-inset')).toBe('0px');
        }
    });

    it('follows content and inset growth at the end but preserves an older reading position', async () => {
        const observers: ResizeObserverCallback[] = [];
        const original = globalThis.ResizeObserver;

        globalThis.ResizeObserver = class {
            constructor(callback: ResizeObserverCallback) {
                observers.push(callback);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        };

        try {
            const render = (inset: number, list = items) =>
                act(async () => root.render(<StreamView items={list} composerInset={inset} />));
            await render(100);
            const scroll = container.querySelector('[data-stick-at-bottom]') as HTMLElement;
            let height = 1000;
            let top = 0;

            Object.defineProperties(scroll, {
                clientHeight: { configurable: true, value: 400 },
                scrollHeight: { configurable: true, get: () => height },
                scrollTop: {
                    configurable: true,
                    get: () => top,
                    set: (value: number) => {
                        top = Math.max(0, Math.min(value, height - 400));
                    },
                },
            });
            const resize = () => act(() => observers.at(-1)?.([], {} as ResizeObserver));

            resize();
            expect(top).toBe(600);
            height = 1200;
            await render(300);
            resize();
            expect(top).toBe(800);
            height = 1300;
            await render(300, [...items, item(4, { kind: 'assistant', text: 'New message', done: true })]);
            resize();
            expect(top).toBe(900);

            await act(async () => {
                scroll.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
                top = 300;
                scroll.dispatchEvent(new Event('scroll'));
            });
            height = 1500;
            await render(500);
            resize();
            expect(top).toBe(300);
        } finally {
            globalThis.ResizeObserver = original;
        }
    });
});

describe('chat reading position', () => {
    it('saves an older position on unmount and restores it on the next mount', async () => {
        let saved: ReturnType<NonNullable<StreamViewProps['scrollMemory']>['read']>;
        const memory: NonNullable<StreamViewProps['scrollMemory']> = {
            read: () => saved,
            write: position => {
                saved = position;
            },
        };
        const draw = () => act(async () => root.render(<StreamView items={items} scrollMemory={memory} />));

        await draw();
        const scroll = container.querySelector<HTMLElement>('[data-stick-at-bottom]')!;
        Object.defineProperties(scroll, {
            clientHeight: { value: 400 },
            scrollHeight: { value: 1200 },
        });
        scroll.scrollTop = 240;
        await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        // Unmounting children can change the container's position before its own ref detaches.
        scroll.scrollTop = 0;
        await act(async () => root.render(null));
        expect(saved).toEqual({ top: 240 });

        await draw();
        const returned = container.querySelector<HTMLElement>('[data-stick-at-bottom]')!;
        expect(returned.scrollTop).toBe(240);
    });

    it('follows growth after returning to the latest messages, but not after returning to an older position', async () => {
        const observers: ResizeObserverCallback[] = [];
        const original = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class {
            constructor(callback: ResizeObserverCallback) {
                observers.push(callback);
            }
            observe() {}
            unobserve() {}
            disconnect() {}
        };
        let height = 1200;
        const viewportHeight = 400;
        const positions = new WeakMap<HTMLElement, number>();
        const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (
            this: HTMLElement
        ) {
            return this.classList.contains(styles.scroll) ? height : 0;
        });
        const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
            this: HTMLElement
        ) {
            return this.classList.contains(styles.scroll) ? viewportHeight : 0;
        });
        const scrollTop = vi.spyOn(HTMLElement.prototype, 'scrollTop', 'get').mockImplementation(function (
            this: HTMLElement
        ) {
            return positions.get(this) ?? 0;
        });
        const setScrollTop = vi.spyOn(HTMLElement.prototype, 'scrollTop', 'set').mockImplementation(function (
            this: HTMLElement,
            top: number
        ) {
            positions.set(this, Math.max(0, Math.min(top, height - viewportHeight)));
        });
        try {
            let saved: ReturnType<NonNullable<StreamViewProps['scrollMemory']>['read']>;
            const memory: NonNullable<StreamViewProps['scrollMemory']> = {
                read: () => saved,
                write: position => {
                    saved = position;
                },
            };
            const draw = () => act(async () => root.render(<StreamView items={items} scrollMemory={memory} />));
            const scroll = () => container.querySelector<HTMLElement>(`.${styles.scroll}`)!;
            const close = () => act(async () => root.render(null));
            const resize = () => act(() => observers.at(-1)?.([], {} as ResizeObserver));

            await draw();
            expect(scroll().scrollTop).toBe(800);
            scroll().scrollTop = 780;
            await close();
            expect(saved).toBeUndefined();

            height = 1400;
            await draw();
            expect(scroll().scrollTop).toBe(1000);
            height = 1600;
            resize();
            expect(scroll().scrollTop).toBe(1200);

            scroll().scrollTop = 350;
            await close();
            expect(saved).toEqual({ top: 350 });
            height = 1800;
            const before = observers.length;
            const resizeAll = () => act(() => observers.slice(before).forEach(run => run([], {} as ResizeObserver)));
            await draw();
            expect(scroll().scrollTop).toBe(350);
            height = 2000;
            resize();
            expect(scroll().scrollTop).toBe(350);

            // Content that is shorter for a moment pulls the end up, and the place comes back with it.
            height = 700;
            scroll().scrollTop = 350;
            resizeAll();
            expect(scroll().scrollTop).toBe(300);
            height = 2000;
            resizeAll();
            expect(scroll().scrollTop).toBe(350);

            // The browser moves the conversation as earlier content grows: that is no jump, and the place is put back.
            height = 2100;
            scroll().scrollTop = 450;
            act(() => void scroll().dispatchEvent(new Event('scroll')));
            resizeAll();
            expect(scroll().scrollTop).toBe(350);

            // A jump to a prompt or a search result right after the chat opened stays where it went.
            scroll().scrollTop = 120;
            act(() => void scroll().dispatchEvent(new Event('scroll')));
            height = 2200;
            resizeAll();
            expect(scroll().scrollTop).toBe(120);
            await close();
        } finally {
            scrollHeight.mockRestore();
            clientHeight.mockRestore();
            setScrollTop.mockRestore();
            scrollTop.mockRestore();
            globalThis.ResizeObserver = original;
        }
    });
});

describe("the agent's reasoning", () => {
    const thought = (n: number, text: string, done = true, durationMs?: number) =>
        item(n, { kind: 'reasoning', text, done, ...(durationMs !== undefined && { durationMs }) });
    const said = (n: number, text: string, done = true) => item(n, { kind: 'assistant', text, done });
    const bash = (n: number, command: string, state: 'done' | 'running' = 'done') =>
        item(n, { kind: 'tool', toolCallId: `b${n}`, name: 'Bash', input: { command }, state });
    const asked = item(0, { kind: 'user', text: 'Check the box' });
    const line = (label: string) =>
        [...container.querySelectorAll('button')].find(button => button.textContent === label);

    it('shows an opening heading in the line and only opens the remaining text', async () => {
        await act(async () =>
            root.render(
                <StreamView items={[asked, thought(1, '**Checking tests**\n\nDetails', true, 2000)]} active working />
            )
        );
        expect(line('Checking tests 2s')).toBeDefined();
        expect(container.textContent).not.toContain('Details');
        await act(async () => line('Checking tests 2s')!.click());
        expect(container.textContent).toContain('Details');
    });

    it('keeps a dollar sign in the heading instead of reading it as a replacement', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[asked, thought(1, '**Match $&**\n\nThe pattern stays.', true, 2000)]}
                    active
                    working
                />
            )
        );
        expect(line('Match $& 2s')).toBeDefined();
        expect(container.textContent).not.toContain('Match Thought');
        expect(container.textContent).not.toContain('The pattern stays.');
        await act(async () => line('Match $& 2s')!.click());
        expect(container.textContent).toContain('The pattern stays.');
    });

    it('does not offer an empty disclosure for a heading alone', async () => {
        await act(async () =>
            root.render(<StreamView items={[asked, thought(1, '**Checking tests**')]} active working />)
        );
        expect(container.textContent).toContain('Checking tests');
        expect(line('Checking tests')).toBeUndefined();
    });

    it('is a line that says how long it took, closed, and a press opens the words', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[
                        asked,
                        thought(1, 'The box is the one named in the task.', true, 3200),
                        said(2, 'It is the right one.', false),
                    ]}
                    active
                    working
                />
            )
        );

        expect(line('Thought 3s')).toBeDefined();
        expect(line('Thought 3s')!.getAttribute('aria-expanded')).toBe('false');
        expect(container.textContent).not.toContain('named in the task');

        await act(async () => line('Thought 3s')!.click());

        expect(line('Thought 3s')!.getAttribute('aria-expanded')).toBe('true');
        expect(container.textContent).toContain('The box is the one named in the task.');
    });

    it('says Thinking while it goes on, shimmering, without the Working line under it', async () => {
        await act(async () =>
            root.render(<StreamView items={[asked, thought(1, 'Let me see', false)]} active working />)
        );

        expect(line('Thinking…')).toBeDefined();
        expect(line('Thinking…')!.querySelector('[style*="shimmer"]')).not.toBeNull();
        expect(container.textContent).not.toContain('Working…');

        await act(async () =>
            root.render(<StreamView items={[asked, thought(1, 'Let me see', true, 800)]} active working />)
        );

        // Done, and the agent has not gone on yet: the working line is back.
        expect(line('Thought')).toBeDefined();
        expect(container.textContent).toContain('Working…');
    });

    it('stands in the fold of a finished turn with the rest of the work, and the answer stays out', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[
                        asked,
                        thought(1, 'First I will check.', true, 2000),
                        said(2, 'Checking.'),
                        bash(3, 'pwd'),
                        bash(4, 'whoami'),
                        said(5, 'All fine.'),
                    ]}
                />
            )
        );

        // Under the fold, so out of sight until it is opened.
        expect(line('Thought 2s')).toBeUndefined();

        await act(async () => worked()!.click());

        expect(line('Thought 2s')).toBeDefined();
        expect(container.textContent).toContain('Checking.');
        expect(container.textContent).toContain('All fine.');
    });

    it('goes in the group of the calls it is between, which counts only the calls', async () => {
        const stream = [
            asked,
            bash(1, 'pwd'),
            thought(2, 'Now the user.', true, 1500),
            bash(3, 'whoami'),
            said(4, 'Fine.', false),
        ];

        await act(async () => root.render(<StreamView items={stream} active working />));

        expect(line('Ran 2 commands')).toBeDefined();
        expect(container.textContent).not.toContain('Thought');

        await act(async () => line('Ran 2 commands')!.click());

        expect(line('Thought 2s')).toBeDefined();
        expect(container.textContent).toContain('pwd');
        expect(container.textContent).toContain('whoami');
    });

    it('keeps the loader visible while the agent thinks inside a tool group', async () => {
        const stream = [asked, bash(1, 'pwd'), bash(2, 'whoami')];

        await act(async () =>
            root.render(<StreamView items={[...stream, thought(3, 'What next?', false)]} active working />)
        );
        expect(line('Ran 2 commands')!.getAttribute('aria-expanded')).toBe('false');
        expect(line('Thinking…')).toBeUndefined();
        expect(container.textContent).toContain('Working…');

        await act(async () => line('Ran 2 commands')!.click());

        expect(line('Thinking…')).toBeDefined();
        expect(container.querySelector('[role="status"] #progress-loader-a')).not.toBeNull();
    });

    it('leaves a thought and a single call as two rows of the fold, with no group around them', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[asked, thought(1, 'One call only.', true, 2000), bash(2, 'pwd'), said(3, 'Done.')]}
                />
            )
        );

        expect(line('Thought 2s')).toBeUndefined();

        await act(async () => worked()!.click());

        expect(line('Thought 2s')).toBeDefined();
        expect(container.textContent).toContain('pwd');
        expect([...container.querySelectorAll('button')].some(button => button.textContent?.startsWith('Ran'))).toBe(
            false
        );
    });

    it('takes a thought that trails the answer into the fold: no loose line under the answer', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[
                        asked,
                        bash(1, 'pwd'),
                        bash(2, 'whoami'),
                        said(3, 'All fine.'),
                        thought(4, 'Anything else?', true, 1000),
                    ]}
                />
            )
        );

        expect(line('Thought 1s')).toBeUndefined();

        await act(async () => worked()!.click());

        // The group of the two calls holds the thought, since it ends their run.
        expect(line('Ran 2 commands')).toBeDefined();
        expect(container.textContent).not.toContain('Anything else?');
        expect((container.textContent ?? '').indexOf('Worked for')).toBeLessThan(
            (container.textContent ?? '').indexOf('All fine.')
        );
    });

    it('is one row for thoughts that follow one another: the words together, the time added', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[
                        asked,
                        thought(1, 'Reading the form first.', true, 2000),
                        thought(2, 'Then the price helper.', true, 1500),
                        said(3, 'On it.', false),
                    ]}
                    active
                    working
                />
            )
        );

        expect(container.querySelectorAll('button[aria-expanded]')).toHaveLength(1);
        expect(line('Thought 4s')).toBeDefined();

        await act(async () => line('Thought 4s')!.click());

        expect(container.textContent).toContain('Reading the form first.');
        expect(container.textContent).toContain('Then the price helper.');
    });

    it('folds a turn whose only work is a thought, and puts the divider of a fork after the answer that a thought precedes', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[asked, thought(1, 'Easy one.', true, 4000), said(2, 'Yes.')]}
                    forkedFrom={{ atSeq: 2, title: 'Check the box' }}
                />
            )
        );

        expect(worked()).toBeDefined();
        expect(line('Thought 4s')).toBeUndefined();
        expect(
            container.querySelector<HTMLElement>('[data-slot="fork-divider"]')?.previousElementSibling?.textContent
        ).toContain('Yes.');
    });
});

describe('runs of tool calls', () => {
    const bash = (n: number, command: string, state: 'done' | 'running' = 'done') =>
        item(n, { kind: 'tool', toolCallId: `b${n}`, name: 'Bash', input: { command }, state });
    const said = (n: number, text: string, done = true) => item(n, { kind: 'assistant', text, done });
    const group = (label: string) =>
        [...container.querySelectorAll('button')].find(button => button.textContent === label);
    const status = () => container.querySelector('[role="status"]');
    const asked = item(0, { kind: 'user', text: 'Check the box' });

    it('draws calls that follow one another under one line, closed once the agent has gone on, and a press opens them', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[
                        asked,
                        said(1, 'Checking.'),
                        bash(2, 'pwd'),
                        bash(3, 'whoami'),
                        said(4, 'Looks fine.', false),
                    ]}
                    active
                />
            )
        );

        expect(group('Ran 2 commands')).toBeDefined();
        expect(container.textContent).not.toContain('pwd');

        await act(async () => group('Ran 2 commands')!.click());

        expect(container.textContent).toContain('pwd');
        expect(container.textContent).toContain('whoami');
    });

    it('leaves a call alone as it is', async () => {
        await act(async () =>
            root.render(<StreamView items={[asked, bash(1, 'pwd'), said(2, 'Fine.', false)]} active />)
        );

        expect(container.textContent).toContain('pwd');
        expect([...container.querySelectorAll('button')].some(button => button.textContent?.startsWith('Ran'))).toBe(
            false
        );
    });

    it("says what Clowdy's own commands did to threads and tasks, not that commands ran", async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[
                        asked,
                        bash(1, 'clowdy thread tell abc "Go on"'),
                        bash(2, 'clowdy thread spawn --title "Check"'),
                        bash(3, 'pwd'),
                        said(4, 'Sent.', false),
                    ]}
                    active
                />
            )
        );

        expect(group('Messaged 1 thread, started 1 thread, ran 1 command')).toBeDefined();
        expect(container.textContent).not.toContain('Ran 3 commands');
    });

    it('starts the live phase closed and moves a finished edit from the loader into the summary', async () => {
        const read = item(1, {
            kind: 'tool',
            toolCallId: 'read',
            name: 'Read',
            input: { file_path: 'bar.ts' },
            state: 'done',
        });
        const edit = (state: 'running' | 'done') =>
            item(2, { kind: 'tool', toolCallId: 'edit', name: 'Edit', input: { file_path: 'foo.ts' }, state });

        await act(async () => root.render(<StreamView items={[asked, read, edit('running')]} active working />));

        expect(group('Explored 1 file')!.getAttribute('aria-expanded')).toBe('false');
        expect(status()?.getAttribute('aria-label')).toBe('Editing file foo.ts');
        expect(status()?.querySelector('#progress-loader-a')).not.toBeNull();
        expect(container.textContent).not.toContain('bar.ts');

        await act(async () => root.render(<StreamView items={[asked, read, edit('done')]} active working />));

        expect(group('Explored 1 file, edited 1 file')!.getAttribute('aria-expanded')).toBe('false');
        expect(status()?.getAttribute('aria-label')).toBe('Working…');
        expect(container.textContent).not.toContain('foo.ts');
    });

    it('is closed in a stream that is over, whatever it ends with', async () => {
        await act(async () => root.render(<StreamView items={[asked, bash(1, 'pwd'), bash(2, 'whoami')]} />));

        expect(group('Ran 2 commands')).toBeDefined();
        expect(container.textContent).not.toContain('whoami');
    });

    it.each([true, false])(
        'previews the most recent running call with the generic working line enabled: %s',
        async (showWorkingPlaceholder: boolean) => {
            const drawCalls = (state: 'running' | 'done') =>
                act(async () =>
                    root.render(
                        <StreamView
                            items={[asked, bash(1, 'whoami', 'running'), bash(2, 'date', state)]}
                            active
                            working
                            showWorkingPlaceholder={showWorkingPlaceholder}
                        />
                    )
                );

            await drawCalls('running');
            expect(group('Tools')!.getAttribute('aria-expanded')).toBe('false');
            expect(status()?.getAttribute('aria-label')).toBe('Running command date');
            // The line of what runs is not a step of the list: no rule runs to it from the group above.
            expect(status()?.hasAttribute('data-unconnected')).toBe(true);
            expect(container.textContent).not.toContain('whoami');

            await drawCalls('done');
            expect(group('Ran 1 command')!.getAttribute('aria-expanded')).toBe('false');
            expect(status()?.getAttribute('aria-label')).toBe('Running command whoami');
            expect(container.textContent).not.toContain('date');
        }
    );

    it('keeps a command visible under the assistant message until the command finishes', async () => {
        const command = (state: 'running' | 'done') =>
            item(2, {
                kind: 'tool',
                toolCallId: 'background-command',
                name: 'run_command',
                input: { CommandLine: 'bun test', WaitMsBeforeAsync: 1000 },
                state,
            });
        const response = said(3, 'The tests are running in the background.', false);
        const thought = item(4, { kind: 'reasoning', text: 'Checking what else is needed', done: false });
        const laterPhase = [thought, bash(5, 'git status'), bash(6, 'git diff')];
        const drawCommand = (state: 'running' | 'done', later: StreamItem[] = []) =>
            act(async () =>
                root.render(
                    <StreamView items={[asked, bash(1, 'pwd'), command(state), response, ...later]} active working />
                )
            );

        await drawCommand('running');
        expect(group('Ran 1 command')?.getAttribute('aria-expanded')).toBe('false');
        expect(status()?.textContent).toContain(m.desktop_shell_test());

        await drawCommand('running', [thought]);
        expect(status()?.textContent).toContain(m.desktop_shell_test());

        await drawCommand('running', laterPhase);
        expect(status()?.textContent).toContain(m.desktop_shell_test());

        await drawCommand('done', laterPhase);
        expect(status()?.textContent).not.toContain(m.desktop_shell_test());
    });

    it('leaves a command from a previous turn out of the live status', async () => {
        const stream = [
            asked,
            bash(1, 'bun test', 'running'),
            said(2, 'The tests are running.'),
            item(3, { kind: 'user', text: 'Check the logs instead' }),
            said(4, 'Checking.', false),
        ];

        await act(async () => root.render(<StreamView items={stream} active working />));

        expect(status()).toBeNull();
    });

    it('groups the calls inside the fold of a finished turn, closed', async () => {
        const stream = [asked, said(1, 'Checking.'), bash(2, 'pwd'), bash(3, 'whoami'), said(4, 'All fine.')];

        await act(async () => root.render(<StreamView items={stream} />));
        await act(async () => worked()!.click());

        expect(container.textContent).toContain('Checking.');
        expect(group('Ran 2 commands')).toBeDefined();
        expect(container.textContent).not.toContain('whoami');

        await act(async () => group('Ran 2 commands')!.click());

        expect(container.textContent).toContain('whoami');
    });

    it('removes the loader when the agent stops to ask the person', async () => {
        const question = item(3, { kind: 'question', questionId: 'q1', title: 'Which one?', options: [] });

        await act(async () =>
            root.render(<StreamView items={[asked, bash(1, 'pwd'), bash(2, 'whoami')]} active working />)
        );

        expect(status()?.getAttribute('aria-label')).toBe('Working…');

        await act(async () =>
            root.render(<StreamView items={[asked, bash(1, 'pwd'), bash(2, 'whoami'), question]} active />)
        );

        expect(group('Ran 2 commands')).toBeDefined();
        expect(container.textContent).toContain('Which one?');
        expect(status()).toBeNull();
    });

    it('does not offer an answer on a withdrawn question even while another question waits', async () => {
        const question = item(3, {
            kind: 'question',
            questionId: 'old',
            title: 'Old question?',
            options: [{ id: 'a', label: 'A' }],
            state: 'cancelled',
        });
        const next = item(4, {
            kind: 'question',
            questionId: 'new',
            title: 'New question?',
            options: [{ id: 'b', label: 'B' }],
        });
        await act(async () => root.render(<StreamView items={[asked, question, next]} active onAnswer={vi.fn()} />));
        expect(container.textContent).toContain('Question withdrawn');
        expect(container.querySelectorAll('button[aria-label="Next"]')).toHaveLength(1);
    });

    it('draws the question that waits as words with the form under them, and an answered one as a conversation', async () => {
        const open = item(3, {
            kind: 'question',
            questionId: 'open',
            title: 'Which one?',
            description: 'A fact about it.',
            options: [{ id: 'a', label: 'A' }],
        });
        const done = item(4, {
            kind: 'question',
            questionId: 'done',
            title: 'Earlier?',
            description: 'An earlier fact.',
            options: [],
            answer: 'Yes',
        });
        await act(async () => root.render(<StreamView items={[asked, done, open]} active onAnswer={vi.fn()} />));
        expect(container.textContent).toContain('A fact about it.');
        expect(container.textContent).toContain('Earlier?');
        expect(container.textContent).toContain('An earlier fact.');
        expect(container.textContent).toContain('Yes');
        expect(container.querySelectorAll('form')).toHaveLength(1);
        expect(container.querySelectorAll('button[aria-label="Next"]')).toHaveLength(1);
        expect(container.textContent).not.toContain('Answer in the box below');
    });

    it('hands the page the question and the answer, with no files for an option', async () => {
        const onAnswer = vi.fn();
        const open = item(3, {
            kind: 'question',
            questionId: 'open',
            title: 'Which one?',
            options: [{ id: 'a', label: 'A' }],
        });
        await act(async () => root.render(<StreamView items={[asked, open]} active onAnswer={onAnswer} />));
        await act(async () => container.querySelector<HTMLElement>('[role="row"]')?.click());
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Next"]')?.click());
        expect(onAnswer).toHaveBeenCalledWith('open', 'A');
    });

    it('does not offer an answer while the agent is being stopped', async () => {
        const question = item(3, {
            kind: 'question',
            questionId: 'q',
            title: 'Which?',
            options: [{ id: 'a', label: 'A' }],
            durable: true,
            state: 'preparing',
        });
        await act(async () => root.render(<StreamView items={[asked, question]} active onAnswer={vi.fn()} />));
        expect(container.textContent).toContain('Stopping the agent…');
        expect(container.querySelector('button[aria-label="Next"]')).toBeNull();
    });

    it('replaces the tool preview with the wait status when the agent stops working', async () => {
        const stream = [asked, bash(1, 'pwd'), bash(2, 'bun test', 'running')];

        await act(async () => root.render(<StreamView items={stream} active working />));

        expect(container.textContent).toContain(m.desktop_shell_test());

        // Waiting on background work (what `RunDetail` says), a free slot, or a run that is going on without working.
        await act(async () => root.render(<StreamView items={stream} active working="Waiting for background work…" />));

        expect(container.textContent).not.toContain(m.desktop_shell_test());
        expect(group('Ran 1 command')!.getAttribute('aria-expanded')).toBe('false');
        expect(status()?.getAttribute('aria-label')).toBe('Waiting for background work…');

        await act(async () => root.render(<StreamView items={[asked, bash(1, 'pwd'), bash(2, 'bun test')]} active />));

        expect(group('Ran 2 commands')).toBeDefined();
        expect(status()).toBeNull();
    });

    it('keeps successive phases folded and puts the latest action below the last summary', async () => {
        const stream = [
            asked,
            bash(1, 'pwd'),
            bash(2, 'whoami'),
            said(3, 'That is the right box. Now the build.'),
            bash(4, 'bun run build'),
            bash(5, 'bun test', 'running'),
        ];

        await act(async () => root.render(<StreamView items={stream} active working />));

        const text = container.textContent ?? '';

        expect(group('Ran 2 commands')!.getAttribute('aria-expanded')).toBe('false');
        expect(group('Ran 1 command')!.getAttribute('aria-expanded')).toBe('false');
        expect(text.indexOf('Ran 2 commands')).toBeLessThan(text.indexOf('That is the right box'));
        expect(text.indexOf('That is the right box')).toBeLessThan(text.indexOf('Ran 1 command'));
        expect(text).not.toContain('whoami');
        expect(text).not.toContain('bun run build');
        expect(status()?.textContent).toContain(m.desktop_shell_test());
        expect(status()?.nextElementSibling).toBeNull();

        // The agent writes more and starts a third phase.
        await act(async () =>
            root.render(
                <StreamView
                    items={[
                        ...stream.slice(0, 5),
                        bash(5, 'bun test'),
                        said(6, 'Green. One last check.'),
                        bash(7, 'git status'),
                        bash(8, 'git diff', 'running'),
                    ]}
                    active
                    working
                />
            )
        );

        expect(container.querySelectorAll('button[aria-expanded]').length).toBeGreaterThanOrEqual(3);
        expect(container.textContent).not.toContain('bun run build');
        expect(container.textContent).not.toContain('git status');
        expect(status()?.textContent).toContain('Git diff');
    });

    it('hides the tool preview when the group opens and restores it when the group closes', async () => {
        await act(async () =>
            root.render(<StreamView items={[asked, bash(1, 'pwd'), bash(2, 'bun test', 'running')]} active working />)
        );

        const trigger = group('Ran 1 command')!;

        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(status()?.textContent).toContain(m.desktop_shell_test());

        await act(async () => trigger.click());

        expect(trigger.getAttribute('aria-expanded')).toBe('true');
        expect(status()?.getAttribute('aria-label')).toBe('Working…');
        expect(container.textContent).toContain(m.desktop_shell_test());
        expect(container.textContent).toContain('pwd');

        await act(async () => trigger.click());
        expect(trigger.getAttribute('aria-expanded')).toBe('false');
        expect(status()?.textContent).toContain(m.desktop_shell_test());
        expect(container.textContent).not.toContain('pwd');
    });

    it('keeps the group a person opened open when the agent goes on', async () => {
        const going = [asked, bash(1, 'pwd'), bash(2, 'whoami')];

        await act(async () => root.render(<StreamView items={[...going, said(3, 'Next.', false)]} active />));
        await act(async () => group('Ran 2 commands')!.click());
        await act(async () =>
            root.render(
                <StreamView
                    items={[...going, said(3, 'Next.'), bash(4, 'date'), bash(5, 'uptime', 'running')]}
                    active
                    working
                />
            )
        );

        expect(container.textContent).toContain('whoami');
        expect(group('Ran 1 command')!.getAttribute('aria-expanded')).toBe('false');
    });

    it('puts the divider of a fork after the group that holds its point', async () => {
        await act(async () =>
            root.render(
                <StreamView
                    items={[asked, bash(1, 'pwd'), bash(2, 'whoami'), bash(3, 'date')]}
                    forkedFrom={{ atSeq: 2, title: 'Check the box' }}
                />
            )
        );

        const divider = container.querySelector<HTMLElement>('[data-slot="fork-divider"]');

        expect(divider?.previousElementSibling?.textContent).toContain('Ran 3 commands');
    });
});

describe('StreamView', () => {
    it('folds the work of a finished turn under one line, and keeps the message and the answer', async () => {
        await draw({ active: false });

        expect(worked()?.textContent).toBe('Worked for 1m');
        expect(container.textContent).toContain('Fix the form');
        expect(container.textContent).toContain('The form is fixed.');
        expect(container.textContent).not.toContain('Looking at it.');
        expect(container.textContent).not.toContain('src/form.tsx');
    });

    it('shows the work when the line is opened', async () => {
        await draw({ active: false });
        await act(async () => worked()!.click());

        expect(container.textContent).toContain('Looking at it.');
        expect(container.textContent).toContain('src/form.tsx');
    });

    it('draws a compaction as its own line, not as a tool line, after the answer it followed', async () => {
        const compact = item(4, {
            kind: 'tool',
            toolCallId: 'k1',
            name: 'compact',
            input: { title: 'Compact conversation' },
            state: 'done',
            output: JSON.stringify({ preTokens: 22_062, postTokens: 6_111 }),
        });

        await act(async () => root.render(<StreamView items={[...items, compact]} active={false} />));

        expect(container.textContent).toContain('Context compacted from 22.1K to 6.1K tokens');
        // A tool line would read the humanized name with the title as its chip.
        expect(container.textContent).not.toContain('Compact conversation');
    });

    it('keeps the provider handoff visible between the previous answer and the next message', async () => {
        const handoff = item(4, {
            kind: 'session-handoff',
            reason: 'provider',
            engine: 'antigravity',
            providerName: 'Antigravity',
        });
        const message = item(5, { kind: 'user', text: 'Continue the work' });

        await act(async () => root.render(<StreamView items={[...items, handoff, message]} active />));

        const marker = Array.from(container.querySelectorAll('[role="status"]')).find(
            element =>
                element.textContent === m.desktop_conversation_handed_off_to_provider({ provider: 'Antigravity' })
        );
        expect(marker).toBeDefined();
        const transcript = container.textContent ?? '';
        const boundary = transcript.indexOf(marker!.textContent!);
        expect(boundary).toBeGreaterThan(transcript.indexOf('The form is fixed.'));
        expect(boundary).toBeLessThan(transcript.indexOf('Continue the work'));
    });

    it('labels compact session-handoff boundaries distinctly from idle refresh', async () => {
        const compact = item(4, {
            kind: 'session-handoff',
            reason: 'compact',
            engine: 'grok',
            providerName: 'Grok Build',
        });

        await act(async () => root.render(<StreamView items={[...items, compact]} active />));

        const marker = Array.from(container.querySelectorAll('[role="status"]')).find(
            element => element.textContent === m.desktop_conversation_context_compacted_in_fresh_session()
        );
        expect(marker).toBeDefined();
    });

    it('ends on the compaction alone while it runs, without the working line under it', async () => {
        const compacting = item(4, {
            kind: 'tool',
            toolCallId: 'k1',
            name: 'compact',
            input: { title: 'Compact conversation' },
            state: 'running',
        });

        await act(async () => root.render(<StreamView items={[...items, compacting]} active working />));

        expect(container.textContent).toContain('Compacting context');
        expect(container.textContent).not.toContain('Working…');

        await act(async () =>
            root.render(
                <StreamView
                    items={[...items, { ...compacting, body: { ...compacting.body, state: 'done' } as StreamItemBody }]}
                    active
                    working
                />
            )
        );

        expect(container.textContent).toContain('Working…');
    });

    it('draws the progress loader and shimmer text in the working line for tools and idle gaps', async () => {
        const read = item(1, {
            kind: 'tool',
            toolCallId: 'read',
            name: 'Read',
            input: { file_path: '/repo/src/app.ts' },
            state: 'running',
        });
        const search = item(2, {
            kind: 'tool',
            toolCallId: 'search',
            name: 'Grep',
            input: { pattern: 'WorkingLine' },
            state: 'running',
        });
        const status = () => container.querySelector('[role="status"]');

        await act(async () =>
            root.render(<StreamView items={[items[0], read, search]} active working links={{ cwd: '/repo' }} />)
        );

        expect(status()?.querySelector('#progress-loader-a')).not.toBeNull();
        expect(status()?.getAttribute('aria-label')).toBe('Searching WorkingLine');
        expect(status()?.querySelector('[style*="shimmer"]')?.textContent).toBe('Searching');

        await act(async () =>
            root.render(
                <StreamView
                    items={[items[0], { ...search, body: { ...search.body, state: 'done' } as StreamItemBody }, read]}
                    active
                    working
                    links={{ cwd: '/repo' }}
                />
            )
        );

        expect(status()?.getAttribute('aria-label')).toBe('Reading file src/app.ts');
        expect(status()?.querySelector('[style*="shimmer"]')?.textContent).toBe('Reading file');

        await act(async () =>
            root.render(
                <StreamView items={[items[0], item(3, { kind: 'assistant', text: '', done: false })]} active working />
            )
        );

        expect(status()?.getAttribute('aria-label')).toBe('Working…');
        expect(status()?.querySelector('[style*="shimmer"]')?.textContent).toBe('Working…');
    });

    it("draws a request for permission as a card that sends the person's decision with its id, while the item is open", async () => {
        const onDecide = vi.fn();
        const open = item(4, {
            kind: 'approval',
            approvalId: 'apv-9',
            title: 'rm -rf build',
            subject: { kind: 'command', command: 'rm -rf build' },
            decisions: ['allow_once', 'allow_always', 'reject'],
            state: 'open',
        });
        const find = (label: string) =>
            [...container.querySelectorAll('button')].find(button => button.textContent === label);

        await act(async () =>
            root.render(<StreamView items={[...items.slice(0, 1), open]} active onDecide={onDecide} />)
        );

        expect(container.textContent).toContain('Run this command');
        expect(container.textContent).toContain('$ rm -rf build');

        await act(async () => find('Allow for session')!.click());

        expect(onDecide).toHaveBeenCalledWith('apv-9', 'allow_always');

        // Once it is settled the card has no buttons, whatever the caller gives, and the stream says what was decided.
        const settled = item(4, {
            kind: 'approval',
            approvalId: 'apv-9',
            title: 'rm -rf build',
            subject: { kind: 'command', command: 'rm -rf build' },
            decisions: ['allow_once', 'allow_always', 'reject'],
            state: 'decided',
            decision: 'reject',
        });

        await act(async () =>
            root.render(<StreamView items={[...items.slice(0, 1), settled]} active onDecide={onDecide} />)
        );

        expect(find('Allow once')).toBeUndefined();
        expect(container.textContent).toContain('Denied');
    });

    it('keeps an open request for permission in sight in a stream whose turn is over', async () => {
        const open = item(2, {
            kind: 'approval',
            approvalId: 'apv-1',
            title: 'ls',
            subject: { kind: 'command', command: 'ls' },
            decisions: ['allow_once', 'reject'],
            state: 'open',
        });
        const next = item(5, { kind: 'user', text: 'Anything?' });

        await act(async () => root.render(<StreamView items={[items[0], items[1], open, items[2], items[3], next]} />));

        expect(container.textContent).toContain('Run this command');
    });

    it('keeps a durable mcp_auth card visible after the turn ends and renders mcpAuth continuation as a quiet note', async () => {
        const previousDesktop = window.desktop;
        Object.assign(window, { desktop: { mcpOAuth: { begin: vi.fn(), complete: vi.fn(), cancel: vi.fn() } } });
        try {
            const onMcpSignIn = vi.fn(() => ({ done: Promise.resolve(), cancel: vi.fn() }));
            const pendingCard = item(2, {
                kind: 'mcp_auth',
                authId: 'mcp_1',
                serverId: 'srv_reforma',
                serverName: 'reforma',
                url: 'https://mcp.reforma.dev/mcp',
                scope: 'space',
                projectId: 'prj_1',
                spaceName: 'Crypto',
                state: 'pending',
            });
            const continued = item(5, {
                kind: 'user',
                text: 'Signed in to reforma. Continue.',
                from: { kind: 'mcpAuth', serverName: 'reforma' },
            });

            await act(async () =>
                root.render(
                    <StreamView
                        items={[items[0], items[1], pendingCard, items[3], continued]}
                        onMcpSignIn={onMcpSignIn}
                    />
                )
            );

            expect(container.textContent).toContain('Sign in to reforma');
            expect(container.textContent).toContain('Signed in to reforma');
            const signInButton = [...container.querySelectorAll('button')].find(
                button => button.textContent === 'Sign in'
            );
            expect(signInButton).toBeDefined();
            await act(async () => signInButton!.click());
            expect(onMcpSignIn).toHaveBeenCalledWith(pendingCard.body);
        } finally {
            Object.assign(window, { desktop: previousDesktop });
        }
    });

    it('puts the action it is given at the end of an error', async () => {
        const failed = [
            ...items,
            item(4, {
                kind: 'error',
                text: "The conversation no longer fits the model's context window. Compact it or start a new chat.",
            }),
        ];

        await act(async () =>
            root.render(
                <StreamView
                    items={failed}
                    errorAction={entry => (entry.id === 'i-4' ? <button type="button">Compact</button> : null)}
                />
            )
        );

        const alert =
            container.querySelector('[role="alert"]') ??
            [...container.querySelectorAll('div')].find(div =>
                div.textContent?.startsWith('The conversation no longer fits')
            );

        expect(alert?.textContent).toContain('Compact');
    });

    it('shows all of it while the run is going', async () => {
        await draw({ active: true });

        expect(worked()).toBeUndefined();
        expect(container.textContent).toContain('Looking at it.');
        expect(container.textContent).toContain('src/form.tsx');
    });

    it('keeps the message rail away until the seventh message', async () => {
        const few = Array.from({ length: 6 }, (_, n) => item(n, { kind: 'user', text: `Ask ${n}` }));

        await act(async () => root.render(<StreamView items={few} />));

        expect(container.querySelector('[aria-label="Messages"]')).toBeNull();
    });

    it('draws a tick per message from the seventh, and a press scrolls the stream to it', async () => {
        const many = Array.from({ length: 7 }, (_, n) => item(n, { kind: 'user', text: `Ask ${n}` }));

        await act(async () => root.render(<StreamView items={many} />));

        const rail = container.querySelector('[aria-label="Messages"]');
        const message = container.querySelector<HTMLElement>('[data-turn="i-4"]');
        const scroll = message?.parentElement?.parentElement as HTMLElement;
        const box = (top: number, height: number): DOMRect => ({
            top,
            bottom: top + height,
            left: 0,
            right: 0,
            width: 0,
            height,
            x: 0,
            y: top,
            toJSON: () => ({}),
        });

        expect(rail?.querySelectorAll('[data-tick]')).toHaveLength(7);
        expect(message).not.toBeNull();

        message!.getBoundingClientRect = () => box(300, 40);
        scroll.getBoundingClientRect = () => box(100, 700);
        scroll.scrollTop = 40;
        const scrolled = vi.spyOn(scroll, 'scrollTo');

        await act(async () => rail?.querySelector<HTMLButtonElement>('[data-tick="i-4"]')?.click());

        expect(scrolled).toHaveBeenCalledWith({ top: 224, behavior: 'auto' });
    });

    it('makes the last tick current once the stream is scrolled to its end, though the last message has not reached the top', async () => {
        const many = Array.from({ length: 7 }, (_, n) => item(n, { kind: 'user', text: `Ask ${n}` }));

        await act(async () => root.render(<StreamView items={many} />));

        const rail = container.querySelector('[aria-label="Messages"]');
        const scroll = container.querySelector<HTMLElement>('[data-turn="i-4"]')?.parentElement
            ?.parentElement as HTMLElement;
        const box = (top: number): DOMRect => ({
            top,
            bottom: top + 40,
            left: 0,
            right: 0,
            width: 0,
            height: 40,
            x: 0,
            y: top,
            toJSON: () => ({}),
        });
        const current = () => rail?.querySelector('[aria-current]')?.getAttribute('data-tick');
        const scrollTo = async (top: number) => {
            Object.defineProperty(scroll, 'scrollTop', { configurable: true, value: top });
            await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        };

        // Every message sits below the top of the stream, as the last ones do when the answers are short.
        scroll.getBoundingClientRect = () => box(0);
        container
            .querySelectorAll<HTMLElement>('[data-turn]')
            .forEach((message, n) => void (message.getBoundingClientRect = () => box(300 + n * 100)));
        Object.defineProperty(scroll, 'scrollHeight', { configurable: true, value: 2000 });
        Object.defineProperty(scroll, 'clientHeight', { configurable: true, value: 700 });

        await scrollTo(0);
        expect(current()).toBe('i-0');

        await scrollTo(1299);
        expect(current()).toBe('i-6');
    });

    it('keeps one card and swaps its text as the pointer moves across ticks', async () => {
        const many = Array.from({ length: 7 }, (_, n) => item(n, { kind: 'user', text: `Ask ${n}` }));

        await act(async () => root.render(<StreamView items={many} />));

        const rail = container.querySelector('[aria-label="Messages"]')?.parentElement;
        const move = (id: string) =>
            rail
                ?.querySelector(`[data-tick="${id}"]`)
                ?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientY: 40 }));

        await act(async () => move('i-1'));

        const card = document.querySelector('[data-turn-card]');

        expect(document.querySelectorAll('[data-turn-card]')).toHaveLength(1);
        expect(card?.textContent).toContain('Ask 1');

        await act(async () => move('i-4'));

        expect(document.querySelector('[data-turn-card]')).toBe(card);
        expect(card?.textContent).toContain('Ask 4');
        expect(card?.textContent).not.toContain('Ask 1');
    });

    it('shows the message under a finger that slides over the ticks, and jumps to it when the finger is lifted', async () => {
        const many = Array.from({ length: 7 }, (_, n) => item(n, { kind: 'user', text: `Ask ${n}` }));

        await act(async () => root.render(<StreamView items={many} />));

        const nav = container.querySelector<HTMLElement>('[aria-label="Messages"]')!;
        const rail = nav.parentElement!;
        const scroll = container.querySelector<HTMLElement>('[data-turn="i-4"]')!.parentElement!.parentElement!;
        const scrolled = vi.spyOn(scroll, 'scrollTo');
        const rect = (top: number, height: number) => () => new DOMRect(0, top, 16, height);
        const ticks = [...rail.querySelectorAll<HTMLElement>('[data-tick]')];

        ticks.forEach((tick, n) => void (tick.getBoundingClientRect = rect(100 + n * 8, 8)));
        for (let lane = ticks[0].parentElement!; lane !== rail; lane = lane.parentElement!)
            lane.getBoundingClientRect = rect(100, 56);

        // The browser gives every event of a finger to the tick it landed on.
        const finger = (type: string, clientY: number, pointerId = 1) =>
            act(
                async () =>
                    void ticks[1].dispatchEvent(
                        new PointerEvent(type, {
                            bubbles: true,
                            clientY,
                            pointerId,
                            pointerType: 'touch',
                            isPrimary: pointerId === 1,
                        })
                    )
            );
        const card = () => document.querySelector('[data-turn-card]')?.textContent;

        await finger('pointerdown', 112);
        expect(card()).toContain('Ask 1');

        await finger('pointermove', 136);
        expect(card()).toContain('Ask 4');

        // Past the end of the column it stays on the last one, and another finger changes nothing.
        await finger('pointermove', 400);
        await finger('pointermove', 104, 2);
        await finger('pointerup', 104, 2);
        expect(card()).toContain('Ask 6');
        expect(scrolled).not.toHaveBeenCalled();

        await finger('pointermove', 136);
        await finger('pointerup', 136);
        await act(async () => ticks[1].click());
        expect(card()).toBeUndefined();
        expect(scrolled).toHaveBeenCalledOnce();

        // Held still, it is not a long press for a menu, which would take the finger away.
        const uninstall = installLongPressContextMenu();

        await finger('pointerdown', 136);
        await act(async () => void (await new Promise(resolve => setTimeout(resolve, 600))));
        expect(card()).toContain('Ask 4');
        await finger('pointerup', 136);
        uninstall();
        expect(scrolled).toHaveBeenCalledTimes(2);

        // A finger the browser takes away jumps nowhere.
        await finger('pointerdown', 112);
        await finger('pointercancel', 112);
        expect(card()).toBeUndefined();
        expect(scrolled).toHaveBeenCalledTimes(2);
    });

    describe('message actions', () => {
        const thread = (n: number): StreamItem =>
            item(n, { kind: 'user', text: 'Done', from: { kind: 'thread', chatId: 'c-2', title: 'Fix login' } });
        const notice = (n: number): StreamItem =>
            item(n, {
                kind: 'user',
                text: '',
                from: {
                    kind: 'threadNotice',
                    threads: [{ chatId: 'c-3', title: 'Write tests', outcome: 'finished', text: 'Passing.' }],
                },
            });
        const twoTurns = [
            ...items,
            item(4, { kind: 'user', text: 'Now the table' }),
            item(5, { kind: 'assistant', text: 'The table is done.', done: true }),
        ];
        const rows = () =>
            [...container.querySelectorAll<HTMLElement>('time')].map(time => time.parentElement as HTMLElement);
        const rowAfter = (text: string) =>
            [...container.querySelectorAll<HTMLElement>('time')].find(time =>
                time.parentElement?.parentElement?.textContent?.includes(text)
            )?.parentElement;
        const drawWith = (
            list: StreamItem[],
            props: {
                active?: boolean;
                messageActions?: StreamViewProps['messageActions'];
                editing?: StreamViewProps['editing'];
            } = { messageActions: {} }
        ) => act(async () => root.render(<StreamView items={list} {...props} />));

        it('draws a row under each message of the person and the answer of each turn, and none under the rest', async () => {
            await drawWith(twoTurns, { active: false, messageActions: {} });

            expect(rows()).toHaveLength(4);
            expect(rowAfter('Fix the form')?.dataset.align).toBe('end');
            expect(rowAfter('The form is fixed.')?.dataset.align).toBe('start');
            // The words on the way are folded and have none, and a sentence of work is no answer.
            expect(rowAfter('Looking at it.')).toBeUndefined();
        });

        it('draws nothing unless the caller asks, as on the page of a run that only reads', async () => {
            await drawWith(items, { active: false });

            expect(container.querySelector('time')).toBeNull();
            expect(container.querySelector('[aria-label="Copy message"]')).toBeNull();
        });

        it('opens a side chat from an assistant answer', async () => {
            const onSideChat = vi.fn();
            await drawWith(items, { active: false, messageActions: { onSideChat } });
            const buttons = container.querySelectorAll<HTMLButtonElement>('[aria-label="Open in Ask"]');
            expect(buttons).toHaveLength(1);
            await act(async () => buttons[0].click());
            expect(onSideChat).toHaveBeenCalledExactlyOnceWith('i-3', 'The form is fixed.');
        });

        it("keeps the turn rail's mark on the root of the person's message, with the row inside it", async () => {
            await drawWith(items, { active: false, messageActions: {} });

            const bubble = container.querySelector<HTMLElement>('[data-turn="i-0"]');

            expect(bubble?.lastElementChild?.querySelector('time')).not.toBeNull();
        });

        it('gives no row to what another thread wrote or to the notice of threads that stopped', async () => {
            await drawWith([thread(0), item(1, { kind: 'assistant', text: 'Noted.', done: true }), notice(2)], {
                active: false,
                messageActions: {},
            });

            // Only the answer to the thread's message has a row.
            expect(rows()).toHaveLength(1);
            expect(rows()[0].dataset.align).toBe('start');
        });

        it("gives the answer of a live turn no row until it is done, and the person's message its row", async () => {
            await drawWith(items, { active: true, messageActions: {} });

            expect(rows()).toHaveLength(1);
            expect(rows()[0].dataset.align).toBe('end');

            const writing = [...items.slice(0, 3), item(3, { kind: 'assistant', text: 'The form', done: false })];

            await drawWith(writing, { active: false, messageActions: {} });

            expect(rowAfter('The form')).toBeUndefined();
        });

        it('folds progress comments when the turn ends and keeps them free of message actions', async () => {
            const progress = 'The first check passed.\nI am checking the remaining cases.';
            const turn = [
                item(0, { kind: 'user', text: 'Check the form' }),
                item(1, { kind: 'assistant', text: progress, done: true }),
                item(2, { kind: 'reasoning', text: 'Checking the remaining cases', done: true }),
                item(3, { kind: 'assistant', text: 'The form works.', done: true }),
            ];

            await drawWith(turn, { active: true, messageActions: {} });
            expect(container.querySelector('[data-message-id="i-1"]')).not.toBeNull();
            expect(rows()).toHaveLength(1);

            await drawWith(turn, { active: false, messageActions: {} });
            expect(container.querySelector('[data-message-id="i-1"]')).toBeNull();
            expect(rowAfter('The form works.')?.dataset.show).toBe('always');
            await act(async () => worked()!.click());

            expect(container.querySelector('[data-message-id="i-1"]')).not.toBeNull();
            expect(rows()).toHaveLength(2);
        });

        it('shows the row of the last message that has one, and leaves the others to the pointer', async () => {
            await drawWith(twoTurns, { active: false, messageActions: {} });

            expect(rows().map(row => row.dataset.show)).toEqual(['hover', 'hover', 'hover', 'always']);
            expect(rowAfter('The table is done.')?.dataset.show).toBe('always');
        });

        it("moves the last row to the person's message while the agent answers, and to the answer when it is done", async () => {
            await drawWith(
                [
                    ...twoTurns.slice(0, 5),
                    item(6, { kind: 'tool', toolCallId: 't2', name: 'Read', input: {}, state: 'running' }),
                ],
                { active: true, messageActions: {} }
            );

            expect(rowAfter('Now the table')?.dataset.show).toBe('always');
            expect(rowAfter('The form is fixed.')?.dataset.show).toBe('hover');

            await drawWith(twoTurns, { active: false, messageActions: {} });

            expect(rowAfter('Now the table')?.dataset.show).toBe('hover');
            expect(rowAfter('The table is done.')?.dataset.show).toBe('always');
        });

        it('does not take the last row for a message that has none', async () => {
            await drawWith([...twoTurns, notice(6)], { active: false, messageActions: {} });

            expect(rowAfter('The table is done.')?.dataset.show).toBe('always');
        });
        describe('Reply', () => {
            const replyButtons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Reply"]')];
            const toolbar = () => document.body.querySelector('[role="toolbar"]');
            /** The text node that holds `words` inside the message root `selector` names. */
            const textNode = (selector: string, words: string) => {
                const walker = document.createTreeWalker(container.querySelector(selector)!, NodeFilter.SHOW_TEXT);

                for (let node = walker.nextNode(); node; node = walker.nextNode())
                    if (node.textContent?.includes(words)) return node;

                throw new Error(`No text with ${words}`);
            };

            it("draws a Reply under the person's messages and the answers, and hands over the message as it was written", async () => {
                const onReply = vi.fn();
                const marked = [
                    ...twoTurns.slice(0, 4),
                    item(4, { kind: 'user', text: 'Now **the** table' }),
                    twoTurns[5],
                ];

                await drawWith(marked, { active: false, messageActions: { onReply } });

                expect(replyButtons()).toHaveLength(4);

                await act(async () => replyButtons()[2].click());
                await act(async () => replyButtons()[3].click());

                // Who wrote it goes with the words: the person, or the agent whose answer it is.
                expect(onReply.mock.calls).toEqual([
                    [{ role: 'user', text: 'Now **the** table', itemId: 'i-4' }],
                    [{ role: 'assistant', text: 'The table is done.', itemId: 'i-5' }],
                ]);
            });

            it('draws none where no handler is given, whatever else the rows have', async () => {
                await drawWith(twoTurns, { active: false, messageActions: {} });

                expect(rows()).toHaveLength(4);
                expect(replyButtons()).toHaveLength(0);
            });

            it('draws none for a message that has no row', async () => {
                await drawWith([...twoTurns, notice(6)], { active: false, messageActions: { onReply: vi.fn() } });

                expect(replyButtons()).toHaveLength(4);
            });

            it('lets the messages be swiped to reply only when the stream says so, with the same hand-over as the button', async () => {
                const onReply = vi.fn();
                const messages = () => [...container.querySelectorAll<HTMLElement>('[data-message]')];
                const swipe = (target: HTMLElement) =>
                    Array.from({ length: 30 }, () =>
                        target.dispatchEvent(
                            new WheelEvent('wheel', { deltaX: 10, deltaY: 0, bubbles: true, cancelable: true })
                        )
                    );
                // A swipe replies when it is over, once the wheel has been quiet for a while.
                const quiet = () => new Promise(resolve => setTimeout(resolve, SWIPE.idleMs + 50));

                await drawWith(twoTurns, { active: false, messageActions: { onReply } });

                expect(swipe(messages()[0]).every(untouched => untouched)).toBe(true);
                await quiet();
                expect(onReply).not.toHaveBeenCalled();

                await drawWith(twoTurns, { active: false, messageActions: { onReply, swipeToReply: true } });
                swipe(messages()[0]);
                await quiet();
                swipe(messages().find(node => node.textContent?.includes('The table is done.'))!);
                await quiet();

                expect(onReply.mock.calls).toEqual([
                    [{ role: 'user', text: 'Fix the form', itemId: 'i-0' }],
                    [{ role: 'assistant', text: 'The table is done.', itemId: 'i-5' }],
                ]);
            });

            it('has no swipe where there is no Reply, even when the stream says swipes are on', async () => {
                await drawWith(twoTurns, { active: false, messageActions: { swipeToReply: true } });

                const events = Array.from({ length: 30 }, () =>
                    container
                        .querySelector('[data-message]')!
                        .dispatchEvent(
                            new WheelEvent('wheel', { deltaX: 10, deltaY: 0, bubbles: true, cancelable: true })
                        )
                );

                expect(events.every(untouched => untouched)).toBe(true);
                expect(container.querySelector<HTMLElement>('[data-message]')!.style.translate).toBe('');
            });

            it('offers Reply on a selection inside one message, and only when the stream has a handler for a quote', async () => {
                const frames: FrameRequestCallback[] = [];

                vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
                vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(
                    () =>
                        [
                            { left: 10, right: 90, top: 100, bottom: 120, width: 80, height: 20 },
                        ] as unknown as DOMRectList
                );
                vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(
                    () => ({ left: 10, right: 90, top: 100, bottom: 120, width: 80, height: 20 }) as DOMRect
                );

                const selectIn = async (selector: string, words: string) => {
                    const node = textNode(selector, words);
                    const range = document.createRange();

                    range.setStart(node, node.textContent!.indexOf(words));
                    range.setEnd(node, node.textContent!.indexOf(words) + words.length);
                    window.getSelection()!.removeAllRanges();
                    window.getSelection()!.addRange(range);
                    document.dispatchEvent(new Event('selectionchange'));
                    await act(async () => frames.splice(0).forEach(callback => callback(0)));
                };

                try {
                    await drawWith(twoTurns, { active: false, messageActions: { onQuote: vi.fn() } });
                    await selectIn('[data-turn="i-0"]', 'the form');

                    expect(toolbar()?.textContent).toContain('Reply');

                    // A whole-message reply is no reason for the toolbar: it quotes words, and has a handler of its own.
                    window.getSelection()!.removeAllRanges();
                    await drawWith(twoTurns, { active: false, messageActions: { onReply: vi.fn() } });
                    await selectIn('[data-turn="i-0"]', 'the form');

                    expect(toolbar()).toBeNull();

                    window.getSelection()!.removeAllRanges();
                    await drawWith(twoTurns, { active: false, messageActions: {} });
                    await selectIn('[data-turn="i-0"]', 'the form');

                    expect(toolbar()).toBeNull();
                } finally {
                    window.getSelection()!.removeAllRanges();
                    vi.unstubAllGlobals();
                    vi.restoreAllMocks();
                }
            });
        });

        describe('Fork', () => {
            const forkButtons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Fork"]')];
            const handoffButtons = () => [
                ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Hand off to a new chat"]'),
            ];
            // The first turn's answer and the second's can be forked; so can a message that is no answer, which is not drawn all the same.
            const forkable = [
                { ...twoTurns[0], canFork: true },
                twoTurns[1],
                { ...twoTurns[2], canFork: true },
                { ...twoTurns[3], canFork: true },
                twoTurns[4],
                { ...twoTurns[5], canFork: true },
            ];
            const press = (target: HTMLElement) =>
                act(async () => {
                    target.dispatchEvent(
                        new PointerEvent('pointerdown', {
                            bubbles: true,
                            pointerType: 'mouse',
                            button: 0,
                            isPrimary: true,
                        })
                    );
                    target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
                    target.dispatchEvent(
                        new PointerEvent('pointerup', {
                            bubbles: true,
                            pointerType: 'mouse',
                            button: 0,
                            isPrimary: true,
                        })
                    );
                    target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
                    target.click();
                });
            const itemNamed = (name: string) =>
                [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(row =>
                    row.textContent?.startsWith(name)
                )!;

            it("draws a Fork under an answer the daemon marked, and nowhere else, and hands over the answer's item", async () => {
                const onFork = vi.fn();

                await drawWith(forkable, { active: false, messageActions: { onFork } });

                // Two answers are marked; a message of the person's, and a call inside the fold, carry the flag and get no button.
                expect(forkButtons()).toHaveLength(2);

                await press(forkButtons()[1]);
                await press(itemNamed('Fork'));

                expect(onFork).toHaveBeenCalledExactlyOnceWith('i-5');
            });

            it("hands over the answer's item", async () => {
                const onFork = vi.fn();
                const onHandoff = vi.fn();

                await drawWith(forkable, {
                    active: false,
                    messageActions: { onFork, onHandoff },
                });
                await press(forkButtons()[0]);
                await press(itemNamed('Hand off to'));

                expect(onHandoff).toHaveBeenCalledExactlyOnceWith('i-3');
                expect(onFork).not.toHaveBeenCalled();
            });

            it('draws no hand-off item where no handler is given for it', async () => {
                await drawWith(forkable, {
                    active: false,
                    messageActions: { onFork: vi.fn() },
                });
                await press(forkButtons()[0]);

                expect([...document.body.querySelectorAll('[role="menuitem"]')].map(row => row.textContent)).toEqual([
                    'Fork',
                ]);
            });

            it('draws none for an answer that is not marked, or where no handler is given', async () => {
                await drawWith(twoTurns, { active: false, messageActions: { onFork: vi.fn(), onHandoff: vi.fn() } });

                expect(forkButtons()).toHaveLength(0);
                expect(handoffButtons()).toHaveLength(0);

                await drawWith(forkable, { active: false, messageActions: { onHandoff: vi.fn() } });

                expect(forkButtons()).toHaveLength(0);
                expect(handoffButtons()).toHaveLength(0);
            });

            describe('where the agent cannot cut its session', () => {
                // The first answer carries no flag (an agent without `session/fork`, an answer of a stopped turn); the second does.
                const oneMarked = [
                    twoTurns[0],
                    twoTurns[1],
                    twoTurns[2],
                    twoTurns[3],
                    twoTurns[4],
                    { ...twoTurns[5], canFork: true },
                ];

                it('hands off directly on click under an unmarked answer without opening a menu, and keeps the Fork menu under one that is marked', async () => {
                    const onFork = vi.fn();
                    const onHandoff = vi.fn();

                    await drawWith(oneMarked, {
                        active: false,
                        messageActions: { onFork, onHandoff, ownAgent: 'grok' },
                    });

                    expect(handoffButtons()).toHaveLength(1);
                    expect(forkButtons()).toHaveLength(1);

                    await press(handoffButtons()[0]);

                    expect(document.body.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
                    expect(onHandoff).toHaveBeenCalledExactlyOnceWith('i-3');
                    expect(onFork).not.toHaveBeenCalled();

                    await press(forkButtons()[0]);
                    await press(itemNamed('Fork'));

                    expect(onFork).toHaveBeenCalledExactlyOnceWith('i-5');
                    expect(onHandoff).toHaveBeenCalledOnce();
                });

                it('hands off directly on click when only handoff is available', async () => {
                    const onHandoff = vi.fn();

                    await drawWith(twoTurns, {
                        active: false,
                        messageActions: { onHandoff, ownAgent: 'grok' },
                    });

                    expect(forkButtons()).toHaveLength(0);
                    expect(handoffButtons()).toHaveLength(2);

                    await press(handoffButtons()[1]);

                    expect(document.body.querySelectorAll('[role="menuitem"]')).toHaveLength(0);
                    expect(onHandoff).toHaveBeenCalledExactlyOnceWith('i-5');
                });

                it('draws none without a hand-off to make it with, or without the agent to make it on', async () => {
                    await drawWith(twoTurns, { active: false, messageActions: { ownAgent: 'grok' } });

                    expect(forkButtons()).toHaveLength(0);
                    expect(handoffButtons()).toHaveLength(0);

                    await drawWith(twoTurns, {
                        active: false,
                        messageActions: { onHandoff: vi.fn() },
                    });

                    expect(forkButtons()).toHaveLength(0);
                    expect(handoffButtons()).toHaveLength(0);
                });

                it('does not wait for a fork that is being made, since a hand-off asks nothing of the daemon', async () => {
                    await drawWith(oneMarked, {
                        active: false,
                        messageActions: { onFork: vi.fn(), onHandoff: vi.fn(), ownAgent: 'grok', forkingId: 'i-5' },
                    });

                    expect(
                        [...handoffButtons(), ...forkButtons()].map(button => [
                            button.hasAttribute('data-pending'),
                            button.disabled,
                        ])
                    ).toEqual([
                        [false, false],
                        [true, false],
                    ]);
                });
            });

            it('draws none for a stream that is not given actions, as on the page of a run that only reads', async () => {
                await drawWith(forkable, { active: false });

                expect(forkButtons()).toHaveLength(0);
            });

            it('spins the button of the answer being forked and turns the others off', async () => {
                const onFork = vi.fn();

                await drawWith(forkable, { active: false, messageActions: { onFork, forkingId: 'i-5' } });

                expect(forkButtons().map(button => [button.hasAttribute('data-pending'), button.disabled])).toEqual([
                    [false, true],
                    [true, false],
                ]);

                await act(async () => forkButtons().forEach(button => button.click()));

                expect(document.body.querySelector('[role="menu"]')).toBeNull();
                expect(onFork).not.toHaveBeenCalled();
            });
        });

        describe('Edit', () => {
            const editButtons = () => [
                ...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Edit message"]'),
            ];
            const frame = () => container.querySelector<HTMLElement>('[role="group"][aria-label="Editing message"]');
            const toolbar = () => document.body.querySelector('[role="toolbar"]');
            // Both messages of the person's start a turn and can be rewritten from; the third is a steer inside the second turn, which cannot.
            const editable = [
                { ...twoTurns[0], canEdit: true },
                twoTurns[1],
                twoTurns[2],
                twoTurns[3],
                { ...twoTurns[4], canEdit: true },
                twoTurns[5],
                item(6, { kind: 'user', text: 'And keep it on one line' }),
            ];
            const editing = (itemId: string, onCancel = vi.fn()) => ({
                itemId,
                onCancel,
                editor: (
                    <div contentEditable suppressContentEditableWarning data-testid="editor">
                        Fix the form
                    </div>
                ),
            });

            it("draws an Edit under each message of the person's that the daemon marked, and hands over its item", async () => {
                const onEdit = vi.fn();

                await drawWith(editable, { active: false, messageActions: { onEdit } });

                // Not under the steer, which has a row and no flag; not under an answer.
                expect(editButtons()).toHaveLength(2);

                await act(async () => editButtons()[1].click());

                expect(onEdit).toHaveBeenCalledExactlyOnceWith('i-4');
            });

            it("draws none where no handler is given, for a flag on a message that is no message of the person's, or on a page that only reads", async () => {
                await drawWith(editable, { active: false, messageActions: {} });

                expect(editButtons()).toHaveLength(0);

                await drawWith([...editable, { ...thread(7), canEdit: true }, { ...twoTurns[5], canEdit: true }], {
                    active: false,
                    messageActions: { onEdit: vi.fn() },
                });

                expect(editButtons()).toHaveLength(2);

                await drawWith(editable, { active: false });

                expect(editButtons()).toHaveLength(0);
            });

            it('is not drawn on any row while the agent works', async () => {
                const onEdit = vi.fn();

                await drawWith(editable, { active: true, messageActions: { onEdit, editBusy: true } });

                expect(editButtons()).toHaveLength(0);
                expect(container.querySelector('[aria-label="Edit message"]')).toBeNull();

                await drawWith(editable, { active: false, messageActions: { onEdit, editBusy: false } });

                expect(editButtons()).toHaveLength(2);
            });

            it("puts the frame where the bubble stood, with the turn rail's mark, and keeps everything around it", async () => {
                await drawWith(editable, {
                    active: false,
                    messageActions: { onEdit: vi.fn() },
                    editing: editing('i-4'),
                });

                const group = frame()!;

                expect(group.dataset.turn).toBe('i-4');
                expect(group.textContent).toContain('Editing message');
                expect(group.querySelector('[data-testid="editor"]')).not.toBeNull();
                // The bubble is gone, and the turns before and after are as they were.
                expect(container.querySelectorAll('[data-turn="i-4"]')).toHaveLength(1);
                expect(container.querySelector('[data-message][data-turn="i-4"]')).toBeNull();
                expect(container.textContent).not.toContain('Now the table');
                expect(container.querySelector('[data-turn="i-0"]')?.textContent).toContain('Fix the form');
                expect(container.textContent).toContain('The table is done.');
                expect(container.textContent).toContain('And keep it on one line');
                // The frame stands between the two turns.
                expect(group.previousElementSibling?.textContent).toContain('The form is fixed.');
                expect(group.nextElementSibling?.textContent).toContain('The table is done.');
            });

            it('takes the Edit of every other message away while one is being edited, and brings it back afterwards', async () => {
                await drawWith(editable, {
                    active: false,
                    messageActions: { onEdit: vi.fn() },
                    editing: editing('i-4'),
                });

                expect(editButtons()).toHaveLength(0);

                await drawWith(editable, { active: false, messageActions: { onEdit: vi.fn() } });

                expect(editButtons()).toHaveLength(2);
                expect(frame()).toBeNull();
            });

            it("hands the focus to its message's Edit button when the frame closes with the focus in it, and leaves a focus that is elsewhere alone", async () => {
                const withField = { ...editing('i-4'), editor: <input data-testid="editor-input" /> };
                const outside = document.createElement('input');
                const bubbleEdit = () =>
                    container.querySelector('[data-message][data-turn="i-4"] button[aria-label="Edit message"]');

                document.body.append(outside);

                try {
                    await drawWith(editable, {
                        active: false,
                        messageActions: { onEdit: vi.fn() },
                        editing: withField,
                    });
                    container.querySelector<HTMLInputElement>('[data-testid="editor-input"]')!.focus();
                    await drawWith(editable, { active: false, messageActions: { onEdit: vi.fn() } });

                    expect(bubbleEdit()).not.toBeNull();
                    expect(document.activeElement).toBe(bubbleEdit());

                    // The focus went to the box at the bottom while the frame was open: closing the frame does not take it back.
                    await drawWith(editable, {
                        active: false,
                        messageActions: { onEdit: vi.fn() },
                        editing: withField,
                    });
                    outside.focus();
                    await drawWith(editable, { active: false, messageActions: { onEdit: vi.fn() } });

                    expect(document.activeElement).toBe(outside);
                } finally {
                    outside.remove();
                }
            });

            it('stops editing from the X of the frame', async () => {
                const onCancel = vi.fn();

                await drawWith(editable, {
                    active: false,
                    messageActions: { onEdit: vi.fn() },
                    editing: editing('i-4', onCancel),
                });

                const close = container.querySelector<HTMLButtonElement>('button[aria-label="Stop editing"]')!;

                expect(frame()?.contains(close)).toBe(true);

                await act(async () => close.click());

                expect(onCancel).toHaveBeenCalledOnce();
            });

            it('draws nothing for an edit of a message the stream does not have, and keeps the rest', async () => {
                await drawWith(editable, {
                    active: false,
                    messageActions: { onEdit: vi.fn() },
                    editing: editing('i-99'),
                });

                expect(frame()).toBeNull();
                expect(container.textContent).toContain('Now the table');
                // The edit is still open as far as the stream is told, so no message offers Edit.
                expect(editButtons()).toHaveLength(0);
            });

            it('offers no Reply on a selection inside the frame, while one inside a message still gets it', async () => {
                const frames: FrameRequestCallback[] = [];

                vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
                vi.spyOn(Range.prototype, 'getClientRects').mockImplementation(
                    () =>
                        [
                            { left: 10, right: 90, top: 100, bottom: 120, width: 80, height: 20 },
                        ] as unknown as DOMRectList
                );
                vi.spyOn(Range.prototype, 'getBoundingClientRect').mockImplementation(
                    () => ({ left: 10, right: 90, top: 100, bottom: 120, width: 80, height: 20 }) as DOMRect
                );

                const selectIn = async (selector: string) => {
                    const walker = document.createTreeWalker(container.querySelector(selector)!, NodeFilter.SHOW_TEXT);
                    const node = walker.nextNode()!;
                    const range = document.createRange();

                    range.setStart(node, 0);
                    range.setEnd(node, 5);
                    window.getSelection()!.removeAllRanges();
                    window.getSelection()!.addRange(range);
                    document.dispatchEvent(new Event('selectionchange'));
                    await act(async () => frames.splice(0).forEach(callback => callback(0)));
                };

                try {
                    await drawWith(editable, {
                        active: false,
                        messageActions: { onEdit: vi.fn(), onQuote: vi.fn() },
                        editing: editing('i-4'),
                    });
                    await selectIn('[data-testid="editor"]');

                    expect(toolbar()).toBeNull();

                    await selectIn('[data-turn="i-0"]');

                    expect(toolbar()?.textContent).toContain('Reply');
                } finally {
                    window.getSelection()!.removeAllRanges();
                    vi.unstubAllGlobals();
                    vi.restoreAllMocks();
                }
            });
        });
    });

    describe('the divider of a fork', () => {
        const twoTurns = [
            ...items,
            item(4, { kind: 'user', text: 'Now the table' }),
            item(5, { kind: 'assistant', text: 'The table is done.', done: true }),
        ];
        const divider = () => container.querySelector<HTMLElement>('[data-slot="fork-divider"]');
        const drawFork = (forkedFrom: StreamViewProps['forkedFrom'], list: StreamItem[] = twoTurns) =>
            act(async () => root.render(<StreamView items={list} active={false} forkedFrom={forkedFrom} />));
        /** What stands right before the divider: the block of the stream it follows. */
        const before = () => divider()?.previousElementSibling?.textContent;
        const after = () => divider()?.nextElementSibling?.textContent;

        it('stands right after the item whose number is the fork point, the answer, and before what the chat wrote itself', async () => {
            await drawFork({ atSeq: 3, title: 'Fix the form' });

            expect(before()).toContain('The form is fixed.');
            expect(after()).toContain('Now the table');
        });

        it('names the source and opens it from the title', async () => {
            const onOpen = vi.fn();

            await drawFork({ atSeq: 3, title: 'Fix the form', onOpen });

            expect(divider()?.textContent).toBe('Forked from Fix the form');

            await act(async () => divider()!.querySelector('button')!.click());

            expect(onOpen).toHaveBeenCalledOnce();
        });

        it('names a source it cannot open in plain words, and says only Forked when the source is gone', async () => {
            await drawFork({ atSeq: 3, title: 'Fix the form' });

            expect(divider()?.textContent).toBe('Forked from Fix the form');
            expect(divider()?.querySelector('button')).toBeNull();

            await drawFork({ atSeq: 3 });

            expect(divider()?.textContent).toBe('Forked');
            expect(divider()?.querySelector('button')).toBeNull();
        });

        it('goes after the last item before the number when the stream does not have it', async () => {
            const gap = [
                items[0],
                items[1],
                items[2],
                items[3],
                item(7, { kind: 'user', text: 'Later' }),
                item(8, { kind: 'assistant', text: 'Later answer.', done: true }),
            ];

            await drawFork({ atSeq: 5, title: 'Fix the form' }, gap);

            expect(before()).toContain('The form is fixed.');
            expect(after()).toContain('Later');
        });

        it('goes after the fold when the point is a call inside it', async () => {
            await drawFork({ atSeq: 2, title: 'Fix the form' });

            expect(before()).toContain('Worked for');
            expect(after()).toContain('The form is fixed.');
        });

        it('is not drawn when the stream has not reached the fork point, and not for a chat that is no fork', async () => {
            await drawFork({ atSeq: 9, title: 'Fix the form' });

            expect(divider()).toBeNull();

            await drawFork(undefined);

            expect(divider()).toBeNull();
        });

        it('stays at the same place while the chat goes on after it', async () => {
            await drawFork({ atSeq: 3, title: 'Fix the form' });
            await drawFork({ atSeq: 3, title: 'Fix the form' }, [
                ...twoTurns,
                item(6, { kind: 'user', text: 'And one more' }),
                item(7, { kind: 'assistant', text: 'One more done.', done: true }),
            ]);

            expect(before()).toContain('The form is fixed.');
            expect(after()).toContain('Now the table');
        });

        it('is no part of the turn rail: the messages that start a turn keep their marks, and the divider has none', async () => {
            await drawFork({ atSeq: 3, title: 'Fix the form' });

            expect([...container.querySelectorAll('[data-turn]')].map(node => node.getAttribute('data-turn'))).toEqual([
                'i-0',
                'i-4',
            ]);
            expect(divider()?.hasAttribute('data-turn')).toBe(false);
            expect(divider()?.querySelector('time')).toBeNull();
        });
    });

    describe('a workflow that ended', () => {
        const ended = item(0, {
            kind: 'user',
            text: 'Workflow wfr_1 (review-change) failed after 3 min.\n\nError: a call failed',
            from: { kind: 'workflow', runId: 'wfr_1', name: 'review-change', state: 'failed' },
        });

        it("is one plain line of the run's name and end, not the person's bubble and not the long message", async () => {
            await act(async () =>
                root.render(
                    <StreamView items={[ended, item(1, { kind: 'assistant', text: 'It failed.', done: true })]} />
                )
            );

            expect(container.textContent).toContain('Workflow review-change failed');
            expect(container.textContent).not.toContain('a call failed');
            expect(container.textContent).not.toContain('wfr_1');
            expect(container.querySelector('[data-turn-card]')).toBeNull();
        });
    });

    describe('keeping the first question visible when a tall question opens', () => {
        it('scrolls the first question to the top instead of sticking to the bottom, and hides the scroll-to-latest button', async () => {
            const asked = item(0, { kind: 'user', text: 'Configure cloud' });
            const open = item(1, {
                kind: 'question',
                questionId: 'q-tall',
                title: 'First question?',
                options: [],
                questions: [
                    { id: 'q1', prompt: 'First question?', options: [{ id: 'a', label: 'Option A' }] },
                    { id: 'q2', prompt: 'Second question?', options: [{ id: 'b', label: 'Option B' }] },
                ],
            });

            await act(async () => root.render(<StreamView items={[asked]} active onAnswerQuestions={vi.fn()} />));

            const scroll = container.querySelector<HTMLDivElement>('[data-stick-at-bottom]')!;
            Object.defineProperty(scroll, 'clientHeight', { value: 600, configurable: true });
            Object.defineProperty(scroll, 'scrollHeight', { value: 2000, configurable: true });
            vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue({ top: 0 } as DOMRect);

            const originalRects = HTMLElement.prototype.getClientRects;
            const originalRect = HTMLElement.prototype.getBoundingClientRect;
            vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
                if (this.dataset.openQuestion === 'q-tall') {
                    return [{ width: 400, height: 1200 }] as unknown as DOMRectList;
                }
                return originalRects.call(this);
            });
            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
                if (this.dataset.openQuestion === 'q-tall') {
                    return { top: 400 - scroll.scrollTop } as DOMRect;
                }
                return originalRect.call(this);
            });

            try {
                await act(async () =>
                    root.render(
                        <StreamView
                            items={[asked, open]}
                            active
                            questionOpen
                            composerInset={4}
                            onAnswerQuestions={vi.fn()}
                        />
                    )
                );

                // 400 - 24 = 376, clamped inside [0, 1400], NOT 1400 (the bottom).
                expect(scroll.scrollTop).toBe(376);
                expect(
                    container
                        .querySelector('button[aria-label="Scroll to latest messages"]')
                        ?.hasAttribute('data-hidden')
                ).toBe(true);
                // The hidden composer's clearance spacer is omitted while an open question provides its own footer.
                expect(container.querySelector('[class*="clearance"]')).toBeNull();
            } finally {
                vi.restoreAllMocks();
            }
        });

        it('hides afterBlocks while an open question is shown and restores them once answered', async () => {
            const asked = item(0, { kind: 'user', text: 'Check the release' });
            const open = item(1, {
                kind: 'question',
                questionId: 'q-after',
                title: 'Which author should commits use?',
                options: [{ id: 'a', label: 'Member account' }],
            });
            const answered = item(1, {
                kind: 'question',
                questionId: 'q-after',
                title: 'Which author should commits use?',
                options: [{ id: 'a', label: 'Member account' }],
                answer: 'Member account',
            });
            const after = <div data-testid="after-card">CI passed</div>;

            await act(async () =>
                root.render(
                    <StreamView items={[asked, open]} active questionOpen onAnswer={vi.fn()} afterBlocks={after} />
                )
            );
            expect(container.querySelector('[data-testid="after-card"]')).toBeNull();

            // Even without `questionOpen` (e.g. a read-only view), an open question panel owns the bottom of the stream.
            await act(async () => root.render(<StreamView items={[asked, open]} afterBlocks={after} />));
            expect(container.querySelector('[data-testid="after-card"]')).toBeNull();

            await act(async () => root.render(<StreamView items={[asked, answered]} afterBlocks={after} />));
            expect(container.querySelector('[data-testid="after-card"]')).not.toBeNull();
        });
    });
});

it('marks only top-level assistant body tables for stream breakout', async () => {
    const table = (name: string) => `| ${name} |\n| --- |\n| value |`;
    await act(async () =>
        root.render(
            <StreamView
                items={[
                    item(0, { kind: 'user', text: table('UserCol') }),
                    item(1, { kind: 'assistant', text: table('FoldedCol'), done: false }),
                    item(2, {
                        kind: 'tool',
                        toolCallId: 't1',
                        name: 'Read',
                        input: { file_path: 'a.ts' },
                        state: 'done',
                    }),
                    item(3, {
                        kind: 'assistant',
                        text: `${table('AnswerCol')}\n\n:::recap\n${table('RecapCol')}\n:::`,
                        done: true,
                    }),
                ]}
            />
        )
    );

    await act(async () => worked()?.click());

    const containers = [...container.querySelectorAll<HTMLElement>('[data-streamdown="table-container"]')];
    expect(
        containers.map(node => ({
            header: node.querySelector('th')?.textContent,
            breakout: node.dataset.breakout,
        }))
    ).toEqual([
        { header: 'UserCol', breakout: undefined },
        { header: 'FoldedCol', breakout: undefined },
        { header: 'AnswerCol', breakout: 'true' },
        { header: 'RecapCol', breakout: undefined },
    ]);
});

describe('jumping to the latest user prompt', () => {
    const box = (top: number, height: number): DOMRect => ({
        top,
        bottom: top + height,
        left: 0,
        right: 0,
        width: 0,
        height,
        x: 0,
        y: top,
        toJSON: () => ({}),
    });

    it('tracks when the latest human prompt scrolls above the viewport and jumps back to it', async () => {
        const handle = createRef<StreamViewHandle>();
        const canJump = vi.fn();
        const streamItems = [
            item(0, { kind: 'user', text: 'First prompt' }),
            item(1, { kind: 'assistant', text: 'First reply', done: true }),
            item(2, { kind: 'user', text: 'Second prompt' }),
            item(3, {
                kind: 'user',
                text: '',
                from: {
                    kind: 'threadNotice',
                    threads: [{ chatId: 't-1', title: 'Helper', outcome: 'finished', text: 'Done' }],
                },
            }),
            item(4, { kind: 'assistant', text: 'Long reply', done: true }),
        ];

        await act(async () =>
            root.render(<StreamView ref={handle} items={streamItems} onCanJumpToLastPromptChange={canJump} />)
        );

        const scroll = container.querySelector<HTMLElement>(`.${styles.scroll}`)!;
        const secondPrompt = container.querySelector<HTMLElement>('[data-turn="i-2"]')!;
        expect(container.querySelector<HTMLElement>('[data-turn="i-3"]')).toBeNull();

        let promptTop = 40;
        scroll.getBoundingClientRect = () => box(100, 500);
        secondPrompt.getBoundingClientRect = () => box(promptTop, 40);

        // Prompt is above the top edge (40 < 100): jump becomes available even though threadNotice followed it.
        await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        expect(canJump).toHaveBeenLastCalledWith(true);

        // Jumping scrolls to the human prompt (i-2), not the later threadNotice (i-3), with 16px top inset.
        scroll.scrollTop = 300;
        const scrolled = vi.spyOn(scroll, 'scrollTo');
        await act(async () => handle.current?.scrollToLastPrompt());
        expect(scrolled).toHaveBeenLastCalledWith({ top: 224, behavior: 'auto' });

        // Once the prompt is visible on screen (116 >= 100), jump hides again.
        promptTop = 116;
        await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        expect(canJump).toHaveBeenLastCalledWith(false);
    });

    it('stays unavailable when the stream has only automated notices and resets on unmount', async () => {
        const canJump = vi.fn();
        const noticeOnly = [
            item(0, {
                kind: 'user',
                text: 'Brief from parent',
                from: { kind: 'chat', chatId: 'c-parent', title: 'Parent' },
            }),
            item(1, { kind: 'assistant', text: 'Working on it.', done: true }),
        ];

        await act(async () => root.render(<StreamView items={noticeOnly} onCanJumpToLastPromptChange={canJump} />));

        const scroll = container.querySelector<HTMLElement>(`.${styles.scroll}`)!;
        const parentBrief = container.querySelector<HTMLElement>('[data-turn="i-0"]')!;
        scroll.getBoundingClientRect = () => box(100, 500);
        parentBrief.getBoundingClientRect = () => box(20, 40);

        await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        expect(canJump).not.toHaveBeenCalledWith(true);

        // Now render a human prompt scrolled off screen, then unmount and confirm reset to false.
        await act(async () =>
            root.render(
                <StreamView
                    items={[...noticeOnly, item(2, { kind: 'user', text: 'Follow up' })]}
                    onCanJumpToLastPromptChange={canJump}
                />
            )
        );
        const followUp = container.querySelector<HTMLElement>('[data-turn="i-2"]')!;
        followUp.getBoundingClientRect = () => box(20, 40);
        await act(async () => void scroll.dispatchEvent(new Event('scroll')));
        expect(canJump).toHaveBeenLastCalledWith(true);

        await act(async () => root.render(null));
        expect(canJump).toHaveBeenLastCalledWith(false);
    });

    it('uses smooth scrolling when reduced motion is off, stays unlocked on growth, and keeps tracking while editing', async () => {
        const handle = createRef<StreamViewHandle>();
        const canJump = vi.fn();
        const streamItems = [
            item(0, { kind: 'user', text: 'Prompt to edit' }),
            item(1, { kind: 'assistant', text: 'Long reply', done: true }),
        ];

        const originalMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn().mockImplementation((query: string) => ({
            matches: false,
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        }));

        try {
            await act(async () =>
                root.render(
                    <StreamView
                        ref={handle}
                        items={streamItems}
                        editing={{ itemId: 'i-0', editor: <div>Editing</div>, onCancel: vi.fn() }}
                        onCanJumpToLastPromptChange={canJump}
                    />
                )
            );

            const scroll = container.querySelector<HTMLElement>(`.${styles.scroll}`)!;
            const editFrame = container.querySelector<HTMLElement>('[data-turn="i-0"]')!;
            Object.defineProperties(scroll, {
                clientHeight: { configurable: true, value: 400 },
                scrollHeight: { configurable: true, value: 1200 },
            });
            scroll.getBoundingClientRect = () => box(100, 400);
            editFrame.getBoundingClientRect = () => box(20, 60);

            await act(async () => void scroll.dispatchEvent(new Event('scroll')));
            expect(canJump).toHaveBeenLastCalledWith(true);

            scroll.scrollTop = 300;
            const scrolled = vi.spyOn(scroll, 'scrollTo');
            await act(async () => handle.current?.scrollToLastPrompt());
            expect(scrolled).toHaveBeenLastCalledWith({ top: 204, behavior: 'smooth' });
            expect(scroll.dataset.stickAtBottom).toBe('false');
        } finally {
            window.matchMedia = originalMatchMedia;
        }
    });
});
