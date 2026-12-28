// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resolveChannelConfig } from '../../daemon/channelConfig';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import { WorkspaceBindingProvider } from '../../stores/WorkspaceBinding';
import DeviceBrowserTabsPage from './DeviceBrowserTabsPage';
import { openHostedBrowserLink } from './hostedBrowserLinks';

import type { DesktopTab, DeviceBrowserTabRequest, DeviceBrowserTabs, HostedBrowserTarget } from '@clowdy/protocol';
import type { HostedBrowserStreamControl } from '@clowdy/protocol/hostedBrowserStream';
import type { HostedBrowserStreamHandlers } from '../../daemon/hostedBrowserStream';

vi.mock('../sidePanel/ClosePanelButton', () => ({ ClosePanelButton: () => null }));
vi.mock('../terminal/TerminalView', () => ({ TerminalView: class {} }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const first: DesktopTab = {
    tabId: 'one',
    title: 'First page',
    url: 'https://first.test/',
    selected: true,
    controlled: true,
    favicon: 'data:image/png;base64,YQ==',
};
const second: DesktopTab = {
    tabId: 'two',
    title: 'Second page',
    url: 'https://second.test/',
    selected: false,
    controlled: false,
};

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
    vi.restoreAllMocks();
});

async function mount(
    initial: DeviceBrowserTabs = { state: 'open', tabs: [first, second] },
    savedTarget?: HostedBrowserTarget
) {
    let listing = initial;
    let stays = false;
    const streams: {
        sessionId: string;
        handlers: HostedBrowserStreamHandlers;
        close: ReturnType<typeof vi.fn>;
        control: ReturnType<typeof vi.fn>;
    }[] = [];
    const get = vi.fn(async () => listing);
    const post = vi.fn(async (_project: string, request: DeviceBrowserTabRequest) => {
        if (request.action === 'close') return { closed: !stays };
        return { tabId: request.action === 'open' ? 'new' : request.tabId };
    });
    const release = vi.fn(async () => ({}));
    const transport = overrideTransport(new FixtureTransport(), {
        capabilities: {
            ...resolveChannelConfig({ isLocal: false }).capabilities,
            deviceBrowserTabs: true,
            hostedBrowserStream: true,
        },
        getDeviceBrowserTabs: get,
        deviceBrowserTab: post,
        hostedBrowser: release,
        openHostedBrowserStream: (_project, sessionId, handlers) => {
            let controlId = 0;
            const stream = {
                sessionId,
                handlers,
                close: vi.fn(),
                control: vi.fn((_action: HostedBrowserStreamControl) => ++controlId),
                acknowledge: () => true,
            };
            streams.push(stream);
            return stream;
        },
    });
    await act(async () =>
        root.render(
            <WorkspaceBindingProvider
                value={{
                    transport,
                    uiProjectId: 'prj_test',
                    nativeProjectId: 'prj_test',
                    daemonId: 'remote',
                    isLocal: false,
                    status: 'connected',
                }}
            >
                <DeviceBrowserTabsPage
                    transport={transport}
                    projectId="prj_test"
                    deviceName="Max's Mac"
                    fallback={<p data-fallback="">Hosted</p>}
                    savedTarget={savedTarget}
                />
            </WorkspaceBindingProvider>
        )
    );
    return {
        get,
        post,
        release,
        streams,
        stays: () => {
            stays = true;
        },
        poll: async (next: DeviceBrowserTabs) => {
            listing = next;
            await act(async () => vi.advanceTimersByTimeAsync(2000));
        },
    };
}
const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
async function select(index: number) {
    await act(async () => tabs()[index]!.click());
}
async function close(title: string) {
    await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="Close ${title}"]`)!.click());
}
async function enter(address: string) {
    const input = container.querySelector('input')!;
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, address);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await vi.advanceTimersByTimeAsync(20);
    });
}

it('says in the address field which device the page comes from', async () => {
    await mount();
    const chip = container.querySelector<HTMLElement>('[slot="suffix"]')!;
    expect(chip.textContent).toBe("Max's Mac");
    expect(chip.getAttribute('role')).toBe('img');
});

it('lists app tabs and starts from its selection, keeping the web selection independent', async () => {
    const f = await mount();
    expect(tabs().map(tab => tab.textContent)).toEqual(['First page', 'Second page']);
    expect(tabs()[0]!.getAttribute('aria-description')).toBeTruthy();
    expect(f.post.mock.calls[0]![1]).toMatchObject({ action: 'attach', tabId: 'one' });
    await select(1);
    expect(f.post.mock.calls.at(-1)![1]).toMatchObject({ action: 'attach', tabId: 'two' });
    expect(f.post.mock.calls[0]![1]).not.toHaveProperty(
        'sessionId',
        (f.post.mock.calls.at(-1)![1] as { sessionId: string }).sessionId
    );
    await f.poll({ state: 'open', tabs: [first, second] });
    expect(tabs()[1]!.getAttribute('aria-selected')).toBe('true');
    expect(f.release.mock.calls.length).toBe(1);
    expect(f.streams[0]!.close).toHaveBeenCalledOnce();
});

it('opens a tab only after an address is submitted and closes it from the strip', async () => {
    const f = await mount({ state: 'open', tabs: [] });
    expect(f.post).not.toHaveBeenCalled();
    await enter('https://new.test/');
    expect(f.post.mock.calls.filter(([, request]) => request.action === 'open').map(([, request]) => request)).toEqual([
        { action: 'open', url: 'https://new.test/', sessionId: expect.any(String) },
    ]);
    expect(tabs()).toHaveLength(1);
    await close('https://new.test/');
    expect(tabs()).toHaveLength(0);
    expect(f.post.mock.calls.at(-1)![1]).toEqual({ action: 'close', tabId: 'new' });
});

it('keeps a tab whose page asks to stay', async () => {
    const note = vi.spyOn(toast, 'info');
    const f = await mount();
    f.stays();
    await close('First page');
    expect(tabs()).toHaveLength(2);
    expect(f.streams[0]!.close).not.toHaveBeenCalled();
    expect(note).toHaveBeenCalledWith({ message: expect.any(String) });
});

it('recovers automatically when the app returns', async () => {
    const f = await mount({ state: 'closed' });
    expect(container.textContent).toContain('Clowdy is not open');
    expect(container.textContent).toContain("Max's Mac");
    expect(f.post).not.toHaveBeenCalled();
    await f.poll({ state: 'open', tabs: [first] });
    expect(f.post.mock.calls[0]![1]).toMatchObject({ action: 'attach', tabId: 'one' });
    await f.poll({ state: 'closed' });
    expect(f.streams[0]!.close).toHaveBeenCalledOnce();
    await f.poll({ state: 'open', tabs: [first] });
    expect(f.streams).toHaveLength(2);
});

it('moves to a neighbor when the app closes the selected tab', async () => {
    const f = await mount();
    await f.poll({ state: 'open', tabs: [second] });
    expect(tabs()).toHaveLength(1);
    expect(f.post.mock.calls.at(-1)![1]).toMatchObject({ action: 'attach', tabId: 'two' });
});

it('lists a local page without attaching it', async () => {
    const f = await mount({ state: 'open', tabs: [{ tabId: 'file', selected: true, controlled: false }] });
    expect(tabs()[0]!.textContent).toBe('Local page');
    expect(container.textContent).toContain('cannot be opened from here');
    expect(f.post).not.toHaveBeenCalled();
});

it('offers an old saved hosted page without attaching its dead session or opening it automatically', async () => {
    const f = await mount(
        { state: 'open', tabs: [] },
        { sessionId: crypto.randomUUID(), tabId: 'old', url: 'https://saved.test/' }
    );
    expect(f.streams).toHaveLength(0);
    expect(f.post).not.toHaveBeenCalled();
    const button = [...container.querySelectorAll('button')].find(
        button => button.textContent === 'Open saved page in a new tab'
    )!;
    await act(async () => button.click());
    expect(f.post.mock.calls[0]![1]).toMatchObject({ action: 'open', url: 'https://saved.test/' });
});

it('keeps the hosted browser for devices without app tabs', async () => {
    const f = await mount({ state: 'none' });
    expect(container.querySelector('[data-fallback]')).not.toBeNull();
    expect(f.post).not.toHaveBeenCalled();
});

it('stops polling and releases viewing when the panel leaves, without closing a tab', async () => {
    const f = await mount();
    await act(async () => root.render(null));
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(f.get).toHaveBeenCalledOnce();
    expect(f.post.mock.calls.map(([, request]) => request.action)).toEqual(['attach']);
    expect(f.release.mock.calls.length).toBe(1);
    expect(f.streams[0]!.close).toHaveBeenCalledOnce();
});

it('does not poll while the web page is in the background', async () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const f = await mount();
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(f.get).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(f.get).toHaveBeenCalledOnce();
    expect(tabs()).toHaveLength(2);
});

it('fits an app page and maps input to its new size while watching', async () => {
    let blobs = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:frame-${++blobs}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const f = await mount();
    const stream = f.streams[0]!;
    const frame = (sequence: number, width: number, height: number) =>
        stream.handlers.onFrame({
            sequence,
            revision: sequence,
            format: 'jpeg',
            data: new Uint8Array([255, 216]),
            url: first.url!,
            controls: { canGoBack: false, canGoForward: false, viewport: null },
            crop: { x: 0, y: 0, width, height },
        });
    await act(async () => frame(1, 1200, 800));
    const image = container.querySelector<HTMLImageElement>('img[alt]')!;
    vi.spyOn(image, 'currentSrc', 'get').mockImplementation(() => image.src);
    const naturalWidth = vi.spyOn(image, 'naturalWidth', 'get').mockReturnValue(1200);
    const naturalHeight = vi.spyOn(image, 'naturalHeight', 'get').mockReturnValue(800);
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 500));
    await act(async () => image.dispatchEvent(new Event('load')));
    await act(async () =>
        stream.handlers.onControlResult?.({ type: 'control-result', version: 1, id: 1, status: 'ok', inputEpoch: 0 })
    );
    const move = () =>
        act(() =>
            image.dispatchEvent(
                new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse', clientX: 160, clientY: 110 })
            )
        );
    const before = stream.control.mock.calls.length;
    move();
    expect(stream.control.mock.calls).toHaveLength(before);
    await act(async () => frame(2, 600, 1000));
    naturalWidth.mockReturnValue(600);
    naturalHeight.mockReturnValue(1000);
    await act(async () => image.dispatchEvent(new Event('load')));
    move();
    expect(stream.control.mock.calls.at(-1)![0]).toMatchObject({ action: 'pointer', phase: 'move', x: 0.5, y: 0.22 });
    expect(image.style.objectFit).toBe('contain');
});

it('ignores an attachment that finishes after the user chooses another tab', async () => {
    const f = await mount();
    let finish!: () => void;
    f.post.mockImplementationOnce(async () => {
        await new Promise<void>(resolve => {
            finish = resolve;
        });
        return { tabId: 'two' };
    });
    await select(1);
    await select(0);
    await act(async () => finish());
    expect(tabs()[0]!.getAttribute('aria-selected')).toBe('true');
    expect(f.streams).toHaveLength(2);
    expect(f.streams.at(-1)!.sessionId).toBe((f.post.mock.calls.at(-1)![1] as { sessionId: string }).sessionId);
});

it('opens a chat link once after the app returns, without navigating an existing tab', async () => {
    const f = await mount({ state: 'closed' });
    openHostedBrowserLink(
        { uiProjectId: 'prj_test', nativeProjectId: 'prj_test', daemonId: 'remote' },
        'https://chat.test/'
    );
    await f.poll({ state: 'open', tabs: [first] });
    await f.poll({ state: 'open', tabs: [first] });
    expect(f.post.mock.calls.filter(([, r]) => r.action === 'open').map(([, r]) => r)).toEqual([
        { action: 'open', url: 'https://chat.test/', sessionId: expect.any(String) },
    ]);
});
it('drops a list response that predates a completed close', async () => {
    const f = await mount();
    let finish!: (value: DeviceBrowserTabs) => void;
    f.get.mockImplementationOnce(
        () =>
            new Promise(resolve => {
                finish = resolve;
            })
    );
    await act(async () => {
        vi.advanceTimersByTime(2000);
    });
    await close('First page');
    await act(async () => finish({ state: 'open', tabs: [first, second] }));
    expect(tabs().map(t => t.textContent)).toEqual(['Second page']);
});
it('retries a failed attachment with a fresh session and the daemon message', async () => {
    const f = await mount();
    f.post.mockRejectedValueOnce(new TransportError('Access renewed', 503));
    await select(1);
    expect(container.textContent).toContain('Access renewed');
    await act(async () => [...container.querySelectorAll('button')].find(b => b.textContent === 'Retry')!.click());
    const attempts = f.post.mock.calls.filter(([, r]) => r.action === 'attach' && r.tabId === 'two');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]![1]).not.toEqual(attempts[1]![1]);
    expect(f.streams).toHaveLength(2);
});
it('says that the list is stale only when it keeps failing, and keeps the page on show', async () => {
    const f = await mount();
    f.get.mockRejectedValueOnce(new TransportError('Device offline', 503));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(container.textContent).not.toContain('Device offline');
    for (let failure = 0; failure < 3; failure++)
        f.get.mockRejectedValueOnce(new TransportError('Device offline', 503));
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(f.get.mock.calls.length).toBeGreaterThanOrEqual(5);
    expect(f.streams).toHaveLength(1);
    expect(f.streams[0]!.close).not.toHaveBeenCalled();
    await f.poll({ state: 'open', tabs: [first, second] });
    expect(container.textContent).not.toContain('Device offline');
    expect(tabs()).toHaveLength(2);
});

it('shows why the list keeps failing', async () => {
    const f = await mount();
    for (let failure = 0; failure < 3; failure++)
        f.get.mockRejectedValueOnce(new TransportError('Device offline', 503));
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(container.textContent).toContain('Device offline');
    expect(f.streams[0]!.close).not.toHaveBeenCalled();
});

const picture = (sessionId: string, url: string) => ({
    type: 'frame' as const,
    sequence: 1,
    sessionId,
    url,
    revision: 1,
    controls: { canGoBack: false, canGoForward: false, viewport: null },
    crop: { width: 800, height: 600 },
    data: new Uint8Array([0xff, 0xd8, 0xff]),
});

const lose = (f: Awaited<ReturnType<typeof mount>>) =>
    act(async () => f.streams.at(-1)!.handlers.onError(new Error('The browser stream disconnected')));
/** Loses the viewing until the page stops taking it up again by itself. */
async function loseForGood(f: Awaited<ReturnType<typeof mount>>) {
    for (let round = 0; round < 4; round++) {
        await lose(f);
        if (round < 3) await act(async () => vi.advanceTimersByTimeAsync(2000));
    }
}
it('takes viewing up again by itself in a fresh session, however often it breaks off after working', async () => {
    const f = await mount();
    for (let round = 1; round <= 6; round++) {
        const stream = f.streams.at(-1)!;
        await act(async () => stream.handlers.onFrame(picture(stream.sessionId, first.url!) as never));
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        await lose(f);
        expect(f.streams).toHaveLength(round + 1);
        expect(f.streams.at(-1)!.sessionId).not.toBe(stream.sessionId);
        expect(f.release).toHaveBeenCalledWith('prj_test', { action: 'close', sessionId: stream.sessionId });
        expect(container.textContent).not.toContain('Retry');
    }
});
it('stops after a few tries that show nothing for long, and says so', async () => {
    const f = await mount();
    await loseForGood(f);
    expect(f.streams).toHaveLength(4);
    expect(container.textContent).toContain('Retry');
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(f.streams).toHaveLength(4);
});
it('waits for a device that is away and takes the page up once it answers', async () => {
    const f = await mount();
    const offline = new TransportError('Device offline', 503);
    f.get.mockRejectedValue(offline);
    f.post.mockRejectedValue(offline);
    await lose(f);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(f.streams).toHaveLength(1);
    expect(f.post.mock.calls.filter(([, request]) => request.action === 'attach')).toHaveLength(2);
    expect(container.textContent).toContain('Device offline');
    f.get.mockResolvedValue({ state: 'open', tabs: [first, second] });
    f.post.mockImplementation(async (_project, request) => ({ tabId: 'tabId' in request ? request.tabId : 'new' }));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(f.streams).toHaveLength(2);
    expect(container.textContent).not.toContain('Device offline');
});
const opens = (stream: { control: ReturnType<typeof vi.fn> }) =>
    stream.control.mock.calls.map(([action]) => action).filter(action => action.action === 'open');
it('goes to an address entered on a live page when viewing breaks off before it is on show', async () => {
    const f = await mount();
    const [old] = f.streams;
    await act(async () => old!.handlers.onFrame(picture(old!.sessionId, first.url!) as never));
    await enter('https://next.test/');
    await lose(f);
    const next = f.streams[1]!;
    await act(async () => next.handlers.onFrame(picture(next.sessionId, first.url!) as never));
    expect(opens(next)).toMatchObject([{ url: 'https://next.test/' }]);
});
it('never takes an address meant for a closed tab to its neighbor', async () => {
    const f = await mount();
    await loseForGood(f);
    f.post.mockRejectedValueOnce(new TransportError('Gone', 503));
    await enter('https://next.test/');
    f.get.mockRejectedValueOnce(new TransportError('Device offline', 503));
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    await f.poll({ state: 'open', tabs: [second] });
    const other = f.streams.at(-1)!;
    expect(f.post.mock.calls.at(-1)![1]).toMatchObject({ action: 'attach', tabId: 'two' });
    await act(async () => other.handlers.onFrame(picture(other.sessionId, second.url!) as never));
    expect(opens(other)).toEqual([]);
});
it('does not take viewing up again over a tab that is being opened', async () => {
    const f = await mount();
    let finish!: (reply: { tabId: string }) => void;
    f.post.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
    const link = { uiProjectId: 'prj_test', daemonId: 'remote', nativeProjectId: 'prj_test' } as const;
    await act(async () => void openHostedBrowserLink(link, 'https://chat.test/'));
    await lose(f);
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(f.streams).toHaveLength(1);
    await act(async () => finish({ tabId: 'new' }));
    expect(tabs().find(tab => tab.getAttribute('aria-selected') === 'true')?.textContent).toContain('chat.test');
});
it('leaves a page in the background alone until the user is back', async () => {
    const f = await mount();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await lose(f);
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(f.streams).toHaveLength(1);
    hidden.mockReturnValue(false);
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(f.streams).toHaveLength(2);
});

it.each(['Retry', 'Reload'])('reattaches a dead viewing session on %s', async action => {
    const f = await mount();
    await loseForGood(f);
    const count = f.streams.length;
    const old = f.streams.at(-1)!.sessionId;
    const button = [...container.querySelectorAll('button')].find(button =>
        action === 'Retry' ? button.textContent === action : button.getAttribute('aria-label')?.startsWith(action)
    )!;
    await act(async () => button.click());
    expect(f.streams).toHaveLength(count + 1);
    expect(f.streams.at(-1)!.sessionId).not.toBe(old);
    expect(f.post.mock.calls.at(-1)![1]).toMatchObject({ action: 'attach', tabId: 'one' });
});

it('reloads the page itself while it is on show', async () => {
    const f = await mount();
    const stream = f.streams[0]!;
    await act(async () => stream.handlers.onFrame(picture(stream.sessionId, first.url!) as never));
    const reload = [...container.querySelectorAll('button')].find(button =>
        button.getAttribute('aria-label')?.startsWith('Reload')
    )!;
    await act(async () => reload.click());
    expect(stream.control.mock.calls.map(([action]) => action)).toContainEqual(
        expect.objectContaining({ action: 'reload' })
    );
    expect(f.streams).toHaveLength(1);
});
it('goes to an address entered after the viewing ended, in the same tab and only there', async () => {
    const f = await mount();
    await loseForGood(f);
    const count = f.streams.length;
    await enter('https://next.test/');
    expect(f.post.mock.calls.at(-1)![1]).toMatchObject({ action: 'attach', tabId: 'one' });
    expect(f.streams).toHaveLength(count + 1);
    // The address survives a loss before the page is on show.
    await lose(f);
    expect(f.streams).toHaveLength(count + 2);
    const stream = f.streams.at(-1)!;
    await act(async () => stream.handlers.onFrame(picture(stream.sessionId, first.url!) as never));
    expect(stream.control.mock.calls.map(([action]) => action)).toContainEqual(
        expect.objectContaining({ action: 'open', url: 'https://next.test/' })
    );
    await select(1);
    const other = f.streams.at(-1)!;
    await act(async () => other.handlers.onFrame(picture(other.sessionId, second.url!) as never));
    expect(other.control.mock.calls.filter(([action]) => action.action === 'open')).toEqual([]);
});
