// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { HOSTED_BROWSER_NOT_INSTALLED } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import HostedBrowserPage from './HostedBrowserPage';

import type { HostedBrowserReply, HostedBrowserRequest, HostedBrowserSetup } from '@clowdy/protocol';
import type { TerminalStreamHandlers } from '../../daemon/terminalStream';
import type { Transport } from '../../daemon/transport';

vi.mock('../sidePanel/ClosePanelButton', () => ({ ClosePanelButton: () => null }));
// xterm needs a canvas, which happy-dom has not.
vi.mock('../terminal/TerminalView', () => ({
    TerminalView: class {
        constructor(session: { id: string }, { transport }: { transport: Transport }) {
            transport.openTerminal(session.id, {} as TerminalStreamHandlers);
        }
        mount() {}
        unmount() {}
        dispose() {}
        syncTheme() {}
        fit() {}
    },
}));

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

const missingEngine = () => new TransportError('No browser', 503, undefined, { reason: HOSTED_BROWSER_NOT_INSTALLED });
const button = (label: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label);
const press = (label: string) => act(async () => button(label)!.click());
const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

/** A device whose browser opens pages once `setup.installed`, with an installer the test drives through `setup`. */
function deviceWithout(setup: HostedBrowserSetup) {
    const device = {
        setup,
        opened: [] as string[],
        install: vi.fn(async (): Promise<HostedBrowserSetup> => {
            device.setup = { ...device.setup, maintenance: { state: 'running', action: 'install', log: 'Fetching' } };
            return device.setup;
        }),
        read: vi.fn(async () => device.setup),
        browser: vi.fn(async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> => {
            if (action.action !== 'open') return {};
            device.opened.push(action.url);
            if (!device.setup.installed) throw missingEngine();
            return { frame: { jpeg: 'YWJj', url: action.url } };
        }),
    };
    const transport = overrideTransport(new FixtureTransport(), {
        hostedBrowser: device.browser,
        getHostedBrowserSetup: device.read,
        installHostedBrowser: device.install,
    });
    return { device, transport };
}

it('installs a missing browser once the user asks and then opens the same address', async () => {
    const { device, transport } = deviceWithout({ installed: false, canInstall: true });
    draw(transport, 'device-a');
    await enter('localhost:5173/shop');
    expect(device.install).not.toHaveBeenCalled();

    const install = button(m.desktop_connections_hosted_browser_install())!;
    await act(async () => {
        install.click();
        install.click();
    });
    await wait(5000);
    expect(device.install).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Fetching');
    expect(device.opened).toEqual(['http://localhost:5173/shop']);

    device.setup = { installed: true, canInstall: true, maintenance: { state: 'done', action: 'install' } };
    await wait(2000);
    expect(device.opened).toEqual(['http://localhost:5173/shop', 'http://localhost:5173/shop']);
    expect(container.querySelector('img')).not.toBeNull();
});

it('keeps the reason of a failed installation and starts another one on request', async () => {
    const { device, transport } = deviceWithout({ installed: false, canInstall: true });
    draw(transport, 'device-a');
    await enter('localhost:5173');
    await press(m.desktop_connections_hosted_browser_install());
    device.setup = {
        installed: false,
        canInstall: true,
        maintenance: { state: 'failed', action: 'install', message: 'apt is locked' },
    };
    await wait(10_000);
    expect(container.textContent).toContain('apt is locked');
    expect(device.opened).toHaveLength(1);

    await press(m.desktop_try_again());
    expect(device.install).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('apt is locked');
});

it('follows an installation that is already running instead of starting another', async () => {
    const { device, transport } = deviceWithout({
        installed: false,
        canInstall: true,
        maintenance: { state: 'running', action: 'install' },
    });
    draw(transport, 'device-a');
    await enter('localhost:5173');
    expect(button(m.desktop_connections_hosted_browser_install())).toBeUndefined();

    device.setup = { installed: true, canInstall: true };
    await wait(2000);
    expect(device.install).not.toHaveBeenCalled();
    expect(container.querySelector('img')).not.toBeNull();
});

