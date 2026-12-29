// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { HOSTED_BROWSER_NOT_INSTALLED } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resolveChannelConfig } from '../../daemon/channelConfig';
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
let controlId = 0;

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

async function typeAddress(address: string) {
    const input = container.querySelector('input')!;
    await act(async () => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, address);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function addressKey(key: string) {
    await act(async () => {
        container
            .querySelector('input')!
            .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await vi.runOnlyPendingTimersAsync();
    });
}

async function enter(address: string) {
    await typeAddress(address);
    await addressKey('Enter');
}

function toolbarButton(label: string) {
    return container.querySelector<HTMLButtonElement>(`button[aria-label^="${label}"]`)!;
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
    expect([
        toolbarButton('Back').disabled,
        toolbarButton('Forward').disabled,
        toolbarButton('Device size').disabled,
    ]).toEqual([true, true, true]);
    const close = container.querySelector<HTMLButtonElement>('button[aria-label="Close localhost:5173"]')!;
    await act(async () => close.click());

    expect(request).toHaveBeenLastCalledWith(
        'prj_site',
        { action: 'close', sessionId: request.mock.calls[0]![1].sessionId },
        undefined
    );
    expect(newTab()).not.toBeNull();
    expect(container.querySelector('input')?.value).toBe('');

    const recent = container.querySelector<HTMLElement>(
        `[role="grid"][aria-label="${m.desktop_connections_recently_opened()}"] [role="row"]`
    );
    await act(async () => recent!.click());
    expect(request).toHaveBeenLastCalledWith(
        'prj_site',
        expect.objectContaining({ action: 'open', url: 'http://localhost:5173/' }),
        expect.any(AbortSignal)
    );
});

it('offers a recent page under the address field and opens the arrow-key choice', async () => {
    const request = vi.fn(
        async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> =>
            action.action === 'open' ? { frame: { jpeg: 'YWJj', url: action.url } } : {}
    );
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'device-a');
    await enter('localhost:5173/guide');
    await act(async () => toolbarButton('Close localhost:5173').click());

    await typeAddress('guide');
    expect(container.querySelector('[role="option"]')?.getAttribute('data-key')).toBe('http://localhost:5173/guide');
    await addressKey('Escape');
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(request.mock.calls.map(([, action]) => action.action)).toEqual(['open', 'close']);

    await typeAddress('guid');
    await addressKey('ArrowDown');
    await addressKey('Enter');
    expect(request).toHaveBeenLastCalledWith(
        'prj_site',
        expect.objectContaining({ action: 'open', url: 'http://localhost:5173/guide' }),
        expect.any(AbortSignal)
    );
});

it('uses the device tab history and reloads its current page', async () => {
    const request = vi.fn(async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> => {
        if (action.action === 'close') return {};
        const isFirst = action.action === 'back';
        const controls = { canGoBack: !isFirst, canGoForward: isFirst, viewport: null };
        return { frame: { jpeg: 'YWJj', url: `http://localhost:5173/${isFirst ? 'first' : 'second'}`, controls } };
    });
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'device-a');
    await enter('localhost:5173/second');
    const sessionId = request.mock.calls[0]![1].sessionId;
    expect(toolbarButton('Forward').disabled).toBe(true);

    await act(async () => toolbarButton('Back').click());
    expect(container.querySelector('input')?.value).toBe('http://localhost:5173/first');
    expect(toolbarButton('Back').disabled).toBe(true);
    await act(async () => toolbarButton('Forward').click());
    await act(async () => toolbarButton('Reload').click());

    expect(container.querySelector('input')?.value).toBe('http://localhost:5173/second');
    expect(request.mock.calls.map(([, action]) => action)).toEqual([
        { action: 'open', sessionId, url: 'http://localhost:5173/second' },
        { action: 'back', sessionId },
        { action: 'forward', sessionId },
        { action: 'reload', sessionId },
    ]);
});

