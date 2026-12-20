// @vitest-environment happy-dom
import { Window as HappyWindow } from 'happy-dom';
import { act, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import shellStyles from '../../shell/Shell.module.css';
import { useNativeAskOverlay } from './useNativeAskOverlay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('keeps the native window visible as its size changes and hides it on close', async () => {
    const popup = new HappyWindow({ url: 'https://example.test/' });
    const setBounds = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('desktop', { askOverlay: { setBounds } });
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const View = ({ width }: { width: number }) => {
        const anchor = useRef<HTMLDivElement>(null);
        useNativeAskOverlay(true, anchor, width, 400, () => {});
        return <div ref={anchor} />;
    };
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 100,
        top: 100,
        right: 500,
        bottom: 500,
    } as DOMRect);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    await act(async () => root.render(<View width={400} />));
    await act(async () => popup.dispatchEvent(new popup.Event('load')));
    expect(popup.document.body.classList.contains(shellStyles.shell)).toBe(true);
    setBounds.mockClear();
    await act(async () => root.render(<View width={410} />));
    await act(async () => root.render(<View width={420} />));
    expect(setBounds.mock.calls.map(([bounds]) => bounds)).toEqual([
        { x: 92, y: 92, width: 416, height: 416 },
        { x: 92, y: 92, width: 416, height: 416 },
    ]);
    await act(async () => root.unmount());
    expect(setBounds).toHaveBeenLastCalledWith(null);
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await popup.happyDOM.close();
});

it('reports a denied native window without creating an overlay', async () => {
    const setBounds = vi.fn().mockResolvedValue(undefined);
    const failure = vi.fn();
    vi.stubGlobal('desktop', { askOverlay: { setBounds } });
    vi.spyOn(window, 'open').mockReturnValue(null);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const View = () => {
        const anchor = useRef<HTMLDivElement>(null);
        const child = useNativeAskOverlay(true, anchor, 400, 400, failure);
        return <div ref={anchor} data-open={Boolean(child)} />;
    };
    await act(async () => root.render(<View />));
    expect(failure).toHaveBeenCalledOnce();
    expect(host.firstElementChild?.getAttribute('data-open')).toBe('false');
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it('reports an unexpectedly closed native window once', async () => {
    const popup = new HappyWindow({ url: 'https://example.test/' });
    const failure = vi.fn();
    vi.stubGlobal('desktop', { askOverlay: { setBounds: vi.fn().mockResolvedValue(undefined) } });
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const View = () => {
        const anchor = useRef<HTMLDivElement>(null);
        useNativeAskOverlay(true, anchor, 400, 400, failure);
        return <div ref={anchor} />;
    };
    await act(async () => root.render(<View />));
    await act(async () => popup.dispatchEvent(new popup.Event('load')));
    Object.defineProperty(popup, 'closed', { configurable: true, value: true });
    await act(async () => {
        popup.dispatchEvent(new popup.Event('unload'));
        popup.dispatchEvent(new popup.Event('unload'));
        await new Promise(resolve => setTimeout(resolve, 10));
    });
    expect(failure).toHaveBeenCalledOnce();
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await popup.happyDOM.close();
});

it('preserves the panel edge and the clipped shadow inset at the top of the window', async () => {
    const popup = new HappyWindow({ url: 'https://example.test/' });
    const setBounds = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('desktop', { askOverlay: { setBounds } });
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
        left: 8,
        top: 0,
        right: 508,
        bottom: 700,
    } as DOMRect);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const View = () => {
        const anchor = useRef<HTMLDivElement>(null);
        useNativeAskOverlay(true, anchor, 500, 700, () => {});
        return <div ref={anchor} />;
    };
    await act(async () => root.render(<View />));
    await act(async () => popup.dispatchEvent(new popup.Event('load')));
    expect(setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 516, height: 708 });
    const style = popup.document.documentElement.style;
    expect([
        style.getPropertyValue('--ask-inset-left'),
        style.getPropertyValue('--ask-inset-top'),
        style.getPropertyValue('--ask-inset-right'),
        style.getPropertyValue('--ask-inset-bottom'),
    ]).toEqual(['8px', '0px', '8px', '8px']);
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await popup.happyDOM.close();
});