it('retries by itself only once when the device says the browser is installed but still cannot open it', async () => {
    const { device, transport } = deviceWithout({ installed: true, canInstall: true });
    device.browser.mockImplementation(async (_project, action) => {
        if (action.action === 'open') device.opened.push(action.url);
        throw missingEngine();
    });
    draw(transport, 'device-a');
    await enter('localhost:5173');
    await wait(10_000);
    expect(device.opened).toHaveLength(2);
    expect(button(m.desktop_try_again())).toBeDefined();
});

it('offers no installation where the device has no installer', async () => {
    const { transport } = deviceWithout({ installed: false, canInstall: false });
    draw(transport, 'device-a');
    await enter('localhost:5173');
    expect(button(m.desktop_connections_hosted_browser_install())).toBeUndefined();
    expect(button(m.desktop_try_again())).toBeDefined();
});

it('reports a refused installation and lets the user ask again', async () => {
    const { device, transport } = deviceWithout({ installed: false, canInstall: true });
    device.install.mockRejectedValueOnce(new TransportError('Only the owner can install', 403));
    draw(transport, 'device-a');
    await enter('localhost:5173');
    await press(m.desktop_connections_hosted_browser_install());
    await wait(1000);
    expect(container.textContent).toContain('Only the owner can install');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await press(m.desktop_try_again());
    expect(device.install).toHaveBeenCalledTimes(2);
});

it.each([
    ['another 503', new TransportError('Preview is busy', 503)],
    ['an unsupported operation', new TransportError('Update this device', 501, undefined, { reason: 'unsupported' })],
])('shows the message of %s without reading the setup', async (_name, error) => {
    const { device, transport } = deviceWithout({ installed: false, canInstall: true });
    device.browser.mockRejectedValue(error);
    draw(transport, 'device-a');
    await enter('localhost:5173');
    expect(container.textContent).toContain(error.message);
    expect(device.read).not.toHaveBeenCalled();
});

it('ignores an installation that ends after switching to another device', async () => {
    const first = deviceWithout({ installed: false, canInstall: true });
    let finishInstall: (setup: HostedBrowserSetup) => void = () => {};
    first.device.install.mockImplementation(() => new Promise(resolve => (finishInstall = resolve)));
    const second = deviceWithout({ installed: false, canInstall: true });
    draw(first.transport, 'device-a');
    await enter('localhost:5173');
    await press(m.desktop_connections_hosted_browser_install());

    draw(second.transport, 'device-a');
    await act(async () => finishInstall({ installed: true, canInstall: true }));
    await wait(5000);
    expect(first.device.opened).toHaveLength(1);
    expect(second.device.browser).not.toHaveBeenCalled();
    expect(second.device.install).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
});

it('keeps an address the user is typing when the installed browser opens the page', async () => {
    const { device, transport } = deviceWithout({ installed: false, canInstall: true });
    draw(transport, 'device-a');
    await enter('localhost:5173');
    await press(m.desktop_connections_hosted_browser_install());
    const input = container.querySelector('input')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'localhost:9');
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    device.setup = { installed: true, canInstall: true };
    await wait(2000);
    expect(device.opened).toEqual(['http://localhost:5173/', 'http://localhost:5173/']);
    expect(input.value).toBe('localhost:9');
});

it('shows the terminal of the installation from the device of the page', async () => {
    const { device, transport } = deviceWithout({ installed: false, canInstall: true });
    const openTerminal = vi.fn<Transport['openTerminal']>();
    const terminal = {
        id: 'trm_install',
        projectId: 'prj_site',
        folderId: 'fld_site',
        cwd: '/root',
        shell: 'bash',
        cols: 80,
        rows: 24,
        state: 'running' as const,
        createdAt: 0,
    };
    device.install.mockImplementation(async () => {
        device.setup = { ...device.setup, maintenance: { state: 'running', action: 'install', terminal } };
        return device.setup;
    });
    draw(overrideTransport(transport, { openTerminal }), 'device-a');
    await enter('localhost:5173');
    await press(m.desktop_connections_hosted_browser_install());
    await wait(1000);
    expect(openTerminal.mock.calls.map(([id]) => id)).toEqual(['trm_install']);
});
