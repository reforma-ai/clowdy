import { EventEmitter } from 'node:events';
import {
    BROWSER_DISABLED_MESSAGE,
    DESKTOP_TAB_EVENTS,
    DESKTOP_TAB_METHODS,
    DESKTOP_TABS_MAX_ATTACHMENTS,
    DESKTOP_TABS_PATH,
    DESKTOP_TABS_SUBPROTOCOL,
    DESKTOP_TABS_VERSION,
    terminalTokenProtocol,
} from '@clowdy/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
    DesktopTabs,
    isAttachableWebUrl,
    isDeliberateViewerInput,
    normalizeScreencastFrame,
    scaleViewerMouseParams,
} from './desktopTabs';
import { TabDebugger } from './tabDebugger';

import type { DesktopTab, DesktopTabSize } from '@clowdy/protocol';
import type { WebContents } from 'electron';
import type { BrowserViewport } from '../../shared/browserDevices';
import type { DesktopTabsTarget } from './desktopTabs';

vi.mock('./browserAddressPolicy', () => ({
    browserUrl: (input: string) => {
        const trimmed = input.trim();
        if (trimmed === 'about:blank') return trimmed;
        const parsed = URL.parse(trimmed);
        return parsed &&
            (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
            parsed.hostname &&
            !parsed.username &&
            !parsed.password
            ? parsed.href
            : null;
    },
}));

class FakeSocket {
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static latest: FakeSocket;
    static all: FakeSocket[] = [];
    readyState = FakeSocket.OPEN;
    sent: string[] = [];
    listeners = new Map<string, Array<(event: { data: string }) => void>>();
    readonly url: string;
    readonly protocols: string[];
    constructor(url: URL | string, protocols: string[] = []) {
        this.url = String(url);
        this.protocols = protocols;
        FakeSocket.latest = this;
        FakeSocket.all.push(this);
    }
    addEventListener(type: string, callback: (event: { data: string }) => void) {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), callback]);
    }
    send(value: string) {
        this.sent.push(value);
    }
    close() {
        this.readyState = FakeSocket.CLOSING;
    }
    receive(value: unknown) {
        for (const listener of this.listeners.get('message') ?? []) listener({ data: JSON.stringify(value) });
    }
    receiveRaw(data: string) {
        for (const listener of this.listeners.get('message') ?? []) listener({ data });
    }
    event(type: string) {
        for (const listener of this.listeners.get(type) ?? []) listener({ data: '' });
    }
}

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const UUID_4 = '44444444-4444-4444-8444-444444444444';
const UUID_5 = '55555555-5555-4555-8555-555555555555';
const address = { url: 'http://127.0.0.1:4310', token: 'secret-token' };
const sentMessages = (socket = FakeSocket.latest) => socket.sent.map(item => JSON.parse(item));

function createMockTab(id: string, space: string, url: string, options: { title?: string; favicon?: string } = {}) {
    let attached = false;
    let destroyed = false;
    let currentUrl = url;
    const commands: Array<{ method: string; params: Record<string, unknown> }> = [];
    const debug = Object.assign(new EventEmitter(), {
        isAttached: () => attached,
        attach: () => {
            if (attached) throw new Error('Already attached');
            attached = true;
        },
        detach: () => {
            attached = false;
            debug.emit('detach', {}, 'canceled_by_user');
        },
        sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
            if (!attached) throw new Error('Not attached');
            commands.push({ method, params });
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: `frame-${id}` } } };
            return { ok: true };
        }),
    });
    const contents = Object.assign(new EventEmitter(), {
        id: Math.floor(Math.random() * 10000) + 1,
        debugger: debug,
        isDestroyed: () => destroyed,
        getURL: () => currentUrl,
        getTitle: () => options.title ?? '',
    });
    const session = new TabDebugger(contents as unknown as WebContents);
    return {
        id,
        space,
        contents: contents as unknown as WebContents,
        rawContents: contents,
        debug,
        session,
        commands,
        title: options.title,
        favicon: options.favicon,
        get url() {
            return currentUrl;
        },
        setUrl(next: string) {
            currentUrl = next;
        },
        isAttached: () => attached,
        destroy() {
            destroyed = true;
            contents.emit('destroyed');
        },
    };
}

