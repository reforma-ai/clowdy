// @vitest-environment happy-dom
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { act } from 'react';
import { PopoverContext } from 'react-aria-components';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Dialog } from '../Modal';
import { Z_INDEX } from '../modals/layers';
import { Popover, type PopoverProps } from './Popover';

let root: Root;
let mediaMatches: Record<string, boolean> = {};

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    mediaMatches = {};
    const original = window.matchMedia.bind(window);
    vi.spyOn(window, 'matchMedia').mockImplementation(query => {
        if (!(query in mediaMatches)) return original(query);
        return {
            matches: mediaMatches[query],
            media: query,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
        } as unknown as MediaQueryList;
    });
    root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(() => {
    act(() => root.unmount());
    vi.restoreAllMocks();
    document.body.replaceChildren();
});

async function layerIn(zIndex?: number) {
    await act(async () =>
        root.render(
            <Dialog isOpen zIndex={zIndex} onOpenChange={() => undefined}>
                <Popover isOpen triggerRef={{ current: document.body }} className="under-test">
                    List
                </Popover>
            </Dialog>
        )
    );
    await act(async () => undefined);
    return document.querySelector<HTMLElement>('.under-test')!.style.getPropertyValue('--z-popover');
}

it('opens over a dialog that is above popovers', async () => {
    expect(Number(await layerIn(Z_INDEX.confirm))).toBeGreaterThan(Z_INDEX.confirm);
});

it('keeps its own layer over an ordinary dialog', async () => {
    expect(await layerIn()).toBe('');
});

describe('mobile and touch placement', () => {
    function makeTrigger(x: number, y: number, width = 0, height = 0) {
        const trigger = document.createElement('div');
        trigger.getBoundingClientRect = () => new DOMRect(x, y, width, height);
        document.body.appendChild(trigger);
        return trigger;
    }

    async function renderPopover(
        props: Partial<PopoverProps>,
        { trigger = makeTrigger(200, 400), context }: { trigger?: HTMLElement; context?: Record<string, unknown> } = {}
    ) {
        vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(400);
        vi.spyOn(document.documentElement, 'clientHeight', 'get').mockReturnValue(800);
        vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
            return this.classList.contains('under-test') ? 160 : 0;
        });
        vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
            return this.classList.contains('under-test') ? 120 : 0;
        });

        const node = (
            <Popover isOpen triggerRef={{ current: trigger }} className="under-test" {...props}>
                Menu
            </Popover>
        );
        await act(async () =>
            root.render(context ? <PopoverContext.Provider value={context}>{node}</PopoverContext.Provider> : node)
        );
        await act(async () => undefined);
        return document.querySelector<HTMLElement>('.under-test')!;
    }

    it('opens above and centered by default on a compact phone screen', async () => {
        mediaMatches = { [COMPACT_SCREEN_QUERY]: true, '(max-width: 767px)': true };

        const popover = await renderPopover({ placement: 'bottom start' });

        expect(popover.getAttribute('data-placement')).toBe('top');
        expect(popover.style.left).toBe('120px');
        expect(popover.style.bottom).not.toBe('');
        expect(popover.style.top).toBe('');
    });

    it('flips below while staying horizontally centered when there is no room above', async () => {
        mediaMatches = { [COMPACT_SCREEN_QUERY]: true, '(max-width: 767px)': true };

        const popover = await renderPopover({ placement: 'bottom start' }, { trigger: makeTrigger(200, 40) });

        expect(popover.getAttribute('data-placement')).toBe('bottom');
        expect(popover.style.left).toBe('120px');
        expect(popover.style.top).toBe('48px');
    });

    it('opens above and centered by default on a touch tablet with coarse pointer', async () => {
        mediaMatches = { [COMPACT_SCREEN_QUERY]: false, '(pointer: coarse)': true };

        const popover = await renderPopover({ placement: 'bottom end' });

        expect(popover.getAttribute('data-placement')).toBe('top');
        expect(popover.style.left).toBe('120px');
    });

    it('overrides submenu context placement to top on mobile even though SubmenuTrigger sets isNonModal', async () => {
        mediaMatches = { [COMPACT_SCREEN_QUERY]: true, '(max-width: 767px)': true };

        const phoneSubmenu = await renderPopover(
            {},
            { context: { placement: 'end top', trigger: 'SubmenuTrigger', isNonModal: true } }
        );
        expect(phoneSubmenu.getAttribute('data-placement')).toBe('top');
        expect(phoneSubmenu.style.left).toBe('120px');

        mediaMatches = { [COMPACT_SCREEN_QUERY]: false, '(pointer: coarse)': true };

        const tabletSubmenu = await renderPopover(
            {},
            { context: { placement: 'end top', trigger: 'SubmenuTrigger', isNonModal: true } }
        );
        expect(tabletSubmenu.getAttribute('data-placement')).toBe('top');
        expect(tabletSubmenu.style.left).toBe('120px');
    });

    it('keeps the asked placement on desktop', async () => {
        mediaMatches = {
            [COMPACT_SCREEN_QUERY]: false,
            '(pointer: coarse)': false,
            '(max-width: 767px)': false,
        };

        const popover = await renderPopover({ placement: 'bottom start' });

        expect(popover.getAttribute('data-placement')).toBe('bottom');
        expect(popover.style.left).toBe('200px');
    });

    it('keeps placement for pinned overlays and non-modal popovers on mobile', async () => {
        mediaMatches = { [COMPACT_SCREEN_QUERY]: true, '(max-width: 767px)': true };

        const noFlip = await renderPopover({ placement: 'bottom', shouldFlip: false });
        expect(noFlip.getAttribute('data-placement')).toBe('bottom');

        const negativeOffset = await renderPopover({ placement: 'bottom', offset: -40 });
        expect(negativeOffset.getAttribute('data-placement')).toBe('bottom');

        const nonModal = await renderPopover({ placement: 'right top', isNonModal: true });
        expect(nonModal.getAttribute('data-placement')).toBe('bottom');

        const contextNonModal = await renderPopover(
            { placement: 'bottom start' },
            { context: { trigger: 'ComboBox', isNonModal: true } }
        );
        expect(contextNonModal.getAttribute('data-placement')).toBe('bottom');
    });
});
