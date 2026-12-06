// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AddTab, Tab, TabStrip } from './TabStrip';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    // happy-dom has no layout: the scroll into view is only observed.
    Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const closeButton = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

describe('Tab with overlayClose', () => {
    it('marks the tab, so its close button takes no room, and keeps the close button reachable by name', () => {
        const onClose = vi.fn();

        act(() =>
            root.render(
                <TabStrip>
                    <Tab label="one" overlayClose closeLabel="Close one" onSelect={() => undefined} onClose={onClose} />
                    <Tab label="two" closeLabel="Close two" onSelect={() => undefined} onClose={() => undefined} />
                </TabStrip>
            )
        );

        const marked = [...host.querySelectorAll('[data-overlay-close]')];

        expect(marked).toHaveLength(1);
        expect(marked[0].contains(closeButton('Close one'))).toBe(true);

        act(() => closeButton('Close one').click());

        expect(onClose).toHaveBeenCalledOnce();
    });
});

describe('Tab fade under the close button', () => {
    const tabOf = (name: string) => host.querySelector(`[aria-label="${name}"]`)!.closest('[data-overlay-close]')!;
    // happy-dom has no layout: the label ends at `labelEnd` in a tab that ends at 200, and is cut short when it is wider than its box.
    const sizes = (scroll: number, client: number, labelEnd: number) => {
        Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => scroll });
        Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => client });
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            const right = this.hasAttribute('data-tab-label') ? labelEnd : 200;

            return { left: 0, top: 0, right, bottom: 0, width: right, height: 0, x: 0, y: 0, toJSON: () => ({}) };
        });
    };

    afterEach(() => {
        vi.restoreAllMocks();
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollWidth');
        Reflect.deleteProperty(HTMLElement.prototype, 'clientWidth');
    });

    it('fades a label that is cut short, and leaves one that fits whole', () => {
        const render = () =>
            act(() =>
                root.render(
                    <TabStrip>
                        <Tab
                            label="a long title"
                            overlayClose
                            closeLabel="Close it"
                            onSelect={vi.fn()}
                            onClose={vi.fn()}
                        />
                    </TabStrip>
                )
            );

        sizes(100, 100, 100);
        render();
        expect(tabOf('Close it').hasAttribute('data-fade')).toBe(false);

        // It stops short of the place of the button, but only just over it: it is still covered.
        act(() => root.unmount());
        root = createRoot(host);
        sizes(100, 100, 190);
        render();
        expect(tabOf('Close it').hasAttribute('data-fade')).toBe(true);

        act(() => root.unmount());
        root = createRoot(host);
        sizes(220, 100, 100);
        render();
        expect(tabOf('Close it').hasAttribute('data-fade')).toBe(true);
    });
});

