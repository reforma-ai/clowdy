// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { FloatingSideChats } from './FloatingSideChats';
import { sideChatsOf } from './sideChatsStore';

const native = vi.hoisted(() => ({ child: null as Window | null }));
vi.mock('./useNativeAskOverlay', () => ({ useNativeAskOverlay: () => native.child }));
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
    expect(side.visible).toBe(true);
    menu.remove();
    await act(async () => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(side.visible).toBe(false);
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

it('dismisses a native Ask popover before Ask when the browser is clicked', async () => {
    const popup = new HappyWindow();
    native.child = popup as unknown as Window;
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
    if (!side.visible) side.toggle();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const View = observer(FloatingSideChats);
    await act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <View />
            </RootStoreProvider>
        )
    );
    const menu = popup.document.createElement('div');
    menu.setAttribute('data-modal-clickout-layer', '');
    menu.addEventListener('keydown', event => {
        if ((event as unknown as KeyboardEvent).key === 'Escape') menu.remove();
    });
    popup.document.body.append(menu);
    await act(async () => onPagePointer?.());
    expect(popup.document.contains(menu)).toBe(false);
    expect(side.visible).toBe(true);
    await act(async () => onPagePointer?.());
    expect(side.visible).toBe(false);
    await act(async () => root.unmount());
    host.remove();
    store.dispose();
    native.child = null;
    vi.unstubAllGlobals();
    await popup.happyDOM.close();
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

it('resizes a native Ask from the physical cursor without movement feedback', async () => {
    const popup = new HappyWindow();
    native.child = popup as unknown as Window;
    let point = { x: 1000, y: 200, zoom: 1.25 };
    const cursorPosition = vi.fn(() => point);
    vi.stubGlobal('desktop', { askOverlay: { cursorPosition }, browser: {} });
    const store = new RootStore(new FixtureTransport());
    await store.load();
    const side = sideChatsOf(store.selectedProjectId!);
    side.setDocked(false);
    side.add('c-1');
    side.resize(480, 736);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const View = observer(FloatingSideChats);
    await act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <View />
            </RootStoreProvider>
        )
    );
    const horizontal = popup.document.querySelector('[aria-label="Resize Ask horizontally"]') as unknown as HTMLElement;
    Object.defineProperty(horizontal, 'setPointerCapture', { value: () => {} });
    const pointer = (type: string, screenX: number) =>
        horizontal.dispatchEvent(
            new PointerEvent(type, {
                bubbles: true,
                pointerId: 7,
                pointerType: 'mouse',
                screenX,
            })
        );
    await act(async () => pointer('pointerdown', 1000));
    point = { x: 950, y: 200, zoom: 1.25 };
    await act(async () => pointer('pointermove', 900));
    await act(async () => pointer('pointermove', 800));
    expect([side.width, side.height]).toEqual([520, 736]);
    await act(async () => pointer('pointerup', 800));
    point = { x: 800, y: 200, zoom: 1.25 };
    await act(async () => pointer('pointermove', 700));
    expect(side.width).toBe(520);
    await act(async () => pointer('pointerdown', 700));
    point = { x: 790, y: 200, zoom: 0.8 };
    await act(async () => pointer('pointermove', 690));
    expect(side.width).toBe(520);
    await act(async () => root.unmount());
    host.remove();
    store.dispose();
    native.child = null;
    vi.unstubAllGlobals();
    await popup.happyDOM.close();
});

it.each([
    { pointerType: 'touch', label: 'Resize Ask horizontally', expected: [520, 736] },
    { pointerType: 'pen', label: 'Resize Ask vertically', expected: [480, 776] },
])(
    'defers native $pointerType resizing until release and cancels interrupted gestures',
    async ({ pointerType, label, expected }) => {
        const popup = new HappyWindow();
        native.child = popup as unknown as Window;
        let zoom = 1.25;
        vi.stubGlobal('desktop', { askOverlay: { cursorPosition: () => ({ x: 0, y: 0, zoom }) }, browser: {} });
        const store = new RootStore(new FixtureTransport());
        await store.load();
        const side = sideChatsOf(store.selectedProjectId!);
        side.setDocked(false);
        side.add('c-1');
        side.resize(480, 736);
        const host = document.createElement('div');
        document.body.append(host);
        const root = createRoot(host);
        const View = observer(FloatingSideChats);
        await act(async () =>
            root.render(
                <RootStoreProvider value={store}>
                    <View />
                </RootStoreProvider>
            )
        );
        const handle = popup.document.querySelector(`[aria-label="${label}"]`) as unknown as HTMLElement;
        Object.defineProperty(handle, 'setPointerCapture', { value: () => {} });
        const pointer = (type: string, x: number, y: number) =>
            handle.dispatchEvent(
                new PointerEvent(type, {
                    bubbles: true,
                    pointerId: 8,
                    pointerType,
                    screenX: x,
                    screenY: y,
                })
            );
        await act(async () => pointer('pointerdown', 1000, 800));
        await act(async () => pointer('pointermove', 950, 750));
        expect([side.width, side.height]).toEqual([480, 736]);
        await act(async () => pointer('pointerup', 950, 750));
        expect([side.width, side.height]).toEqual(expected);
        await act(async () => pointer('pointerdown', 1000, 800));
        await act(async () => pointer('pointercancel', 900, 700));
        expect([side.width, side.height]).toEqual(expected);
        await act(async () => pointer('pointerdown', 1000, 800));
        zoom = 0.8;
        await act(async () => pointer('pointermove', 900, 700));
        zoom = 1.25;
        await act(async () => pointer('pointerup', 900, 700));
        expect([side.width, side.height]).toEqual(expected);
        await act(async () => root.unmount());
        host.remove();
        store.dispose();
        native.child = null;
        vi.unstubAllGlobals();
        await popup.happyDOM.close();
    }
);
