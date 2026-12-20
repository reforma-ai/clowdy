// @vitest-environment happy-dom

import { Window } from 'happy-dom';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { NativeSurface } from './NativeSurface';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
});

it('keeps the content in the app when the native overlay fails', async () => {
    const popup = new Window() as unknown as globalThis.Window;
    Object.defineProperty(popup, 'closed', { configurable: true, value: false });
    vi.spyOn(window, 'open').mockReturnValue(popup);
    vi.spyOn(popup, 'close').mockImplementation(() => {});
    const bounds = Promise.withResolvers<void>();
    const setBounds = vi.fn().mockReturnValue(bounds.promise);
    vi.stubGlobal('desktop', { surfaceOverlay: { setBounds } });
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        x: 40,
        y: 50,
        left: 40,
        top: 50,
        right: 140,
        bottom: 100,
        width: 100,
        height: 50,
        toJSON() {},
    } as DOMRect);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
        root.render(
            <NativeSurface>
                <button type="button">Action</button>
            </NativeSurface>
        );
    });
    await act(async () => {
        popup.dispatchEvent(new Event('unload'));
        await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(host.innerHTML).toContain('data-native-surface="pending"');
    await act(async () => popup.dispatchEvent(new Event('load')));
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(setBounds).toHaveBeenCalled();
    await act(async () => bounds.reject(new Error('unavailable')));
    expect(host.querySelector('button')?.textContent).toBe('Action');
    expect(host.querySelector('[data-native-surface="ready"]')).toBeNull();
    await act(async () => root.unmount());
});

it('promotes an image after it gains size and ignores an older hidden acknowledgement', async () => {
    const popup = new Window() as unknown as globalThis.Window;
    vi.spyOn(window, 'open').mockReturnValue(popup);
    vi.spyOn(popup, 'close').mockImplementation(() => {});
    const pending = Promise.withResolvers<void>();
    const setBounds = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(undefined);
    vi.stubGlobal('desktop', { surfaceOverlay: { setBounds } });
    let height = 0;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
        () =>
            ({
                x: 40,
                y: 50,
                left: 40,
                top: 50,
                right: 140,
                bottom: 50 + height,
                width: 100,
                height,
                toJSON() {},
            }) as DOMRect
    );
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
        root.render(
            <NativeSurface clickThrough>
                <img src="about:blank" alt="Preview" />
            </NativeSurface>
        )
    );
    await act(async () => popup.dispatchEvent(new Event('load')));
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
    });
    expect(host.querySelector('img')).not.toBeNull();
    height = 50;
    await act(async () => {
        window.dispatchEvent(new Event('resize'));
        await new Promise(resolve => setTimeout(resolve, 30));
    });
    expect(host.querySelector('[data-native-surface="ready"]')).not.toBeNull();
    expect(popup.document.querySelector('img')).not.toBeNull();
    await act(async () => pending.resolve());
    expect(host.querySelector('[data-native-surface="ready"]')).not.toBeNull();
    await act(async () => root.unmount());
});

it('falls back if the native window loads but never accepts its bounds', async () => {
    const popup = new Window() as unknown as globalThis.Window;
    vi.spyOn(window, 'open').mockReturnValue(popup);
    vi.spyOn(popup, 'close').mockImplementation(() => {});
    vi.stubGlobal('desktop', { surfaceOverlay: { setBounds: vi.fn(() => new Promise(() => {})) } });
    const realTimeout = window.setTimeout.bind(window);
    let expire: (() => void) | undefined;
    vi.spyOn(window, 'setTimeout').mockImplementation(((callback: TimerHandler, ms?: number) => {
        if (ms === 10000) {
            expire = callback as () => void;
            return 1;
        }
        return realTimeout(callback, ms);
    }) as typeof window.setTimeout);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        x: 40,
        y: 50,
        left: 40,
        top: 50,
        right: 140,
        bottom: 100,
        width: 100,
        height: 50,
        toJSON() {},
    } as DOMRect);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    await act(async () =>
        root.render(
            <NativeSurface>
                <button type="button">Action</button>
            </NativeSurface>
        )
    );
    await act(async () => popup.dispatchEvent(new Event('load')));
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 30));
    });
    expect(host.querySelector('[data-native-surface="pending"]')).not.toBeNull();
    expect(expire).toBeDefined();
    await act(async () => expire!());
    expect(host.querySelector('[data-native-surface]')).toBeNull();
    expect(host.querySelector('button')?.textContent).toBe('Action');
    await act(async () => popup.dispatchEvent(new Event('load')));
    expect(host.querySelector('[data-native-surface]')).toBeNull();
    await act(async () => root.unmount());
});