describe('TabStrip', () => {
    it('lists the tabs under a named tab list, with the end after it', () => {
        act(() =>
            root.render(
                <TabStrip aria-label="Terminals" end={<button type="button">Add</button>}>
                    <Tab label="one" closeLabel="Close one" onSelect={() => undefined} onClose={() => undefined} />
                    <Tab
                        label="two"
                        active
                        closeLabel="Close two"
                        onSelect={() => undefined}
                        onClose={() => undefined}
                    />
                </TabStrip>
            )
        );

        const list = host.querySelector('[role="tablist"]')!;

        expect(list.getAttribute('aria-label')).toBe('Terminals');
        expect(tabs().map(tab => tab.textContent)).toEqual(['one', 'two']);
        expect(tabs().map(tab => tab.getAttribute('aria-selected'))).toEqual(['false', 'true']);
        expect(list.contains(host.querySelector('[aria-label="Close one"]'))).toBe(true);
        expect(list.contains([...host.querySelectorAll('button')].find(button => button.textContent === 'Add')!)).toBe(
            false
        );
    });

    it('selects with the name and closes with the cross or the middle button', () => {
        const onSelect = vi.fn();
        const onClose = vi.fn();

        act(() =>
            root.render(
                <TabStrip>
                    <Tab
                        label="one"
                        icon={<i data-icon />}
                        closeLabel="Close one"
                        onSelect={onSelect}
                        onClose={onClose}
                    />
                </TabStrip>
            )
        );

        expect(tabs()[0].querySelector('[data-icon]')).not.toBeNull();

        act(() => tabs()[0].click());
        expect(onSelect).toHaveBeenCalledTimes(1);
        expect(onClose).not.toHaveBeenCalled();

        const tab = tabs()[0].parentElement!;
        const down = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 1 });

        act(() => void tab.dispatchEvent(down));
        // The middle button must not start the browser's autoscroll.
        expect(down.defaultPrevented).toBe(true);

        act(() => void tab.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 })));
        expect(onClose).toHaveBeenCalledTimes(1);

        act(() => void tab.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 2 })));
        expect(onClose).toHaveBeenCalledTimes(1);

        act(() => {
            const cross = closeButton('Close one');

            cross.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            cross.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            cross.click();
        });
        expect(onClose).toHaveBeenCalledTimes(2);
    });

    it('shows the path after two seconds over a file tab', async () => {
        act(() =>
            root.render(
                <TabStrip>
                    <Tab
                        label="file.ts"
                        tooltip="/project/src/file.ts"
                        closeLabel="Close file.ts"
                        onSelect={() => undefined}
                        onClose={() => undefined}
                    />
                </TabStrip>
            )
        );

        const pointer = { bubbles: true, pointerType: 'mouse', isPrimary: true };
        act(() => {
            document.dispatchEvent(new PointerEvent('pointermove', pointer));
            tabs()[0].dispatchEvent(new PointerEvent('pointerover', pointer));
        });
        await act(async () => void (await new Promise(resolve => setTimeout(resolve, 1800))));
        expect(document.querySelector('[role="tooltip"]')).toBeNull();
        await act(async () => void (await new Promise(resolve => setTimeout(resolve, 350))));
        expect(document.querySelector('[role="tooltip"]')?.textContent).toBe('/project/src/file.ts');
    });

    it('marks a tab that is chosen, unsaved or gone, and scrolls the chosen one into view', () => {
        const scroll = Element.prototype.scrollIntoView as ReturnType<typeof vi.fn>;
        const noop = () => undefined;
        const strip = (active: boolean) => (
            <TabStrip>
                <Tab label="one" active={active} dirty deleted closeLabel="Close one" onSelect={noop} onClose={noop} />
            </TabStrip>
        );

        act(() => root.render(strip(false)));

        const tab = tabs()[0].parentElement!;

        expect(tab.hasAttribute('data-active')).toBe(false);
        expect(tab.hasAttribute('data-dirty')).toBe(true);
        expect(tab.hasAttribute('data-deleted')).toBe(true);
        expect(scroll).not.toHaveBeenCalled();

        act(() => root.render(strip(true)));
        expect(tab.hasAttribute('data-active')).toBe(true);
        expect(scroll).toHaveBeenCalledTimes(1);
    });
});

describe('AddTab', () => {
    const add = () => host.querySelector<HTMLButtonElement>('button[aria-label="New tab"]')!;

    it('is a button named by its label, pressed while it stands for the tab that is showing', () => {
        const onPress = vi.fn();

        act(() => root.render(<TabStrip afterTabs={<AddTab label="New tab" onPress={onPress} />}>{[]}</TabStrip>));
        expect([add().getAttribute('aria-pressed'), add().textContent, add().hasAttribute('data-labelled')]).toEqual([
            'false',
            '',
            false,
        ]);

        act(() => add().click());
        expect(onPress).toHaveBeenCalledOnce();

        act(() =>
            root.render(<TabStrip afterTabs={<AddTab label="New tab" active onPress={onPress} />}>{[]}</TabStrip>)
        );
        expect([add().getAttribute('aria-pressed'), add().hasAttribute('data-active')]).toEqual(['true', true]);
    });

    it('writes its label after the plus when it is asked to', () => {
        act(() =>
            root.render(
                <TabStrip afterTabs={<AddTab label="New tab" showLabel onPress={() => undefined} />}>{[]}</TabStrip>
            )
        );

        expect([add().textContent, add().hasAttribute('data-labelled')]).toEqual(['New tab', true]);
    });
});