it('keeps the page open when an older relay refuses the device toolbar commands', async () => {
    const page = {
        jpeg: 'YWJj',
        url: 'http://localhost:5173/second',
        controls: { canGoBack: true, canGoForward: false, viewport: null },
    };
    const request = vi.fn(async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> => {
        if (action.action === 'back') throw new TransportError('This daemon request body is not supported', 400);
        return { frame: page };
    });
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'device-a');
    await enter(page.url);
    await act(async () => toolbarButton('Back').click());

    expect(container.querySelector('img')?.getAttribute('src')).toBe(`data:image/jpeg;base64,${page.jpeg}`);
    expect([toolbarButton('Back').disabled, toolbarButton('Device size').disabled]).toEqual([true, true]);
    await act(async () => toolbarButton('Reload').click());
    expect(request.mock.lastCall?.[1]).toMatchObject({ action: 'open', url: page.url });
});

it('uses the chosen size of the device tab and clears it when switching devices', async () => {
    const request = vi.fn(async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> => {
        const viewport = action.action === 'viewport' ? action.viewport : null;
        const controls = { canGoBack: false, canGoForward: false, viewport };
        return { frame: { jpeg: 'YWJj', url: 'http://localhost:5173/', controls } };
    });
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'device-a');
    await enter('localhost:5173');
    await act(async () => toolbarButton('Device size').click());
    const phone = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(option =>
        option.textContent?.startsWith('iPhone 18 Pro402')
    );
    await act(async () => phone!.click());

    expect(request).toHaveBeenLastCalledWith(
        'prj_site',
        {
            action: 'viewport',
            sessionId: request.mock.calls[0]![1].sessionId,
            viewport: { width: 402, height: 874, deviceScaleFactor: 3, mobile: true, device: 'iphone-18-pro' },
        },
        expect.any(AbortSignal)
    );
    expect(toolbarButton('Device size').getAttribute('aria-label')).toBe('Device size, 402 pixels wide');

    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'device-b');
    expect(toolbarButton('Device size').getAttribute('aria-label')).toBe('Device size, 800 pixels wide');
    expect(toolbarButton('Device size').disabled).toBe(true);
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
    const decoded = vi.spyOn(image, 'currentSrc', 'get').mockReturnValue('data:image/jpeg;base64,b2xk');
    const clickFrame = () =>
        image.dispatchEvent(
            new MouseEvent('click', {
                bubbles: true,
                button: 0,
                clientX: 120,
                clientY: 180,
            })
        );

    // The client can keep painting the old frame while it decodes the replacement.
    act(() => void clickFrame());
    expect(request).toHaveBeenCalledTimes(1);
    decoded.mockReturnValue(image.src);

    await act(async () => vi.advanceTimersByTimeAsync(350));
    expect(request).toHaveBeenNthCalledWith(2, 'prj_site', { action: 'frame', sessionId }, expect.any(AbortSignal));
    act(() => void clickFrame());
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

    const install = button(m.desktop_connections_hosted_browser_install_action())!;
    await act(async () => {
        install.click();
        install.click();
    });
    // The dialog's code loads in real time, which the fake clock does not wait for.
    await act(async () => vi.dynamicImportSettled());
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
    await press(m.desktop_connections_hosted_browser_install_action());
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
    expect(button(m.desktop_connections_hosted_browser_install_action())).toBeUndefined();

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
    expect(button(m.desktop_connections_hosted_browser_install_action())).toBeUndefined();
    expect(button(m.desktop_try_again())).toBeDefined();
});

it('reports a refused installation and lets the user ask again', async () => {
    const { device, transport } = deviceWithout({ installed: false, canInstall: true });
    device.install.mockRejectedValueOnce(new TransportError('Only the owner can install', 403));
    draw(transport, 'device-a');
    await enter('localhost:5173');
    await press(m.desktop_connections_hosted_browser_install_action());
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
    await press(m.desktop_connections_hosted_browser_install_action());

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
    await press(m.desktop_connections_hosted_browser_install_action());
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
    await press(m.desktop_connections_hosted_browser_install_action());
    await wait(1000);
    expect(openTerminal.mock.calls.map(([id]) => id)).toEqual(['trm_install']);
});

