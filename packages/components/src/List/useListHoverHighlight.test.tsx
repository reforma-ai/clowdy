// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { act, useRef } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useListHoverHighlight } from './useListHoverHighlight';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TOPS: Record<string, number> = { a: 10, b: 50, c: 90 };

function Rows() {
    const ref = useRef<HTMLDivElement>(null);

    useListHoverHighlight(ref, true, '[data-row]');

    return (
        <div ref={ref} data-testid="list">
            {Object.keys(TOPS).map(id => (
                <div key={id} id={id} data-row tabIndex={-1}>
                    {id}
                </div>
            ))}
        </div>
    );
}

let host: HTMLDivElement;
let root: Root;

const row = (id: string) => document.getElementById(id)!;
const list = () => host.firstElementChild as HTMLElement;
const plate = () => ({
    shown: list().style.getPropertyValue('--clowdy-listbox-highlight-opacity') === '1',
    top: list().style.getPropertyValue('--clowdy-listbox-highlight-top'),
});
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
/** Longer than the 150 ms of quiet after which a scroll counts as over. */
const idle = () => new Promise<void>(resolve => setTimeout(resolve, 220));

/** React Aria marks the row that has keyboard focus `data-focus-visible`; the test marks it by hand, as it would be at the next frame. */
function focusByKeyboard(id: string) {
    for (const other of document.querySelectorAll('[data-row]')) other.removeAttribute('data-focus-visible');

    row(id).setAttribute('data-focus-visible', '');
    row(id).focus();
}

beforeEach(async () => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);

    await act(async () => root.render(<Rows />));

    for (const [id, top] of Object.entries(TOPS)) {
        row(id).getBoundingClientRect = () =>
            ({ top, left: 0, width: 100, height: 30, right: 100, bottom: top + 30 }) as DOMRect;
    }
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