function createMockTarget(
    tabs: Array<ReturnType<typeof createMockTab>>,
    options: { shownSpace?: string | null; onShowTabs?: Set<string> } = {}
) {
    const layoutListeners = new Set<(id: string, hostChanged: boolean) => void>();
    const remoteViewers = new Map<string, Map<string, { width: number; height: number } | undefined>>();
    const sizes = new Map<string, DesktopTabSize>();
    const scales = new Map<string, number>();
    const userInputs: string[] = [];
    const controlled = new Set<string>();
    const onShowTabs = options.onShowTabs ?? new Set<string>();
    let shownSpace = options.shownSpace ?? null;
    let selectedId: string | null = tabs[0]?.id ?? null;
    let closeResult = true;
    const openedUrls: Array<{ space: string; url: string }> = [];
    let onCloseDesktopTab: ((id: string) => void) | undefined;

    for (const tab of tabs) sizes.set(tab.id, { width: 800, height: 600, viewport: null });

    const target: DesktopTabsTarget = {
        desktopTabs(space: string): DesktopTab[] {
            return tabs
                .filter(tab => tab.space === space && !tab.contents.isDestroyed())
                .map(tab => {
                    const web = isAttachableWebUrl(tab.url);
                    const favicon =
                        web && tab.favicon && tab.favicon.startsWith('data:image/') && tab.favicon.length <= 8 * 1024
                            ? tab.favicon
                            : undefined;
                    return {
                        tabId: tab.id,
                        ...(web && { url: tab.url }),
                        ...(web && tab.title && { title: tab.title }),
                        ...(favicon && { favicon }),
                        selected: tab.id === selectedId,
                        controlled: controlled.has(tab.id),
                    };
                });
        },
        openDesktopTab(space: string, url: string) {
            openedUrls.push({ space, url });
            const created = createMockTab(`opened-${tabs.length + 1}`, space, url);
            tabs.push(created);
            sizes.set(created.id, { width: 800, height: 600, viewport: null });
            return { tabId: created.id };
        },
        closeDesktopTab: vi.fn(async (_space: string, id: string) => {
            const tab = tabs.find(item => item.id === id);
            if (!tab) throw new Error('Browser tab is unavailable');
            onCloseDesktopTab?.(id);
            if (tab.contents.debugger.isAttached()) throw new Error('Browser debugger is unavailable');
            if (closeResult) tab.destroy();
            return closeResult;
        }),
        desktopTab(space: string, id: string) {
            const tab = tabs.find(item => item.space === space && item.id === id && !item.contents.isDestroyed());
            if (!tab) return undefined;
            return { id: tab.id, contents: tab.contents, debugger: tab.session, url: tab.url };
        },
        desktopTabSize(id: string) {
            return sizes.get(id) ?? { width: 800, height: 600, viewport: null };
        },
        holdRemoteViewer(id: string, holderId: string, autoSize?: { width: number; height: number }) {
            let map = remoteViewers.get(id);
            if (!map) {
                map = new Map();
                remoteViewers.set(id, map);
            }
            map.set(holderId, autoSize);
        },
        releaseRemoteViewer(id: string, holderId: string) {
            remoteViewers.get(id)?.delete(holderId);
            if (remoteViewers.get(id)?.size === 0) remoteViewers.delete(id);
        },
        setDesktopViewport(
            id: string,
            viewport: BrowserViewport | null,
            autoSize: { width: number; height: number },
            holderId: string
        ) {
            this.holdRemoteViewer(id, holderId, autoSize);
            const next: DesktopTabSize = viewport
                ? { width: viewport.width, height: viewport.height, viewport }
                : { width: autoSize.width, height: autoSize.height, viewport: null };
            sizes.set(id, next);
            for (const listener of layoutListeners) listener(id, false);
            return next;
        },
        agentInputScale(id: string) {
            return scales.get(id) ?? 1;
        },
        reportUserInput(id: string) {
            userInputs.push(id);
        },
        isTabOnShow(id: string) {
            return onShowTabs.has(id);
        },
        isTabControlled(id: string) {
            return controlled.has(id);
        },
        showsSpace(space: string) {
            return shownSpace === space;
        },
        onTabLayout(listener) {
            layoutListeners.add(listener);
            return () => layoutListeners.delete(listener);
        },
    };

    return {
        target,
        remoteViewers,
        userInputs,
        controlled,
        onShowTabs,
        openedUrls,
        sizes,
        scales,
        get selectedId() {
            return selectedId;
        },
        setShownSpace(space: string | null) {
            shownSpace = space;
        },
        setCloseResult(value: boolean) {
            closeResult = value;
        },
        setOnCloseDesktopTab(fn: ((id: string) => void) | undefined) {
            onCloseDesktopTab = fn;
        },
        emitLayout(id: string, hostChanged = false) {
            for (const listener of layoutListeners) listener(id, hostChanged);
        },
    };
}

