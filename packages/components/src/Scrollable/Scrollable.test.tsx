// @vitest-environment happy-dom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Scrollable } from './Scrollable';
import styles from './Scrollable.module.css';
import { useScrollable } from './scrollable-context';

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

function ResumeFollowing() {
    const { stickToBottom } = useScrollable();
    return <button onClick={() => stickToBottom?.scrollToBottom({ animation: 'instant' })}>Follow</button>;
}

/** happy-dom has no layout: model a 100px viewport with 500px of content. */
function measureScrollport(element: HTMLDivElement | null) {
    if (!element) return;
    Object.defineProperties(element, {
        clientHeight: { configurable: true, value: 100 },
        scrollHeight: { configurable: true, value: 500 },
    });
}

describe('Scrollable', () => {
    it('starts following when stick-to-bottom is configured after mounting', async () => {
        const scroll = createRef<HTMLDivElement>();
        const attach = (element: HTMLDivElement | null) => {
            scroll.current = element;
            measureScrollport(element);
        };
        const draw = (stickToBottom: boolean) =>
            act(async () =>
                root.render(
                    <Scrollable containerRef={attach} stickToBottom={stickToBottom}>
                        <ResumeFollowing />
                    </Scrollable>
                )
            );
        await draw(false);
        await draw(true);
        await act(async () => container.querySelector('button')!.click());
        expect(scroll.current?.scrollTop).toBe(500);
    });

    it('can resume a configured scrollport that starts paused', async () => {
        const scroll = createRef<HTMLDivElement>();
        const attach = (element: HTMLDivElement | null) => {
            scroll.current = element;
            measureScrollport(element);
        };
        await act(async () =>
            root.render(
                <Scrollable containerRef={attach} stickToBottom={{ enabled: false }}>
                    <ResumeFollowing />
                </Scrollable>
            )
        );
        await act(async () => container.querySelector('button')!.click());
        expect(scroll.current?.scrollTop).toBe(500);
    });

    it('reports scroll edges when the initial viewport is measured', async () => {
        await act(async () => root.render(<Scrollable containerRef={measureScrollport} />));
        const viewport = container.firstElementChild;
        expect([
            viewport?.getAttribute('data-scroll-v-start'),
            viewport?.getAttribute('data-scroll-v-end'),
            viewport?.getAttribute('data-scroll-show-v'),
        ]).toEqual(['true', 'false', 'true']);
    });

    it('draws a thumb, and leaves it out when scrollbar is off', async () => {
        await act(async () =>
            root.render(
                <Scrollable>
                    <div>Notes</div>
                </Scrollable>
            )
        );

        const withThumb = container.firstElementChild;

        expect(withThumb?.childElementCount).toBe(2);

        await act(async () =>
            root.render(
                <Scrollable scrollbar={false}>
                    <div>Notes</div>
                </Scrollable>
            )
        );

        expect(container.firstElementChild?.childElementCount).toBe(1);
        expect(container.textContent).toContain('Notes');
    });

    it('shows the scrollbar on mouse hover and ignores touch pointer events', async () => {
        await act(async () =>
            root.render(
                <Scrollable containerRef={measureScrollport}>
                    <div>Notes</div>
                </Scrollable>
            )
        );

        const viewport = container.firstElementChild as HTMLDivElement;
        const thumb = viewport.children[1] as HTMLDivElement;

        await act(async () => {
            viewport.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'touch' }));
        });
        expect(viewport.classList.contains(styles.hover)).toBe(false);

        await act(async () => {
            thumb.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }));
        });
        expect(viewport.classList.contains(styles.inDrag)).toBe(false);

        await act(async () => {
            viewport.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' }));
        });
        expect(viewport.classList.contains(styles.hover)).toBe(true);

        await act(async () => {
            viewport.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'touch' }));
        });
        expect(viewport.classList.contains(styles.hover)).toBe(true);

        await act(async () => {
            viewport.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' }));
        });
        expect(viewport.classList.contains(styles.hover)).toBe(false);

        await act(async () => {
            thumb.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', screenY: 10 }));
        });
        expect(viewport.classList.contains(styles.inDrag)).toBe(true);

        await act(async () => {
            document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', screenY: 20 }));
        });
        expect(viewport.classList.contains(styles.inDrag)).toBe(false);
    });
});
