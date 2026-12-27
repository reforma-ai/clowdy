// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import HostedBrowserPage from './HostedBrowserPage';

import type { HostedBrowserReply, HostedBrowserRequest } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

vi.mock('../sidePanel/ClosePanelButton', () => ({ ClosePanelButton: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
});

function draw(transport: Transport, device: string) {
    act(() => root.render(<HostedBrowserPage key={device} transport={transport} projectId="prj_site" />));
}

async function enter(address: string) {
    const input = container.querySelector('input')!;
    await act(async () => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, address);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await vi.runOnlyPendingTimersAsync();
    });
}

it('focuses the new tab address and returns to the start page when the remote tab is closed', async () => {
    const page = { jpeg: 'YWJj', url: 'http://localhost:5173/' };
    const request = vi.fn(async (_project: string, action: HostedBrowserRequest) =>
        action.action === 'open' ? { frame: page } : {}
    );
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'device-a');
    const newTab = () => container.querySelector<HTMLButtonElement>('button[aria-label="New tab"]');
    act(() => newTab()!.click());
    expect(document.activeElement).toBe(container.querySelector('input'));
    expect(request).not.toHaveBeenCalled();

    await enter('localhost:5173');
    expect(container.querySelector('[role="tab"]')?.textContent).toBe('localhost:5173');
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close localhost:5173"]')!;
    await act(async () => close.click());

    expect(request).toHaveBeenLastCalledWith(
        'prj_site',
        { action: 'close', sessionId: request.mock.calls[0]![1].sessionId },
        undefined
    );
    expect(newTab()).not.toBeNull();
    expect(container.querySelector('input')?.value).toBe('');
});

it('sends clicks in the page coordinates after the pending frame finishes', async () => {
    let finishFrame: (reply: HostedBrowserReply) => void = () => {};
    const page = { jpeg: 'YWJj', url: 'http://localhost:5173/' };
    const request = vi.fn(async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> => {
        if (action.action === 'open') return { frame: page };
        if (action.action === 'frame') return new Promise(resolve => (finishFrame = resolve));
        if (action.action === 'click') return { frame: { jpeg: 'ZGVm', url: page.url } };
        return {};
    });
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'device-a');
    await enter('localhost:5173');
    const sessionId = request.mock.calls[0]![1].sessionId;
    expect(request).toHaveBeenNthCalledWith(
        1,
        'prj_site',
        { action: 'open', sessionId, url: 'http://localhost:5173/' },
        expect.any(AbortSignal)
    );
    const image = container.querySelector('img')!;
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 400, 300));

    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(request).toHaveBeenNthCalledWith(2, 'prj_site', { action: 'frame', sessionId }, expect.any(AbortSignal));
    act(() => {
        image.dispatchEvent(
            new MouseEvent('click', {
                bubbles: true,
                button: 0,
                clientX: 120,
                clientY: 180,
            })
        );
    });
    expect(request).toHaveBeenCalledTimes(2);

    await act(async () => finishFrame({ frame: page }));
    expect(request).toHaveBeenNthCalledWith(
        3,
        'prj_site',
        { action: 'click', sessionId, x: 0.25, y: 0.5 },
        expect.any(AbortSignal)
    );
    expect(image.getAttribute('src')).toBe('data:image/jpeg;base64,ZGVm');
});

it('closes the previous viewer and discards its late frame after switching devices', async () => {
    let finishOpen: (reply: HostedBrowserReply) => void = () => {};
    const first = vi.fn(async (_project: string, action: HostedBrowserRequest, _signal?: AbortSignal) =>
        action.action === 'open' ? new Promise<HostedBrowserReply>(resolve => (finishOpen = resolve)) : {}
    );
    const second = vi.fn(async (): Promise<HostedBrowserReply> => ({}));
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: first }), 'device-a');
    await enter('localhost:5173');
    const [, open, signal] = first.mock.calls[0]!;

    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: second }), 'device-b');
    expect(signal?.aborted).toBe(true);
    expect(first).toHaveBeenLastCalledWith('prj_site', { action: 'close', sessionId: open.sessionId }, undefined);
    await act(async () => finishOpen({ frame: { jpeg: 'YWJj', url: 'http://localhost:5173/' } }));
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('input')?.value).toBe('');
    expect(second).not.toHaveBeenCalled();
});

it('clears the displayed page when the same viewer is bound to a replacement transport', async () => {
    const reply = { frame: { jpeg: 'YWJj', url: 'http://localhost:5173/' } };
    const first = vi.fn(async (_project: string, action: HostedBrowserRequest) =>
        action.action === 'open' ? reply : {}
    );
    const second = vi.fn(async (): Promise<HostedBrowserReply> => ({}));
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: first }), 'device-a');
    await enter('localhost:5173');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,YWJj');

    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: second }), 'device-a');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('input')?.value).toBe('');
    expect(second).not.toHaveBeenCalled();
    expect(first).toHaveBeenLastCalledWith(
        'prj_site',
        { action: 'close', sessionId: first.mock.calls[0]![1].sessionId },
        undefined
    );
});
