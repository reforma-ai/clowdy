// @vitest-environment happy-dom
import { backLayerCount } from '@clowdy/lib/backLayers';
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

describe('Modal backdrop defaults', () => {
    it('dims the background for a standalone window and omits a second backdrop when nested over another modal', async () => {
        const standalone = Modal.create({ name: 'install', component: <p>Install</p>, animate: false });
        await settle();

        expect({
            shadow: standalone.currentOptions.shadow,
            overlay: standalone.currentOptions.overlay,
            isModal: standalone.isModal,
        }).toEqual({ shadow: true, overlay: true, isModal: true });

        const nested = Modal.create({
            name: 'nested',
            component: <p>Nested</p>,
            animate: false,
            closeOnTargetLost: false,
        });
        await settle();

        expect({
            fromModal: nested.currentOptions.fromModal,
            shadow: nested.currentOptions.shadow,
            overlay: nested.currentOptions.overlay,
            isModal: nested.isModal,
            parentDisabled: standalone.disabled,
        }).toEqual({
            fromModal: standalone,
            shadow: false,
            overlay: false,
            isModal: false,
            parentDisabled: true,
        });
    });

    it('leaves explicit shadow: false, overlay: false, and target-anchored windows without a dimmed backdrop', async () => {
        const anchor = document.createElement('button');
        document.body.append(anchor);

        const float = Modal.create({ name: 'float', component: <p>Float</p>, animate: false, shadow: false });
        const noOverlay = Modal.create({
            name: 'no-overlay',
            component: <p>No overlay</p>,
            animate: false,
            fromModal: null,
            overlay: false,
        });
        const transparent = Modal.create({
            name: 'transparent',
            component: <p>Transparent</p>,
            animate: false,
            fromModal: null,
            overlay: true,
            shadow: false,
        });
        const anchored = Modal.create({
            name: 'anchored',
            component: <p>Anchored</p>,
            animate: false,
            fromModal: null,
            target: anchor,
            closeOnTargetLost: false,
        });
        await settle();

        expect([float.currentOptions.shadow, float.currentOptions.overlay, float.isModal]).toEqual([
            false,
            false,
            false,
        ]);
        expect([noOverlay.currentOptions.shadow, noOverlay.currentOptions.overlay, noOverlay.isModal]).toEqual([
            false,
            false,
            false,
        ]);
        expect([transparent.currentOptions.shadow, transparent.currentOptions.overlay, transparent.isModal]).toEqual([
            false,
            true,
            true,
        ]);
        expect([anchored.currentOptions.shadow, anchored.currentOptions.overlay, anchored.isModal]).toEqual([
            false,
            false,
            false,
        ]);
    });

    it('clears the generated backdrop, back layer, and body scroll lock when updateOptions disables shadow or overlay', async () => {
        const modal = Modal.create({ name: 'dynamic', component: <p>Dynamic</p>, animate: false });
        await settle();

        expect([modal.currentOptions.shadow, modal.currentOptions.overlay, modal.isModal]).toEqual([true, true, true]);
        expect(backLayerCount()).toBe(1);
        expect(document.body.classList.contains('overflow')).toBe(true);

        modal.updateOptions({ shadow: false });
        expect([modal.currentOptions.shadow, modal.currentOptions.overlay, modal.isModal]).toEqual([
            false,
            false,
            false,
        ]);
        expect(backLayerCount()).toBe(0);
        expect(document.body.classList.contains('overflow')).toBe(false);

        modal.updateOptions({ shadow: undefined });
        expect([modal.currentOptions.shadow, modal.currentOptions.overlay, modal.isModal]).toEqual([true, true, true]);
        expect(backLayerCount()).toBe(1);
        expect(document.body.classList.contains('overflow')).toBe(true);

        modal.updateOptions({ overlay: false });
        expect([modal.currentOptions.shadow, modal.currentOptions.overlay, modal.isModal]).toEqual([
            false,
            false,
            false,
        ]);
        expect(backLayerCount()).toBe(0);
        expect(document.body.classList.contains('overflow')).toBe(false);

        modal.updateOptions({ overlay: true, shadow: false });
        expect([modal.currentOptions.shadow, modal.currentOptions.overlay, modal.isModal]).toEqual([false, true, true]);
        expect(backLayerCount()).toBe(1);
        expect(document.body.classList.contains('overflow')).toBe(true);
    });

    it('drops the old parent when reused for an outside target and disables a new explicit parent', async () => {
        const firstParent = Modal.create({ name: 'first', type: 'overlay', component: <p>First</p>, animate: false });
        const secondParent = Modal.create({
            name: 'second',
            type: 'overlay',
            component: <p>Second</p>,
            animate: false,
        });
        await settle();

        const child = Modal.create({
            name: 'retarget',
            fromModal: firstParent,
            component: <p>Step 1</p>,
            animate: false,
            closeOnTargetLost: false,
        });
        await settle();
        expect([firstParent.disabled, secondParent.disabled]).toEqual([true, false]);

        Modal.create({
            name: 'retarget',
            fromModal: secondParent,
            component: <p>Step 2</p>,
            animate: false,
            closeOnTargetLost: false,
        });
        await settle();
        expect([child.currentOptions.fromModal, firstParent.disabled, secondParent.disabled]).toEqual([
            secondParent,
            false,
            true,
        ]);

        const outside = document.createElement('button');
        document.body.append(outside);
        Modal.create({
            name: 'retarget',
            target: outside,
            component: <p>Anchored outside</p>,
            animate: false,
            closeOnTargetLost: false,
        });
        await settle();
        expect([
            child.currentOptions.fromModal,
            child.currentOptions.shadow,
            child.currentOptions.overlay,
            secondParent.disabled,
        ]).toEqual([null, false, false, false]);
    });

    it('preserves fromModal and parent re-enabling when reusing a named nested modal', async () => {
        const parent = Modal.create({ name: 'settings', type: 'overlay', component: <p>Settings</p>, animate: false });
        await settle();

        const child = Modal.create({
            name: 'operation',
            component: <p>Step 1</p>,
            animate: false,
            closeOnTargetLost: false,
        });
        await settle();
        expect(parent.disabled).toBe(true);

        const reused = Modal.create({
            name: 'operation',
            component: <p>Step 2</p>,
            animate: false,
            closeOnTargetLost: false,
        });
        await settle();

        expect(reused).toBe(child);
        expect({
            fromModal: reused.currentOptions.fromModal,
            shadow: reused.currentOptions.shadow,
            overlay: reused.currentOptions.overlay,
            isModal: reused.isModal,
            parentDisabled: parent.disabled,
        }).toEqual({
            fromModal: parent,
            shadow: false,
            overlay: false,
            isModal: false,
            parentDisabled: true,
        });

        await act(async () => reused.cancel());
        await settle();

        expect(parent.disabled).toBe(false);
    });

    it('updates parent disabled state on updateOptions and keeps body scroll lock until the last backdrop closes', async () => {
        const first = Modal.create({ name: 'first', component: <p>First</p>, animate: false });
        const second = Modal.create({ name: 'second', fromModal: null, component: <p>Second</p>, animate: false });
        await settle();

        expect(document.body.classList.contains('overflow')).toBe(true);

        second.updateOptions({ fromModal: first });
        expect(first.disabled).toBe(true);
        second.updateOptions({ fromModal: null });
        expect(first.disabled).toBe(false);

        second.hide();
        expect(document.body.classList.contains('overflow')).toBe(true);
        first.hide();
        expect(document.body.classList.contains('overflow')).toBe(false);
        first.show();
        expect(document.body.classList.contains('overflow')).toBe(true);
        second.show();

        await act(async () => second.cancel());
        await settle();
        expect(document.body.classList.contains('overflow')).toBe(true);

        await act(async () => first.cancel());
        await settle();
        expect(document.body.classList.contains('overflow')).toBe(false);
    });
});