it('shows streamed frames, acknowledges each one it painted and closes the tab over HTTP', async () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:hosted-frame');
    let handlers!: import('../../daemon/hostedBrowserStream').HostedBrowserStreamHandlers;
    const connection = { acknowledge: vi.fn(() => true), control: vi.fn(() => ++controlId), close: vi.fn() };
    const browser = vi.fn(async (_project: string, _action: HostedBrowserRequest) => ({}));
    const attach = vi.fn((_project: string, _session: string, current: typeof handlers) => {
        handlers = current;
        return connection;
    });
    const fixture: Transport = new FixtureTransport();
    draw(
        overrideTransport(fixture, {
            capabilities: {
                ...(fixture.capabilities ?? resolveChannelConfig({ isLocal: false }).capabilities),
                hostedBrowserStream: true,
            },
            hostedBrowserGeneration: 0,
            hostedBrowser: browser,
            openHostedBrowserStream: attach,
        }),
        'stream-device'
    );
    await enter('http://localhost:5173/');
    expect(attach).toHaveBeenCalledTimes(1);
    const receive = (sequence: number) =>
        handlers.onFrame({
            sequence,
            revision: 0,
            format: 'jpeg',
            data: new Uint8Array([255, 216]),
            url: 'http://localhost:5173/',
            controls: { canGoBack: false, canGoForward: false, viewport: null },
            crop: { x: 0, y: 0, width: 800, height: 600 },
        });
    act(() => receive(1));
    const image = container.querySelector('img')!;
    vi.spyOn(image, 'currentSrc', 'get').mockReturnValue('blob:hosted-frame');
    act(() => image.dispatchEvent(new Event('load')));
    act(() => receive(2));
    expect(connection.acknowledge).not.toHaveBeenCalledWith(2);
    act(() => image.dispatchEvent(new Event('load')));
    expect(connection.acknowledge).toHaveBeenLastCalledWith(2);
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(browser.mock.calls.map(([, action]) => action.action)).toEqual(['open']);
    await act(async () =>
        container.querySelector<HTMLButtonElement>('button[aria-label="Close localhost:5173"]')!.click()
    );
    expect(browser.mock.calls.map(([, action]) => action.action)).toEqual(['open', 'close']);
    expect(revoke).toHaveBeenCalledWith('blob:hosted-frame');
});

it('shows why a page did not open when the connection changed meanwhile', async () => {
    let refuse!: (error: Error) => void;
    const fixture: Transport = new FixtureTransport();
    const transport = overrideTransport(fixture, {
        capabilities: {
            ...(fixture.capabilities ?? resolveChannelConfig({ isLocal: false }).capabilities),
            hostedBrowserStream: true,
        },
        hostedBrowserGeneration: 0,
        hostedBrowser: () =>
            new Promise<HostedBrowserReply>((_resolve, reject) => {
                refuse = reject;
            }),
        openHostedBrowserStream: vi.fn(),
    });
    draw(transport, 'device-a');
    await enter('https://example.com/');
    Object.assign(transport, { hostedBrowserGeneration: 1 });
    await typeAddress('https://example.com/other');
    await act(async () => refuse(new TransportError('Browser preview is unavailable on this device', 503)));
    expect(container.textContent).toContain('Browser preview is unavailable on this device');
    expect(container.textContent).not.toContain(m.common_loading());
});

it('keeps the latest page address after expiry and reopens it only on explicit reload', async () => {
    const browser = vi.fn(async (_project: string, action: HostedBrowserRequest) => {
        if (action.action === 'open') return { frame: { jpeg: 'YWJj', url: 'http://localhost:5173/redirected' } };
        if (action.action === 'frame') throw new TransportError('Expired', 503);
        return {};
    });
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: browser }), 'expired-device');
    await enter('http://localhost:5173/');
    await wait(350);
    expect(container.querySelector('input')!.value).toBe('http://localhost:5173/redirected');
    expect(browser.mock.calls.filter(([, action]) => action.action === 'open')).toHaveLength(1);
    await act(async () => toolbarButton('Reload').click());
    expect(browser.mock.calls.filter(([, action]) => action.action === 'open').map(([, action]) => action)).toEqual([
        expect.objectContaining({ url: 'http://localhost:5173/' }),
        expect.objectContaining({ url: 'http://localhost:5173/redirected' }),
    ]);
});

