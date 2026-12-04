// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { FloatingSideChats } from './FloatingSideChats';
import { sideChatsOf } from './sideChatsStore';

vi.mock('./SideChatsView', () => ({ SideChatsView: () => <div>Side chat content</div> }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('dismisses with Escape and outside clicks without closing its tabs', async () => {
    const motion = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: false } as MediaQueryList);
    let onPagePointer: (() => void) | undefined;
    vi.stubGlobal('desktop', {
        browser: {
            onPagePointer: (listener: () => void) => {
                onPagePointer = listener;
                return () => {
                    onPagePointer = undefined;
                };
            },
        },
    });
    const store = new RootStore(new FixtureTransport());
    await store.load();
    const side = sideChatsOf(store.selectedProjectId!);
    side.setDocked(false);
    side.add('c-1');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const View = observer(FloatingSideChats);
    await act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <View />
            </RootStoreProvider>
        )
    );
    expect(container.textContent).toContain('Side chat content');
    await act(async () =>
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', metaKey: true, bubbles: true }))
    );
    expect(side.visible).toBe(true);
    const overlay = document.createElement('div');
    overlay.setAttribute('data-modal-overlay', '');
    document.body.append(overlay);
    await act(async () => overlay.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(side.visible).toBe(true);
    overlay.remove();
    const menu = document.createElement('div');
    menu.setAttribute('data-modal-clickout-layer', '');
    document.body.append(menu);
    await act(async () => menu.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(side.visible).toBe(true);
    await act(async () => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(side.visible).toBe(false);
    menu.remove();
    await act(async () => side.toggle());
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(side.visible).toBe(false);
    expect(side.tabs).toContain('c-1');
    await act(async () => side.toggle());
    await act(async () => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(side.visible).toBe(false);
    expect(side.tabs).toContain('c-1');
    expect(container.querySelector('[aria-hidden="true"]')).not.toBeNull();
    await act(async () => side.toggle());
    await act(async () => new Promise(resolve => setTimeout(resolve, 200)));
    expect(side.visible).toBe(true);
    expect(container.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(container.textContent).toContain('Side chat content');
    await act(async () => {
        onPagePointer?.();
        onPagePointer?.();
    });
    expect(side.visible).toBe(false);
    expect(side.tabs).toContain('c-1');
    act(() => root.unmount());
    container.remove();
    store.dispose();
    motion.mockRestore();
    vi.unstubAllGlobals();
});

it('keeps Ask usable with a bridge that predates page pointer events', async () => {
    vi.stubGlobal('desktop', { browser: {} });
    const store = new RootStore(new FixtureTransport());
    await store.load();
    const side = sideChatsOf(store.selectedProjectId!);
    side.setDocked(false);
    side.add('c-1');
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const View = observer(FloatingSideChats);
    await act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <View />
            </RootStoreProvider>
        )
    );
    await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(side.visible).toBe(false);
    expect(side.tabs).toContain('c-1');
    act(() => root.unmount());
    container.remove();
    store.dispose();
    vi.unstubAllGlobals();
});

it('resizes from layout dimensions during an animation without changing the other dimension', async () => {
    const store = new RootStore(new FixtureTransport());
    await store.load();
    const side = sideChatsOf(store.selectedProjectId!);
    side.setDocked(false);
    side.add('c-1');
    side.resize(480, 736);
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const View = observer(FloatingSideChats);
    await act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <View />
            </RootStoreProvider>
        )
    );
    const panel = container.querySelector<HTMLElement>('[data-browser-overlay]')!;
    Object.defineProperties(panel, {
        offsetWidth: { configurable: true, value: 480 },
        offsetHeight: { configurable: true, value: 736 },
    });
    panel.getBoundingClientRect = () => ({ width: 471, height: 714 }) as DOMRect;
    const horizontal = container.querySelector<HTMLElement>('[aria-label="Resize Ask horizontally"]')!;
    const vertical = container.querySelector<HTMLElement>('[aria-label="Resize Ask vertically"]')!;
    await act(async () => horizontal.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })));
    expect([side.width, side.height]).toEqual([500, 736]);
    await act(async () => side.resize(480, 736));
    await act(async () => vertical.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
    expect([side.width, side.height]).toEqual([480, 756]);
    Object.defineProperty(horizontal, 'setPointerCapture', { value: () => {} });
    await act(async () => side.resize(480, 736));
    await act(async () => {
        horizontal.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, screenX: 400, screenY: 400 })
        );
        horizontal.dispatchEvent(
            new PointerEvent('pointermove', { bubbles: true, pointerId: 1, screenX: 380, screenY: 390 })
        );
        horizontal.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerId: 1, screenX: 380, screenY: 390 })
        );
    });
    expect([side.width, side.height]).toEqual([500, 736]);
    Object.defineProperty(panel, 'offsetWidth', { configurable: true, value: 360 });
    await act(async () => side.resize(360, 736));
    await act(async () => horizontal.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })));
    expect([side.width, side.height]).toEqual([360, 736]);
    act(() => root.unmount());
    container.remove();
    store.dispose();
});