describe('useListHoverHighlight', () => {
    it('slides the plate to the row a keydown on the list moved the keyboard focus to', async () => {
        focusByKeyboard('b');
        list().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        await frame();

        expect(plate()).toEqual({ shown: true, top: '50px' });
    });

    it('slides the plate to a row that took the keyboard focus without the list seeing a key, as a command that owns J and K does', async () => {
        // The command stops the keydown at the document, so the list's own `keydown` never runs.
        const swallow = (event: Event) => event.stopPropagation();

        document.addEventListener('keydown', swallow, true);

        try {
            row('a').dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true, cancelable: true }));
            focusByKeyboard('c');
            await frame();

            expect(plate()).toEqual({ shown: true, top: '90px' });

            focusByKeyboard('a');
            await frame();

            expect(plate()).toEqual({ shown: true, top: '10px' });
        } finally {
            document.removeEventListener('keydown', swallow, true);
        }
    });

    it('leaves the plate on the hovered row when the focus came from the pointer', async () => {
        row('a').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 15 }));

        expect(plate()).toEqual({ shown: true, top: '10px' });

        row('c').focus();
        await frame();

        expect(plate()).toEqual({ shown: true, top: '10px' });
    });

    it('measures the gap from the row edge when the plate is inset', () => {
        const title = document.createElement('span');
        title.setAttribute('data-list-highlight-target', '');
        title.getBoundingClientRect = () =>
            ({ top: 53, left: 4, width: 42, height: 24, right: 46, bottom: 77 }) as DOMRect;
        row('b').append(title);
        row('c').getBoundingClientRect = () =>
            ({ top: 82, left: 0, width: 100, height: 30, right: 100, bottom: 112 }) as DOMRect;
        title.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 55 }));
        list().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 81 }));

        expect(plate()).toEqual({ shown: true, top: '53px' });

        list().dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 45 }));

        expect(plate().shown).toBe(false);
    });

    it('gives the plate back to the row a key chose once the scroll that key caused is over', async () => {
        focusByKeyboard('b');
        list().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        await frame();

        expect(plate()).toEqual({ shown: true, top: '50px' });

        // Scrolling a row into view fires `scroll`, which hides the plate while the rows move.
        list().dispatchEvent(new Event('scroll'));

        expect(plate().shown).toBe(false);

        await idle();

        expect(plate()).toEqual({ shown: true, top: '50px' });
    });

    it('gives the plate to the row under a pointer that moved during the scroll, not to the key', async () => {
        const original = document.elementFromPoint;

        document.elementFromPoint = () => row('c');

        try {
            focusByKeyboard('b');
            list().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
            await frame();
            list().dispatchEvent(new Event('scroll'));
            // The pointer event is ignored while the list scrolls, but it still says the pointer took over.
            row('a').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 95 }));

            await idle();

            expect(plate()).toEqual({ shown: true, top: '90px' });
        } finally {
            document.elementFromPoint = original;
        }
    });

    it('draws no plate under a pointer on a label row, and none is left from the row it came from', async () => {
        row('b').setAttribute('data-plateless', '');
        row('a').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 15 }));

        expect(plate()).toEqual({ shown: true, top: '10px' });

        row('b').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 55 }));

        expect(plate().shown).toBe(false);

        row('c').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 95 }));

        expect(plate()).toEqual({ shown: true, top: '90px' });
    });

    it('still draws the plate on a label row the keyboard focus reached', async () => {
        row('b').setAttribute('data-plateless', '');
        focusByKeyboard('b');
        await frame();

        expect(plate()).toEqual({ shown: true, top: '50px' });
    });

    it('moves the shared plate onto a compact title inside the next row', () => {
        const title = document.createElement('span');
        title.setAttribute('data-list-highlight-target', '');
        title.getBoundingClientRect = () => ({ top: 55, left: 4, width: 42, height: 20 }) as DOMRect;
        row('b').append(title);
        row('a').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 10, clientY: 15 }));
        title.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 10, clientY: 60 }));

        expect({
            ...plate(),
            left: list().style.getPropertyValue('--clowdy-listbox-highlight-left'),
            width: list().style.getPropertyValue('--clowdy-listbox-highlight-width'),
        }).toEqual({ shown: true, top: '55px', left: '4px', width: '42px' });
    });

    it('shows no plate for a selected row, which has its own fill', async () => {
        focusByKeyboard('a');
        await frame();

        expect(plate().shown).toBe(true);

        row('b').setAttribute('data-selected', '');
        focusByKeyboard('b');
        await frame();

        expect(plate().shown).toBe(false);
    });

    it('tracks hover inside a child-window portal using the portal document and realm constructors', async () => {
        const popup = new HappyWindow();
        const portalHost = popup.document.createElement('div');

        popup.document.body.append(portalHost);

        function PortalRows() {
            const ref = useRef<HTMLDivElement>(null);

            useListHoverHighlight(ref, true, '[data-row]');

            return createPortal(
                <div ref={ref}>
                    <div id="portal-a" data-row>
                        a
                    </div>
                </div>,
                portalHost
            );
        }

        const portalContainer = document.createElement('div');
        const portalRoot = createRoot(portalContainer);

        try {
            await act(async () => portalRoot.render(<PortalRows />));

            const portalRow = popup.document.getElementById('portal-a')!;
            const portalList = portalHost.firstElementChild as HTMLElement;

            portalRow.getBoundingClientRect = () =>
                ({ top: 24, left: 0, width: 100, height: 30, right: 100, bottom: 54 }) as DOMRect;
            popup.document.elementFromPoint = () => portalRow;

            portalList.dispatchEvent(new popup.PointerEvent('pointerenter', { clientX: 5, clientY: 30 }));
            expect(portalList.style.getPropertyValue('--clowdy-listbox-highlight-opacity')).toBe('1');
            expect(portalList.style.getPropertyValue('--clowdy-listbox-highlight-top')).toBe('24px');

            portalList.dispatchEvent(new popup.PointerEvent('pointerleave', { relatedTarget: portalHost }));
            expect(portalList.style.getPropertyValue('--clowdy-listbox-highlight-opacity')).toBe('0');
        } finally {
            act(() => portalRoot.unmount());
            portalContainer.remove();
            await popup.happyDOM.close();
        }
    });

    it('hides the plate when the currently highlighted row is removed from the DOM', async () => {
        row('b').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 5, clientY: 55 }));
        expect(plate()).toEqual({ shown: true, top: '50px' });

        row('b').remove();
        await Promise.resolve();

        expect(plate().shown).toBe(false);
    });

    it('subtracts the list border so the highlight plate aligns with the padding box', () => {
        list().getBoundingClientRect = () =>
            ({ top: 100, left: 20, width: 200, height: 150, right: 220, bottom: 250 }) as DOMRect;
        Object.defineProperty(list(), 'clientTop', { configurable: true, value: 1 });
        Object.defineProperty(list(), 'clientLeft', { configurable: true, value: 1 });
        row('a').getBoundingClientRect = () =>
            ({ top: 105, left: 25, width: 190, height: 30, right: 215, bottom: 135 }) as DOMRect;

        row('a').dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 30, clientY: 115 }));

        expect(list().style.getPropertyValue('--clowdy-listbox-highlight-top')).toBe('4px');
        expect(list().style.getPropertyValue('--clowdy-listbox-highlight-left')).toBe('4px');
    });
});