afterEach(() => {
    FakeSocket.all = [];
    vi.unstubAllGlobals();
});

describe('DesktopTabs protocol, allowlist, list and takeover', () => {
    it('connects to DESKTOP_TABS_PATH with token subprotocol, sends hello first, and reconnects after drop', () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const client = new DesktopTabs({ views: () => [], chromeMajor: '136' });
        client.setDaemon(address);
        expect(FakeSocket.latest.url).toBe(`ws://127.0.0.1:4310${DESKTOP_TABS_PATH}`);
        expect(FakeSocket.latest.protocols).toEqual([DESKTOP_TABS_SUBPROTOCOL, terminalTokenProtocol(address.token)]);
        FakeSocket.latest.event('open');
        expect(sentMessages()).toEqual([{ type: 'hello', version: DESKTOP_TABS_VERSION }]);

        const first = FakeSocket.latest;
        first.event('close');
        client.setDaemon(address);
        expect(FakeSocket.latest).not.toBe(first);
        FakeSocket.latest.event('open');
        expect(sentMessages()).toEqual([{ type: 'hello', version: DESKTOP_TABS_VERSION }]);
        client.close();
    });

    it('lists only the requested space, redacts non-web pages, filters favicons, and reflects controlled state', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const smallIcon = 'data:image/png;base64,iVBORw0KGgo=';
        const hugeIcon = `data:image/png;base64,${'A'.repeat(9000)}`;
        const webTab = createMockTab('t-web', 'space-a', 'https://example.test/page', {
            title: 'Example',
            favicon: smallIcon,
        });
        const fileTab = createMockTab('t-file', 'space-a', 'file:///Users/dev/secret.html', {
            title: 'Secret Local File',
            favicon: smallIcon,
        });
        const bigIconTab = createMockTab('t-big', 'space-a', 'https://big.test/', {
            title: 'Big Icon',
            favicon: hugeIcon,
        });
        const otherSpace = createMockTab('t-other', 'space-b', 'https://other.test/', { title: 'Other' });
        const mock = createMockTarget([webTab, fileTab, bigIconTab, otherSpace]);
        mock.controlled.add('t-web');

        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136' });
        client.setDaemon(address);
        FakeSocket.latest.receive({ type: 'list', id: 1, spaceId: 'space-a' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));

        expect(sentMessages()[0]).toEqual({
            type: 'result',
            id: 1,
            result: [
                {
                    tabId: 't-web',
                    url: 'https://example.test/page',
                    title: 'Example',
                    favicon: smallIcon,
                    selected: true,
                    controlled: true,
                },
                {
                    tabId: 't-file',
                    selected: false,
                    controlled: false,
                },
                {
                    tabId: 't-big',
                    url: 'https://big.test/',
                    title: 'Big Icon',
                    selected: false,
                    controlled: false,
                },
            ],
        });
        client.close();
    });

    it('opens tabs without changing selection and closes while respecting beforeunload refusal', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const tab = createMockTab('t-1', 'space-a', 'https://example.test/');
        const mock = createMockTarget([tab]);
        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136' });
        client.setDaemon(address);

        FakeSocket.latest.receive({ type: 'open', id: 1, spaceId: 'space-a', url: 'https://new.test/' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
        expect(sentMessages()[0]).toEqual({ type: 'result', id: 1, result: { tabId: 'opened-2' } });
        expect(mock.selectedId).toBe('t-1');

        // Attach to t-1, start screencast, then close when beforeunload refuses -> closed: false and attachment survives.
        FakeSocket.latest.receive({ type: 'attach', id: 2, attachmentId: UUID_1, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
        FakeSocket.latest.receive({
            type: 'command',
            id: 3,
            attachmentId: UUID_1,
            method: 'Page.startScreencast',
            params: { format: 'jpeg' },
        });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(3));

        mock.setCloseResult(false);
        FakeSocket.latest.receive({ type: 'close', id: 4, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(4));
        expect(sentMessages()[3]).toEqual({ type: 'result', id: 4, result: { closed: false } });
        expect(tab.isAttached()).toBe(true);
        expect(sentMessages().some(msg => msg.type === 'detached')).toBe(false);

        // Now allow close -> closed: true and attachment receives detached.
        mock.setCloseResult(true);
        FakeSocket.latest.receive({ type: 'close', id: 5, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 5)).toBe(true));
        expect(sentMessages()).toContainEqual({ type: 'result', id: 5, result: { closed: true } });
        expect(sentMessages()).toContainEqual({ type: 'detached', attachmentId: UUID_1 });
        client.close();
    });

    it('enforces the method, event and address allowlists and refuses non-web attach', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const webTab = createMockTab('t-web', 'space-a', 'https://example.test/');
        const fileTab = createMockTab('t-file', 'space-a', 'file:///etc/passwd');
        const mock = createMockTarget([webTab, fileTab]);
        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136' });
        client.setDaemon(address);

        // Refuse file: attach and unknown tab attach.
        FakeSocket.latest.receive({ type: 'attach', id: 1, attachmentId: UUID_1, spaceId: 'space-a', tabId: 't-file' });
        FakeSocket.latest.receive({
            type: 'attach',
            id: 2,
            attachmentId: UUID_2,
            spaceId: 'space-a',
            tabId: 'missing',
        });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
        expect(sentMessages()[0]).toMatchObject({ type: 'error', id: 1 });
        expect(sentMessages()[1]).toMatchObject({ type: 'error', id: 2 });

        // Attach to web tab.
        FakeSocket.latest.receive({ type: 'attach', id: 3, attachmentId: UUID_1, spaceId: 'space-a', tabId: 't-web' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(3));
        expect(sentMessages()[2]).toEqual({
            type: 'result',
            id: 3,
            result: {
                width: 800,
                height: 600,
                viewport: null,
                frameId: 'frame-t-web',
                url: 'https://example.test/',
                chromeMajor: '136',
            },
        });

        // Disallowed CDP methods are answered with error and never sent to the debugger.
        webTab.commands.length = 0;
        for (const [index, method] of [
            'Runtime.evaluate',
            'Network.getAllCookies',
            'Emulation.setDeviceMetricsOverride',
            'Storage.getCookies',
        ].entries()) {
            const id = 10 + index;
            FakeSocket.latest.receive({ type: 'command', id, attachmentId: UUID_1, method, params: {} });
            expect(sentMessages()).toContainEqual({ type: 'error', id, message: 'Invalid browser tab request' });
        }
        expect(webTab.commands).toEqual([]);

        // Disallowed Page.navigate addresses are refused without invoking CDP.
        for (const [index, url] of [
            'file:///etc/passwd',
            'javascript:alert(1)',
            'https://user:pass@example.test/',
            'data:text/html,hi',
        ].entries()) {
            const id = 20 + index;
            FakeSocket.latest.receive({
                type: 'command',
                id,
                attachmentId: UUID_1,
                method: 'Page.navigate',
                params: { url },
            });
            await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === id)).toBe(true));
            expect(sentMessages()).toContainEqual({
                type: 'error',
                id,
                message: 'Invalid browser address',
                refused: true,
            });
        }
        expect(webTab.commands).toEqual([]);

        // Allowed Page.navigate passes through.
        FakeSocket.latest.receive({
            type: 'command',
            id: 30,
            attachmentId: UUID_1,
            method: 'Page.navigate',
            params: { url: 'https://allowed.test/path' },
        });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 30)).toBe(true));
        expect(webTab.commands).toEqual([{ method: 'Page.navigate', params: { url: 'https://allowed.test/path' } }]);

        // Event allowlist: top-level allowed events pass; disallowed and child-session events are dropped.
        const before = sentMessages().length;
        webTab.debug.emit('message', {}, 'Runtime.consoleAPICalled', { type: 'log' });
        webTab.debug.emit('message', {}, 'Network.requestWillBeSent', { requestId: '1' });
        webTab.debug.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'child' } }, 'child-session');
        webTab.debug.emit('message', {}, 'Page.frameNavigated', {
            frame: { id: 'frame-t-web', url: 'https://a.test/' },
        });
        expect(sentMessages().slice(before)).toEqual([
            {
                type: 'event',
                attachmentId: UUID_1,
                method: 'Page.frameNavigated',
                params: { frame: { id: 'frame-t-web', url: 'https://a.test/' } },
            },
        ]);

        // Verify contract allowlist sets match protocol exports.
        expect(DESKTOP_TAB_METHODS).toContain('Input.dispatchMouseEvent');
        expect(DESKTOP_TAB_EVENTS).toContain('Page.screencastFrame');
        client.close();
    });

    it('triggers user takeover only on deliberate viewer input, never on passive mouse moves', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const tab = createMockTab('t-1', 'space-a', 'https://example.test/');
        const mock = createMockTarget([tab]);
        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136' });
        client.setDaemon(address);

        FakeSocket.latest.receive({ type: 'attach', id: 1, attachmentId: UUID_1, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));

        // Passive moves and observation commands must not trigger takeover.
        const passive: Array<[string, Record<string, unknown>]> = [
            ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 20, buttons: 0 }],
            ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 15, y: 25 }],
            ['Page.getLayoutMetrics', {}],
            ['Page.getNavigationHistory', {}],
            ['Input.cancelDragging', {}],
        ];
        for (const [index, [method, params]] of passive.entries()) {
            const id = 10 + index;
            FakeSocket.latest.receive({ type: 'command', id, attachmentId: UUID_1, method, params });
            await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === id)).toBe(true));
        }
        expect(mock.userInputs).toEqual([]);

        // Deliberate input (press, wheel, key, text) triggers takeover every time.
        const deliberate: Array<[string, Record<string, unknown>]> = [
            ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1 }],
            ['Input.dispatchMouseEvent', { type: 'mouseWheel', x: 10, y: 20, deltaX: 0, deltaY: 120 }],
            ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter' }],
            ['Input.insertText', { text: 'hello' }],
        ];
        for (const [index, [method, params]] of deliberate.entries()) {
            const id = 20 + index;
            FakeSocket.latest.receive({ type: 'command', id, attachmentId: UUID_1, method, params });
            await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === id)).toBe(true));
        }
        expect(mock.userInputs).toEqual(['t-1', 't-1', 't-1', 't-1']);

        expect(isDeliberateViewerInput('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 0 })).toBe(false);
        expect(isDeliberateViewerInput('Input.dispatchMouseEvent', { type: 'mouseMoved', buttons: 1 })).toBe(true);
        client.close();
    });

    it('scales viewer mouse input, normalizes scaled frame metadata, and multiplexes two attachments', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const tab = createMockTab('t-1', 'space-a', 'https://example.test/');
        const mock = createMockTarget([tab]);
        mock.sizes.set('t-1', {
            width: 400,
            height: 800,
            viewport: { width: 400, height: 800, deviceScaleFactor: 2, mobile: true },
        });
        mock.scales.set('t-1', 0.5);

        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136' });
        client.setDaemon(address);

        FakeSocket.latest.receive({ type: 'attach', id: 1, attachmentId: UUID_1, spaceId: 'space-a', tabId: 't-1' });
        FakeSocket.latest.receive({ type: 'attach', id: 2, attachmentId: UUID_2, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));

        // Mouse input in CSS pixels (200, 100) scales to view pixels (100, 50).
        tab.commands.length = 0;
        FakeSocket.latest.receive({
            type: 'command',
            id: 3,
            attachmentId: UUID_1,
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mousePressed', x: 200, y: 100, button: 'left', buttons: 1 },
        });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 3)).toBe(true));
        expect(tab.commands[0]).toEqual({
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mousePressed', x: 100, y: 50, button: 'left', buttons: 1 },
        });

        // Both start screencast; scaled frame metadata (200x400) is normalized to 400x800 for both.
        FakeSocket.latest.receive({
            type: 'command',
            id: 4,
            attachmentId: UUID_1,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 800, maxHeight: 600 },
        });
        FakeSocket.latest.receive({
            type: 'command',
            id: 5,
            attachmentId: UUID_2,
            method: 'Page.startScreencast',
            params: { format: 'jpeg', quality: 65, maxWidth: 1600, maxHeight: 1200 },
        });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 5)).toBe(true));

        const beforeFrame = sentMessages().length;
        tab.debug.emit('message', {}, 'Page.screencastFrame', {
            data: 'abc',
            sessionId: 7,
            metadata: { deviceWidth: 200, deviceHeight: 400, pageScaleFactor: 1, scrollOffsetX: 0, scrollOffsetY: 0 },
        });
        const frameEvents = sentMessages().slice(beforeFrame);
        expect(frameEvents).toHaveLength(2);
        expect(frameEvents.map(event => event.attachmentId)).toEqual([UUID_1, UUID_2]);
        expect(frameEvents[0].params.metadata).toMatchObject({ deviceWidth: 400, deviceHeight: 800 });

        // Both ack sessionId 7 -> only one ack reaches Chromium.
        tab.commands.length = 0;
        FakeSocket.latest.receive({
            type: 'command',
            id: 6,
            attachmentId: UUID_1,
            method: 'Page.screencastFrameAck',
            params: { sessionId: 7 },
        });
        FakeSocket.latest.receive({
            type: 'command',
            id: 7,
            attachmentId: UUID_2,
            method: 'Page.screencastFrameAck',
            params: { sessionId: 7 },
        });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 7)).toBe(true));
        expect(tab.commands.filter(cmd => cmd.method === 'Page.screencastFrameAck')).toHaveLength(1);

        // Detaching attachment 1 does NOT stop screencast or detach the debugger while attachment 2 watches.
        tab.commands.length = 0;
        FakeSocket.latest.receive({ type: 'detach', attachmentId: UUID_1 });
        expect(tab.isAttached()).toBe(true);
        expect(tab.commands.some(cmd => cmd.method === 'Page.stopScreencast')).toBe(false);

        // Socket drop detaches attachment 2 and releases debugger + remote viewer hold.
        FakeSocket.latest.event('close');
        expect(tab.isAttached()).toBe(false);
        expect(mock.remoteViewers.size).toBe(0);

        expect(scaleViewerMouseParams({ x: 100, y: 50 }, 0.5)).toEqual({ x: 50, y: 25 });
        expect(
            normalizeScreencastFrame(
                { metadata: { deviceWidth: 200, deviceHeight: 400, pageScaleFactor: 0.5 } },
                { width: 400, height: 800 },
                0.5
            )
        ).toEqual({ metadata: { deviceWidth: 400, deviceHeight: 800, pageScaleFactor: 1 } });
    });

    it('enforces max attachments and refuses requests when the browser is disabled', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        let browserOn = true;
        const tab = createMockTab('t-1', 'space-a', 'https://example.test/');
        const mock = createMockTarget([tab]);
        const client = new DesktopTabs({
            views: () => [mock.target],
            enabled: () => browserOn,
            chromeMajor: '136',
        });
        client.setDaemon(address);

        const ids = [UUID_1, UUID_2, UUID_3, UUID_4];
        expect(ids).toHaveLength(DESKTOP_TABS_MAX_ATTACHMENTS);
        for (const [index, attachmentId] of ids.entries()) {
            FakeSocket.latest.receive({
                type: 'attach',
                id: index + 1,
                attachmentId,
                spaceId: 'space-a',
                tabId: 't-1',
            });
        }
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(4));

        // 5th attachment is refused.
        FakeSocket.latest.receive({ type: 'attach', id: 5, attachmentId: UUID_5, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 5)).toBe(true));
        expect(sentMessages().find(msg => msg.id === 5)).toMatchObject({ type: 'error', id: 5 });

        // Turning the browser off detaches existing attachments and refuses new requests.
        browserOn = false;
        FakeSocket.latest.receive({ type: 'list', id: 6, spaceId: 'space-a' });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 6)).toBe(true));
        expect(sentMessages().find(msg => msg.id === 6)).toEqual({
            type: 'error',
            id: 6,
            message: BROWSER_DISABLED_MESSAGE,
        });
        expect(tab.isAttached()).toBe(false);
        client.close();
    });

    it('lets go of a tab at once when the daemon gives up before the page answers', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const tab = createMockTab('t-1', 'space-a', 'https://example.test/');
        const mock = createMockTarget([tab]);
        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136' });
        client.setDaemon(address);

        const answers: Array<() => void> = [];
        tab.debug.sendCommand.mockImplementation(
            () =>
                new Promise(resolve => answers.push(() => resolve({ frameTree: { frame: { id: 'frame' } } } as never)))
        );
        const ids = [UUID_1, UUID_2, UUID_3, UUID_4];
        for (const [index, attachmentId] of ids.entries())
            FakeSocket.latest.receive({
                type: 'attach',
                id: index + 1,
                attachmentId,
                spaceId: 'space-a',
                tabId: 't-1',
            });
        await vi.waitFor(() => expect(answers).toHaveLength(4));
        FakeSocket.latest.receive({ type: 'attach', id: 5, attachmentId: UUID_5, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages()).toMatchObject([{ type: 'error', id: 5 }]));

        for (const attachmentId of ids) FakeSocket.latest.receive({ type: 'detach', attachmentId });
        expect(tab.isAttached()).toBe(false);
        expect(mock.remoteViewers.size).toBe(0);
        for (const answer of answers.splice(0)) answer();
        await vi.waitFor(() => {
            for (const answer of answers.splice(0)) answer();
            expect(sentMessages().filter(message => message.type === 'error')).toHaveLength(5);
        });
        expect(tab.isAttached()).toBe(false);
        expect(tab.session.holderCount).toBe(0);
        expect(mock.remoteViewers.size).toBe(0);
        client.close();
    });

    it('gates Page.javascriptDialogOpening to hidden tabs or recent viewer input and never under an agent', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        let now = 10_000;
        const tab = createMockTab('t-1', 'space-a', 'https://example.test/');
        const mock = createMockTarget([tab], { onShowTabs: new Set(['t-1']) });
        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136', now: () => now });
        client.setDaemon(address);

        FakeSocket.latest.receive({ type: 'attach', id: 1, attachmentId: UUID_1, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));

        const dialogEvents = () =>
            sentMessages().filter(msg => msg.type === 'event' && msg.method === 'Page.javascriptDialogOpening');

        // 1. On show, no recent viewer input -> suppressed (stays for the app).
        tab.debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'app' });
        expect(dialogEvents()).toHaveLength(0);

        // 2. Passive mouse move does not open the 5s window.
        FakeSocket.latest.receive({
            type: 'command',
            id: 2,
            attachmentId: UUID_1,
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mouseMoved', x: 10, y: 10, buttons: 0 },
        });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 2)).toBe(true));
        tab.debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'still-app' });
        expect(dialogEvents()).toHaveLength(0);

        // 3. Deliberate viewer input opens the 5s window on a shown tab.
        FakeSocket.latest.receive({
            type: 'command',
            id: 3,
            attachmentId: UUID_1,
            method: 'Input.dispatchMouseEvent',
            params: { type: 'mousePressed', x: 10, y: 10, button: 'left', buttons: 1 },
        });
        await vi.waitFor(() => expect(sentMessages().some(msg => msg.id === 3)).toBe(true));
        now += 4_000;
        tab.debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'viewer' });
        expect(dialogEvents()).toHaveLength(1);

        // 4. Past 5s on a shown tab -> suppressed again.
        now += 2_000;
        tab.debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'confirm', message: 'expired' });
        expect(dialogEvents()).toHaveLength(1);

        // 5. Hidden tab with no recent input -> forwarded.
        mock.onShowTabs.delete('t-1');
        tab.debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'hidden' });
        expect(dialogEvents()).toHaveLength(2);

        // 6. Tab under an agent lease -> never forwarded, even when hidden or right after viewer input.
        const agentHold = tab.session.acquire('agent');
        tab.debug.emit('message', {}, 'Page.javascriptDialogOpening', { type: 'alert', message: 'agent' });
        expect(dialogEvents()).toHaveLength(2);
        agentHold.release();

        client.close();
    });

    it('closes an agent-controlled tab through closeDesktopTab rather than refusing it', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const tab = createMockTab('t-1', 'space-a', 'https://example.test/');
        const mock = createMockTarget([tab]);
        const agentHold = tab.session.acquire('agent');
        mock.controlled.add('t-1');
        mock.setOnCloseDesktopTab(() => {
            mock.controlled.delete('t-1');
            agentHold.release();
        });

        const client = new DesktopTabs({ views: () => [mock.target], chromeMajor: '136' });
        client.setDaemon(address);
        FakeSocket.latest.receive({ type: 'close', id: 1, spaceId: 'space-a', tabId: 't-1' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
        expect(sentMessages()[0]).toEqual({ type: 'result', id: 1, result: { closed: true } });
        expect(agentHold.released).toBe(true);
        client.close();
    });

    it('picks the window showing the Space for open, then one with tabs of it, then the first', async () => {
        vi.stubGlobal('WebSocket', FakeSocket);
        const win1 = createMockTarget([createMockTab('t1', 'space-a', 'https://a.test/')], {
            shownSpace: 'space-other',
        });
        const win2 = createMockTarget([], { shownSpace: 'space-a' });
        const win3 = createMockTarget([createMockTab('t3', 'space-b', 'https://b.test/')], {
            shownSpace: 'space-other2',
        });

        const client = new DesktopTabs({
            views: () => [win1.target, win2.target, win3.target],
            chromeMajor: '136',
        });
        client.setDaemon(address);

        // 1. win2 shows space-a (even though win1 has a tab of space-a) -> win2 wins.
        FakeSocket.latest.receive({ type: 'open', id: 1, spaceId: 'space-a', url: 'https://one.test/' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(1));
        expect(win2.openedUrls).toEqual([{ space: 'space-a', url: 'https://one.test/' }]);

        // 2. No window shows space-b, but win3 has a tab of space-b -> win3 wins.
        FakeSocket.latest.receive({ type: 'open', id: 2, spaceId: 'space-b', url: 'https://two.test/' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(2));
        expect(win3.openedUrls).toEqual([{ space: 'space-b', url: 'https://two.test/' }]);

        // 3. No window shows space-c and none has tabs of it -> win1 (the first) wins.
        FakeSocket.latest.receive({ type: 'open', id: 3, spaceId: 'space-c', url: 'https://three.test/' });
        await vi.waitFor(() => expect(sentMessages()).toHaveLength(3));
        expect(win1.openedUrls).toEqual([{ space: 'space-c', url: 'https://three.test/' }]);

        client.close();
    });
});
