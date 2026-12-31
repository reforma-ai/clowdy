// @vitest-environment happy-dom
import { act, type ComponentProps, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SplitView, type SplitViewColumn } from './SplitView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// happy-dom has no layout: the view builds its columns once its box has a width, which it is told.
let boxWidth = 900;
vi.mock('./useBoxWidth', () => ({ useBoxWidth: () => [() => undefined, boxWidth] }));

let container: HTMLDivElement;
let root: Root;
const screenListeners = new Set<() => void>();
let phone = false;

const setPhone = (value: boolean) =>
    act(async () => {
        phone = value;
        for (const listener of screenListeners) listener();
    });

const onOpen = vi.fn();
const onFront = vi.fn();

function Host({ open: initialOpen = true, ...props }: { open?: boolean } & Partial<ComponentProps<typeof SplitView>>) {
    const [open, setOpen] = useState(initialOpen);
    const [front, setFront] = useState<SplitViewColumn>('main');

    return (
        <SplitView
            main={actions => (
                <section aria-label="Text">
                    <input aria-label="Draft" />
                    {actions}
                </section>
            )}
            sidebar={actions => (
                <aside aria-label="Tree">
                    <input aria-label="Filter" />
                    {actions}
                </aside>
            )}
            toggle={{ label: 'Files', icon: 'F', show: 'Show files', hide: 'Hide files' }}
            end={<button type="button">Close</button>}
            mainMinWidth={350}
            resizeLabel="Resize"
            sidebarOpen={open}
            sidebarWidth={240}
            onSidebarToggle={() => {
                onOpen(!open);
                setOpen(!open);
            }}
            front={front}
            onFrontChange={next => {
                onFront(next);
                setFront(next);
            }}
            {...props}
        />
    );
}

const draw = (props: ComponentProps<typeof Host> = {}) => act(async () => root.render(<Host {...props} />));
const wait = (ms: number) => act(async () => new Promise(resolve => setTimeout(resolve, ms)));
const get = (label: string) => container.querySelector<HTMLElement>(`[aria-label="${label}"]`);
/** The column with this name is on show: drawn, and not the one behind. */
const isShown = (label: string) => get(label) !== null && get(label)!.closest('[inert]') === null;
const toggles = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Files"]')];
const press = (target: HTMLElement, pointerType = 'mouse') =>
    act(async () => {
        const init = { bubbles: true, pointerType, button: 0, isPrimary: true };

        target.dispatchEvent(new PointerEvent('pointerdown', init));
        target.dispatchEvent(new PointerEvent('pointerup', init));
        target.click();
    });
const hover = (target: Element, type: 'pointerover' | 'pointerout', pointerType = 'mouse') =>
    act(async () => void target.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType })));