const deviceFavicon =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAO0lEQVR4AezXwQkAMAgDwOJ03afTdhodwacgF8g/3C/x383JxhmOAQQIECBAgAABAgQIECBAYL9Ad74LAAD//9KeXXIAAAAGSURBVAMA91NSoep1eTEAAAAASUVORK5CYII=';

function streamedIconDevice() {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:icon-page');
    const connections: import('../../daemon/hostedBrowserStream').HostedBrowserStreamHandlers[] = [];
    const base: Transport = new FixtureTransport();
    const transport = overrideTransport(base, {
        capabilities: {
            ...(base.capabilities ?? resolveChannelConfig({ isLocal: false }).capabilities),
            hostedBrowserStream: true,
        },
        hostedBrowserGeneration: 0,
        hostedBrowser: vi.fn(async () => ({})),
        openHostedBrowserStream: (_project, _session, handlers) => {
            connections.push(handlers);
            return { acknowledge: () => true, control: () => ++controlId, close() {} };
        },
    });
    return {
        transport,
        connections,
        frame: (sequence: number, favicon?: string | null) => ({
            sequence,
            revision: 0,
            format: 'jpeg' as const,
            data: new Uint8Array([255, 216]),
            url: 'http://localhost:5173/',
            favicon,
            controls: { canGoBack: false, canGoForward: false, viewport: null },
            crop: { x: 0, y: 0, width: 800, height: 600 },
        }),
    };
}

it('uses the device PNG directly, keeps it while frames omit it and clears it once it is gone', async () => {
    const device = streamedIconDevice();
    draw(device.transport, 'icon-device');
    await enter('http://localhost:5173/');
    act(() => device.connections[0]!.onFrame(device.frame(1, deviceFavicon)));
    expect(container.querySelector('img[alt=""]')?.getAttribute('src')).toBe(deviceFavicon);
    const image = container.querySelector('img:not([alt=""])')!;
    act(() => image.dispatchEvent(new Event('load')));
    act(() => device.connections[0]!.onFrame(device.frame(2)));
    expect(container.querySelector('img[alt=""]')?.getAttribute('src')).toBe(deviceFavicon);
    act(() => image.dispatchEvent(new Event('load')));
    act(() => device.connections[0]!.onFrame(device.frame(3, null)));
    expect(container.querySelector('img[alt=""]')).toBeNull();
    expect(container.querySelector('[data-placeholder]')).not.toBeNull();
});

it('does not retain an icon across reattach or accept an old stream icon after switching devices', async () => {
    const first = streamedIconDevice();
    draw(first.transport, 'icon-first');
    await enter('http://localhost:5173/');
    act(() => first.connections[0]!.onFrame(first.frame(1, deviceFavicon)));
    expect(container.querySelector('img[alt=""]')?.getAttribute('src')).toBe(deviceFavicon);
    const second = streamedIconDevice();
    draw(second.transport, 'icon-second');
    act(() => first.connections[0]!.onFrame(first.frame(2, deviceFavicon)));
    expect(container.querySelector('img[alt=""]')).toBeNull();
    draw(first.transport, 'icon-first-return');
    expect(first.connections).toHaveLength(2);
    expect(container.querySelector('img[alt=""]')).toBeNull();
    act(() => first.connections[0]!.onFrame(first.frame(3, deviceFavicon)));
    expect(container.querySelector('img[alt=""]')).toBeNull();
    act(() => first.connections[1]!.onFrame(first.frame(4, deviceFavicon)));
    expect(container.querySelector('img[alt=""]')?.getAttribute('src')).toBe(deviceFavicon);
});

