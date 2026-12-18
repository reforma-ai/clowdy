// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToastRegion, toast } from '../Toast';
import { Tooltip } from '../Tooltip';
import Modal from './Modal';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let opener: HTMLButtonElement;

/** The modal draws on the next animation frame and its content mounts a little later. */
async function settle(ms = 60) {
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, ms));
    });
}

function open(component: React.ReactNode) {
    return Modal.create({ component, animate: false, closeOnEscape: true, clickOut: false, type: 'overlay' });
}

beforeEach(() => {
    opener = document.createElement('button');
    opener.textContent = 'Open';
    document.body.append(opener);
    opener.focus();
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);

    document.body.innerHTML = '';
});

describe('Modal focus', () => {
    it('hands focus back to the element that had it when the content focuses itself first', async () => {
        const modal = open(
            // biome-ignore lint/a11y/noAutofocus: the test is about content that takes the focus itself
            <button id="confirm" autoFocus>
                Confirm
            </button>
        );

        await settle();

        expect(document.activeElement?.id).toBe('confirm');

        await act(async () => modal.cancel());
        await settle();

        expect(document.activeElement).toBe(opener);
    });

    it('hands focus back when nothing inside takes it', async () => {
        const modal = open(<p>Nothing to focus</p>);

        await settle();

        expect(document.activeElement).not.toBe(opener);

        await act(async () => modal.cancel());
        await settle();

        expect(document.activeElement).toBe(opener);
    });

    it('does not restore focus when asked not to', async () => {
        const modal = open(
            // biome-ignore lint/a11y/noAutofocus: the test is about content that takes the focus itself
            <button id="confirm" autoFocus>
                Confirm
            </button>
        );

        await settle();
        await act(async () => modal.cancel({ restoreFocus: false }));
        await settle();

        expect(document.activeElement).not.toBe(opener);
    });
});

describe('Modal pointer dismissal', () => {
    async function click(target: HTMLElement) {
        await act(async () => {
            const init = { button: 0, pointerType: 'mouse', bubbles: true, cancelable: true };
            target.dispatchEvent(new PointerEvent('pointerdown', init));
            target.dispatchEvent(new PointerEvent('pointerup', init));
            target.click();
        });
        await settle(150);
    }

    it('closes the toast without closing the dialog beneath it', async () => {
        const modal = Modal.create({ component: <p>Settings</p>, animate: false, clickOut: true, type: 'overlay' });
        const host = document.createElement('div');
        document.body.append(host);
        const root = createRoot(host);
        let toastKey = '';
        try {
            await act(async () => {
                root.render(<ToastRegion />);
                toastKey = toast.info({ title: 'Settings saved', timeout: 0 });
            });
            await settle();
            await click(document.querySelector<HTMLButtonElement>('[data-toast] button[aria-label="Close"]')!);

            expect(document.querySelector('[data-toast]')).toBeNull();
            expect(modal.overlay.isConnected).toBe(true);

            await act(async () => {
                toastKey = toast.info({ title: 'Another notification', timeout: 0 });
            });
            await click(modal.overlay);
            expect(modal.overlay.isConnected).toBe(false);
            expect(document.querySelector('[data-toast]')).not.toBeNull();
        } finally {
            await act(async () => {
                toast.queue.close(toastKey);
                root.unmount();
            });
            host.remove();
        }
    });

    it('leaves a window open when clicking a portaled tooltip', async () => {
        const modal = Modal.create({
            component: (
                <Tooltip content="More information" isOpen>
                    <button type="button">Info</button>
                </Tooltip>
            ),
            clickOut: true,
            animate: false,
        });

        await settle();
        const tooltip = document.querySelector<HTMLElement>('[role="tooltip"]')!;
        expect(modal.overlay.contains(tooltip)).toBe(false);
        await click(tooltip);

        expect(modal.overlay.isConnected).toBe(true);
    });
});

describe('Modal stack while a sibling closes', () => {
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const names = () => Modal.opened.filter(modal => !modal.isClosing).map(modal => modal.name);

    function Content({ name, autoFocus = false }: { name: string; autoFocus?: boolean }) {
        return (
            <div>
                <input aria-label={`${name} field`} />
                {/* biome-ignore lint/a11y/noAutofocus: the test is about a dialog that focuses its button as it opens, as a confirmation does */}
                <button type="button" autoFocus={autoFocus}>
                    {name} button
                </button>
            </div>
        );
    }

    beforeEach(() => {
        // happy-dom has no layout, so every box is empty and a window anchored to another reads as lost. Give what is in the document a size.
        vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
            return this.isConnected ? new DOMRect(10, 10, 100, 100) : new DOMRect(0, 0, 0, 0);
        });
        vi.spyOn(Element.prototype, 'getClientRects').mockImplementation(function (this: Element) {
            return (this.isConnected ? [new DOMRect(10, 10, 100, 100)] : []) as unknown as DOMRectList;
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** `parent` is open, `sibling` was opened from it and is cancelled, and `child` is made while the sibling is still closing. */
    async function stack(kind: 'window' | 'overlay', instant: boolean) {
        const parent = Modal.create({ name: 'parent', component: <Content name="parent" />, animate: false });

        await act(async () => sleep(80));

        const sibling = Modal.create({ name: 'sibling', component: <Content name="sibling" />, animate: true });

        await act(async () => sleep(400));
        expect(sibling.options.fromModal).toBe(parent);

        sibling.cancel();

        const child = Modal.create({
            name: 'child',
            component: <Content name="child" autoFocus={instant} />,
            animate: !instant,
            type: kind,
            shadow: kind === 'overlay',
        });

        // The sibling's closing ends 150 ms in; an animated child finishes opening after 200 ms.
        await act(async () => sleep(700));

        return { parent, child };
    }

    function pressEscape() {
        (document.activeElement ?? document.body).dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        );
    }

    for (const kind of ['window', 'overlay'] as const) {
        for (const instant of [false, true]) {
            it(`keeps the focus and the keys in a ${instant ? 'instant' : 'animated'} ${kind} made while its sibling closes`, async () => {
                const { parent, child } = await stack(kind, instant);

                expect(names()).toEqual(['parent', 'child']);
                expect(child.overlay.contains(document.activeElement)).toBe(true);

                if (kind === 'window') {
                    // The window it opened from stays out of reach (Tab) while it is open.
                    expect(child.options.fromModal).toBe(parent);
                    expect(parent.disabled).toBe(true);
                    expect(parent.windowEl?.hasAttribute('data-tab-disabled')).toBe(true);
                }

                // Escape goes to what has the focus: it closes the dialog on top and leaves the window beneath.
                await act(async () => pressEscape());
                await act(async () => sleep(500));

                expect(names()).toEqual(['parent']);
                expect(parent.overlay.contains(document.activeElement)).toBe(true);
                expect(parent.disabled).toBe(false);
                expect(parent.windowEl?.hasAttribute('data-tab-disabled')).toBe(false);
            });
        }
    }

    it('hands the window back, enabled and focused, when its child closes and nothing else is open', async () => {
        const parent = Modal.create({ name: 'parent', component: <Content name="parent" />, animate: false });

        await act(async () => sleep(80));

        const child = Modal.create({ name: 'child', component: <Content name="child" />, animate: true });

        await act(async () => sleep(400));

        expect(parent.disabled).toBe(true);

        await act(async () => child.cancel());
        await act(async () => sleep(500));

        expect(names()).toEqual(['parent']);
        expect(parent.disabled).toBe(false);
        expect(parent.windowEl?.hasAttribute('data-tab-disabled')).toBe(false);
        expect(parent.overlay.contains(document.activeElement)).toBe(true);
    });
});