beforeEach(() => {
    phone = false;
    boxWidth = 900;
    vi.stubGlobal('matchMedia', () => ({
        get matches() {
            return phone;
        },
        addEventListener: (_: string, listener: () => void) => screenListeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => screenListeners.delete(listener),
    }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    onOpen.mockClear();
    onFront.mockClear();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

describe('where both columns fit', () => {
    it('shows both columns on a wide touch screen', async () => {
        await setPhone(true);
        await draw();

        expect(isShown('Text')).toBe(true);
        expect(isShown('Tree')).toBe(true);
    });

    it('shows them side by side on an edge to drag, with the actions in the sidebar', async () => {
        await draw();

        expect(isShown('Text')).toBe(true);
        expect(isShown('Tree')).toBe(true);
        expect(container.querySelector('[role="separator"][aria-label="Resize"]')).not.toBeNull();
        expect(toggles()).toHaveLength(1);
        expect(get('Tree')!.contains(toggles()[0]!)).toBe(true);
        expect(get('Tree')!.textContent).toContain('Close');
        expect(get('Text')!.textContent).not.toContain('Close');
    });

    it('hides the sidebar on a press of the toggle, which moves with the host action to the main column', async () => {
        await draw();
        await press(toggles()[0]!);

        expect(onOpen).toHaveBeenCalledExactlyOnceWith(false);
        expect(onFront).not.toHaveBeenCalled();
        expect(get('Tree')).toBeNull();
        expect(container.querySelector('[role="separator"]')).toBeNull();
        expect(get('Text')!.contains(toggles()[0]!)).toBe(true);
        expect(toggles()[0]!.getAttribute('aria-pressed')).toBe('false');
        expect(get('Text')!.textContent).toContain('Close');
    });

    it('moves the focus to the toggle that takes the place of the one pressed from the keyboard', async () => {
        await draw();
        const pressed = toggles()[0]!;

        await act(async () => {
            pressed.focus();
            pressed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
            pressed.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }));
        });
        await wait(40);

        expect(toggles()[0]).not.toBe(pressed);
        expect(document.activeElement).toBe(toggles()[0]);
    });

    it('previews the hidden sidebar while the mouse is over the toggle, without actions and an edge', async () => {
        await draw({ open: false });
        await hover(toggles()[0]!, 'pointerover');

        expect(isShown('Tree')).toBe(true);
        expect(get('Tree')!.querySelector('button')).toBeNull();
        expect(container.querySelector('[role="separator"]')).toBeNull();
        expect(onOpen).not.toHaveBeenCalled();

        await hover(toggles()[0]!, 'pointerout');
        await wait(220);

        expect(get('Tree')).toBeNull();
    });

    it('keeps the preview while a menu is open or a field in it is typed in, and lets Escape close it', async () => {
        await draw({ open: false });
        await hover(toggles()[0]!, 'pointerover');

        const overlay = document.createElement('div');

        overlay.dataset.modalWindow = '';
        document.body.append(overlay);
        await hover(toggles()[0]!, 'pointerout');
        await wait(220);
        expect(get('Tree')).not.toBeNull();

        overlay.remove();
        get('Filter')!.focus();
        await hover(toggles()[0]!, 'pointerout');
        await wait(220);
        expect(get('Tree')).not.toBeNull();

        await act(
            async () =>
                void get('Filter')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        );
        expect(get('Tree')).toBeNull();
    });

    it('has no toggle when the host gives no way to hide the sidebar', async () => {
        await draw({ onSidebarToggle: undefined });

        expect(toggles()).toHaveLength(0);
    });
});

describe('on a phone', () => {
    beforeEach(() => {
        phone = true;
        boxWidth = 400;
    });

    it('shows one column, whatever is remembered for both, with no edge to drag', async () => {
        await draw({ open: true });

        expect(isShown('Text')).toBe(true);
        expect(isShown('Tree')).toBe(false);
        expect(container.querySelector('[role="separator"]')).toBeNull();
        expect(toggles()).toHaveLength(1);
        expect(get('Text')!.contains(toggles()[0]!)).toBe(true);
    });

    it('goes to the other column and back on the toggle, and leaves what is remembered for both alone', async () => {
        await draw();
        await press(toggles()[0]!, 'touch');

        expect(isShown('Text')).toBe(false);
        expect(isShown('Tree')).toBe(true);
        expect(toggles()).toHaveLength(1);
        expect(get('Tree')!.contains(toggles()[0]!)).toBe(true);
        expect(get('Tree')!.textContent).toContain('Close');

        await press(toggles()[0]!, 'touch');

        expect(isShown('Text')).toBe(true);
        expect(isShown('Tree')).toBe(false);
        expect(onFront.mock.calls).toEqual([['sidebar'], ['main']]);
        expect(onOpen).not.toHaveBeenCalled();
    });

    it('keeps the column behind built, with what is typed in it', async () => {
        await draw();
        const draft = get('Draft');

        await press(toggles()[0]!, 'touch');
        await press(toggles()[0]!, 'touch');

        expect(get('Draft')).toBe(draft);
    });

    it('has no preview on hover', async () => {
        await draw();
        await hover(toggles()[0]!, 'pointerover');

        expect(isShown('Tree')).toBe(false);
    });

    it('has no toggle when there is nowhere to go', async () => {
        await draw({ onFrontChange: undefined });

        expect(toggles()).toHaveLength(0);
        expect(get('Text')!.textContent).toContain('Close');
    });

    it('goes back to the remembered layout when the screen grows', async () => {
        await draw({ open: false });
        boxWidth = 900;
        await setPhone(false);

        expect(isShown('Text')).toBe(true);
        expect(get('Tree')).toBeNull();
    });
});

describe('in a narrow container on a wide screen', () => {
    it('stacks below the combined minimum and preserves drafts when both columns fit again', async () => {
        await draw({ sidebarMinWidth: 240 });
        const draft = get('Draft') as HTMLInputElement;
        const filter = get('Filter') as HTMLInputElement;
        draft.value = 'Draft in progress';
        filter.value = 'src';

        boxWidth = 589;
        await draw({ sidebarMinWidth: 240 });
        expect([isShown('Text'), isShown('Tree')]).toEqual([true, false]);
        expect(container.querySelector('[role="separator"]')).toBeNull();
        await press(toggles()[0]!, 'touch');
        expect([isShown('Text'), isShown('Tree')]).toEqual([false, true]);

        boxWidth = 590;
        await draw({ sidebarMinWidth: 240 });
        expect([isShown('Text'), isShown('Tree')]).toEqual([true, true]);
        expect(container.querySelector('[role="separator"]')).not.toBeNull();
        expect([get('Draft'), get('Filter')]).toEqual([draft, filter]);
        expect([draft.value, filter.value]).toEqual(['Draft in progress', 'src']);
        expect(onOpen).not.toHaveBeenCalled();
    });
});