it('captures Unicode, composition and editing only after explicit hosted-page interaction', async () => {
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:keyboard');
    let handlers!: import('../../daemon/hostedBrowserStream').HostedBrowserStreamHandlers;
    let id = 0;
    const connection = {
        acknowledge: vi.fn(() => true),
        control: vi.fn(
            (_action: import('@clowdy/protocol/hostedBrowserStream').HostedBrowserStreamControl, _revision: number) =>
                ++id
        ),
        close: vi.fn(),
    };
    const fixture: Transport = new FixtureTransport();
    draw(
        overrideTransport(fixture, {
            capabilities: {
                ...(fixture.capabilities ?? resolveChannelConfig({ isLocal: false }).capabilities),
                hostedBrowserStream: true,
            },
            hostedBrowserGeneration: 0,
            hostedBrowser: async () => ({}),
            openHostedBrowserStream: (_project, _session, current) => {
                handlers = current;
                return connection;
            },
        }),
        'keyboard-device'
    );
    await enter('http://localhost:5173/');
    act(() =>
        handlers.onFrame({
            sequence: 1,
            revision: 0,
            format: 'jpeg',
            data: new Uint8Array([255, 216]),
            url: 'http://localhost:5173/',
            controls: { canGoBack: false, canGoForward: false, viewport: null },
            crop: { x: 0, y: 0, width: 800, height: 600 },
        })
    );
    const image = container.querySelector<HTMLImageElement>('img')!;
    const editor = container.querySelector<HTMLTextAreaElement>('[data-hosted-page-input]')!;
    vi.spyOn(image, 'currentSrc', 'get').mockReturnValue('blob:keyboard');
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    const press = () =>
        act(() => {
            for (const type of ['pointerdown', 'pointerup'])
                image.dispatchEvent(
                    new PointerEvent(type, {
                        bubbles: true,
                        pointerId: 7,
                        pointerType: 'mouse',
                        button: 0,
                        clientX: 100,
                        clientY: 100,
                    })
                );
        });
    const refuse = (result: number) =>
        act(() =>
            handlers.onControlResult?.({
                type: 'control-result',
                version: 1,
                id: result,
                status: 'conflict',
                inputEpoch: 1,
            })
        );
    act(() => image.dispatchEvent(new Event('load')));
    expect(editor.disabled).toBe(false);
    act(() => {
        editor.value = 'unfocused';
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect(connection.control).not.toHaveBeenCalled();
    press();
    expect(document.activeElement).toBe(editor);
    act(() => {
        editor.value = 'Hello🙂';
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    act(() => {
        editor.dispatchEvent(new Event('compositionstart', { bubbles: true }));
        editor.value = '世界';
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: true }));
        editor.dispatchEvent(Object.assign(new Event('compositionend', { bubbles: true }), { data: '世界' }));
    });
    act(() => editor.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Backspace' })));
    expect(connection.control.mock.calls.map(call => call[0])).toEqual([
        expect.objectContaining({ phase: 'down' }),
        expect.objectContaining({ phase: 'up' }),
        expect.objectContaining({ action: 'type', text: 'Hello🙂' }),
        expect.objectContaining({ action: 'type', text: '世界' }),
        expect.objectContaining({ action: 'key', key: 'Backspace' }),
    ]);
    act(() => {
        editor.value = 'discard queued';
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    for (let result = 1; result <= 6; result++) refuse(result);
    expect(document.activeElement).not.toBe(editor);
    expect(editor.disabled).toBe(false);
    act(() => {
        editor.value = 'not armed';
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    press();
    expect(document.activeElement).toBe(editor);
    act(() => {
        editor.value = 'fresh input';
        editor.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });
    expect(connection.control.mock.calls.slice(6).map(call => call[0])).toEqual([
        expect.objectContaining({ phase: 'down' }),
        expect.objectContaining({ phase: 'up' }),
        expect.objectContaining({ action: 'type', text: 'fresh input' }),
    ]);
    await typeAddress('address stays local');
    expect(document.activeElement).toBe(container.querySelector('input'));
    expect(connection.control).toHaveBeenCalledTimes(9);
});

it('cancels a held page pointer when focus moves to the address without sending a stale up', async () => {
    const device = streamedIconDevice();
    let handlers!: import('../../daemon/hostedBrowserStream').HostedBrowserStreamHandlers;
    const control = vi.fn(() => ++controlId);
    draw(
        overrideTransport(device.transport, {
            hostedBrowser: async () => ({}),
            openHostedBrowserStream: (_project, _session, current) => {
                handlers = current;
                return { acknowledge: () => true, control, close() {} };
            },
        }),
        'pointer-blur'
    );
    await enter('http://localhost:5173/');
    act(() => handlers.onFrame(device.frame(1)));
    const image = container.querySelector<HTMLImageElement>('img')!;
    const editor = container.querySelector<HTMLTextAreaElement>('[data-hosted-page-input]')!;
    vi.spyOn(image, 'currentSrc', 'get').mockReturnValue('blob:icon-page');
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 600));
    act(() => image.dispatchEvent(new Event('load')));
    act(() =>
        image.dispatchEvent(
            new PointerEvent('pointerdown', {
                bubbles: true,
                pointerId: 7,
                pointerType: 'mouse',
                button: 0,
                clientX: 100,
                clientY: 100,
            })
        )
    );
    expect(document.activeElement).toBe(editor);
    expect(control.mock.calls.length).toBe(1);
    await typeAddress('local focus');
    expect(document.activeElement).toBe(container.querySelector('input'));
    act(() =>
        image.dispatchEvent(
            new PointerEvent('pointerup', {
                bubbles: true,
                pointerId: 7,
                pointerType: 'mouse',
                button: 0,
                clientX: 100,
                clientY: 100,
            })
        )
    );
    expect(control.mock.calls.map(call => (call as unknown as [{ phase?: string }])[0].phase)).toEqual([
        'down',
        'cancel',
    ]);
});

it.each([
    [5, 5],
    [35, 32],
])('keeps %i delayed legacy clicks ordered up to %i and wakes polling', async (count, accepted) => {
    const page = { jpeg: 'YWJj', url: 'http://localhost:5173/' };
    const replies: Array<(reply: HostedBrowserReply) => void> = [];
    const request = vi.fn(async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> => {
        if (action.action === 'open') return { frame: page };
        if (action.action === 'frame' || action.action === 'click')
            return new Promise(resolve => replies.push(resolve));
        return {};
    });
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'legacy-burst');
    await enter('localhost:5173');
    const image = container.querySelector('img')!;
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
    vi.spyOn(image, 'currentSrc', 'get').mockImplementation(() => image.src);
    await act(async () => vi.advanceTimersByTimeAsync(350));
    act(() => {
        for (let i = 1; i <= count; i++)
            image.dispatchEvent(
                new MouseEvent('click', {
                    bubbles: true,
                    clientX: i * 10,
                    clientY: 150,
                })
            );
    });
    for (let i = 0; i <= accepted; i++) await act(async () => replies.shift()!({ frame: page }));
    expect(request.mock.calls.filter(([, action]) => action.action === 'click').map(([, action]) => action)).toEqual(
        Array.from({ length: accepted }, (_, i) => expect.objectContaining({ action: 'click', x: (i + 1) / 40 }))
    );
    act(() => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 240, clientY: 150 })));
    expect(request.mock.calls.at(-1)![1]).toMatchObject({ action: 'click', x: 0.6 });
});

it('discards legacy clicks received during a same-address reload', async () => {
    const page = {
        jpeg: 'YWJj',
        url: 'http://localhost:5173/',
        controls: {
            canGoBack: false,
            canGoForward: false,
            viewport: null,
        },
    };
    let finishReload!: (reply: HostedBrowserReply) => void;
    const request = vi.fn(async (_project: string, action: HostedBrowserRequest): Promise<HostedBrowserReply> => {
        if (action.action === 'reload')
            return new Promise(resolve => {
                finishReload = resolve;
            });
        return { frame: page };
    });
    draw(overrideTransport(new FixtureTransport(), { hostedBrowser: request }), 'legacy-reload');
    await enter('localhost:5173');
    await act(async () => toolbarButton('Reload').click());
    const image = container.querySelector('img')!;
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 300));
    vi.spyOn(image, 'currentSrc', 'get').mockImplementation(() => image.src);
    act(() => image.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 40, clientY: 150 })));
    await act(async () => finishReload({ frame: page }));
    expect(request.mock.calls.some(([, action]) => action.action === 'click')).toBe(false);
});
