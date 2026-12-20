// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IdleNotice } from './IdleNotice';
import { StreamView } from './StreamView';

import type { StreamItem } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MINUTE = 60_000;
const HALF_HOUR = 30 * MINUTE;
const NOW = new Date(2026, 10, 28, 12, 0).getTime();

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
});

const notice = () => container.querySelector<HTMLElement>('[data-slot="idle-notice"]');
const draw = (since: number, after = HALF_HOUR) =>
    act(async () => root.render(<IdleNotice since={since} after={after} />));

describe('IdleNotice', () => {
    it('is not drawn until the chat has rested as long as the cache lives', async () => {
        await draw(NOW - (HALF_HOUR - 1));
        expect(notice()).toBeNull();

        await draw(NOW - 45 * MINUTE, 60 * MINUTE);
        expect(notice()).toBeNull();

        await draw(NOW - 61 * MINUTE, 60 * MINUTE);
        expect(notice()?.textContent).toBe('Prompt cache likely expired (idle 1h 1m)');
    });

    it('says that the prompt cache has likely expired and how long the chat has rested', async () => {
        await draw(NOW - HALF_HOUR);
        expect(notice()?.textContent).toBe('Prompt cache likely expired (idle 30m)');

        await draw(NOW - (4 * 60 + 48) * MINUTE);
        expect(notice()?.textContent).toBe('Prompt cache likely expired (idle 4h 48m)');

        await draw(NOW - 3 * 24 * 60 * MINUTE);
        expect(notice()?.textContent).toBe('Prompt cache likely expired (idle 3d)');
    });

    it('appears by itself when the half hour passes while the page stays open, and counts on', async () => {
        await draw(NOW - 29 * MINUTE);
        expect(notice()).toBeNull();

        await act(async () => vi.advanceTimersByTime(MINUTE));
        expect(notice()?.textContent).toContain('idle 30m');

        await act(async () => vi.advanceTimersByTime(15 * MINUTE));
        expect(notice()?.textContent).toContain('idle 45m');
    });
});

describe('IdleNotice, its tooltip', () => {
    const tooltip = () => document.querySelector('[role="tooltip"]');
    /** A mouse arriving: React Aria opens a tooltip on hover only once it has seen a pointer move, so the move comes first. */
    const hover = (target: Element) =>
        act(async () => {
            const mouse = { bubbles: true, pointerType: 'mouse', isPrimary: true } as const;

            target.dispatchEvent(new PointerEvent('pointermove', mouse));
            target.dispatchEvent(new PointerEvent('pointerover', mouse));
        });

    it('says what the line costs only after the pointer has rested on it for two seconds', async () => {
        await draw(NOW - 45 * MINUTE);
        await hover(notice()!.firstElementChild!);

        await act(async () => vi.advanceTimersByTime(1900));
        expect(tooltip()).toBeNull();

        await act(async () => vi.advanceTimersByTime(100));
        expect(tooltip()?.textContent).toContain('The next message may take longer');
    });

    it('is there at once for the keyboard, which has no pointer to wait for', async () => {
        await draw(NOW - 45 * MINUTE);
        await act(async () => {
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
            notice()!.querySelector<HTMLElement>('[tabindex]')!.focus();
        });

        expect(tooltip()?.textContent).toContain('The next message may take longer');
    });
});

describe('IdleNotice in a stream', () => {
    const items: StreamItem[] = [
        { id: 'i-0', runId: 'r', seq: 0, at: NOW - 90 * MINUTE, body: { kind: 'user', text: 'Fix the form' } },
        {
            id: 'i-1',
            runId: 'r',
            seq: 1,
            at: NOW - 89 * MINUTE,
            body: { kind: 'assistant', text: 'The form is fixed.', done: true },
        },
    ];
    const drawStream = (props: { idleNoticeAfter?: number; active?: boolean; items?: StreamItem[] }) =>
        act(async () => root.render(<StreamView items={props.items ?? items} {...props} />));

    it('ends a chat at rest, counting from its last item', async () => {
        await drawStream({ idleNoticeAfter: HALF_HOUR, active: false });

        expect(notice()?.textContent).toBe('Prompt cache likely expired (idle 1h 29m)');
        expect(container.querySelector('[data-slot="idle-notice"]')?.previousElementSibling?.textContent).toContain(
            'The form is fixed.'
        );
    });

    it('omits the cache notice after successful compaction until the conversation continues', async () => {
        const compact: StreamItem = {
            id: 'i-2',
            runId: 'r',
            seq: 2,
            at: NOW - 80 * MINUTE,
            body: { kind: 'tool', toolCallId: 'compact-1', name: 'compact', input: {}, state: 'done' },
        };
        await drawStream({ idleNoticeAfter: HALF_HOUR, active: false, items: [...items, compact] });
        expect(container.textContent).toContain('Context compacted');
        expect(notice()).toBeNull();

        await drawStream({
            idleNoticeAfter: HALF_HOUR,
            active: false,
            items: [
                ...items,
                compact,
                {
                    id: 'i-3',
                    runId: 'r',
                    seq: 3,
                    at: NOW - 60 * MINUTE,
                    body: { kind: 'assistant', text: 'Continued work', done: true },
                },
            ],
        });
        expect(notice()).not.toBeNull();
    });

    it('stays out of a page that did not ask for it', async () => {
        await drawStream({ active: false });

        expect(notice()).toBeNull();
    });

    it('stays out while the run goes, and of a chat with nothing in it', async () => {
        await drawStream({ idleNoticeAfter: HALF_HOUR, active: true });
        expect(notice()).toBeNull();

        await drawStream({ idleNoticeAfter: HALF_HOUR, active: false, items: [] });
        expect(notice()).toBeNull();
    });

    it('goes when the person writes again', async () => {
        await drawStream({ idleNoticeAfter: HALF_HOUR, active: false });
        expect(notice()).not.toBeNull();

        await drawStream({
            idleNoticeAfter: HALF_HOUR,
            active: true,
            items: [
                ...items,
                { id: 'i-2', runId: 'r', seq: 2, at: NOW, body: { kind: 'user', text: 'And the footer' } },
            ],
        });
        expect(notice()).toBeNull();
    });
});
