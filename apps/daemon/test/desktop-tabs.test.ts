import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import {
    DESKTOP_TABS_MAX_MESSAGE_BYTES,
    DESKTOP_TABS_PATH,
    DESKTOP_TABS_SUBPROTOCOL,
    DESKTOP_TABS_VERSION,
    ROUTES,
    terminalTokenProtocol,
} from '@clowdy/protocol';
import {
    decodeHostedBrowserStreamFrame,
    decodeHostedBrowserStreamServerMessage,
    encodeHostedBrowserStreamMessage,
    HOSTED_BROWSER_STREAM_SUBPROTOCOL,
    HOSTED_BROWSER_STREAM_VERSION,
} from '@clowdy/protocol/hostedBrowserStream';

import { LOCAL_OWNER_ACTOR, memberActor } from '../src/actor';
import { openHostedBrowserStream } from '../src/backend/worker/hostedBrowserStream';
import { createRoutes } from '../src/http/routes';
import { cleanup, closeFixtures, confirmFixtureClient, fixture } from './backend-workspace-fixture';
import { openFolder } from './fs-helpers';
import { cleanTempDirs, startHarness, waitFor } from './helpers';

import type {
    DesktopTab,
    DesktopTabEvent,
    DesktopTabSize,
    DesktopTabsMessage,
    DesktopTabsRequest,
} from '@clowdy/protocol';
import type { HostedBrowserStreamFrame, HostedBrowserStreamServerMessage } from '@clowdy/protocol/hostedBrowserStream';
import type { HostedBrowserFrame, HostedBrowserStream } from '../src/browser/hosted-stream';

afterAll(cleanTempDirs);
afterEach(closeFixtures);

const STREAM_VERSION = HOSTED_BROWSER_STREAM_VERSION;

async function frameOf(
    stream: HostedBrowserStream,
    matches: (frame: HostedBrowserFrame) => boolean = () => true
): Promise<HostedBrowserFrame> {
    for await (const frame of { [Symbol.asyncIterator]: () => ({ next: () => stream.next() }) }) {
        if (matches(frame)) return frame;
    }
    throw new Error('The stream ended');
}

interface FakeTabState {
    tab: DesktopTab;
    spaceId: string;
    frameId: string;
    url: string;
    size: DesktopTabSize;
    allowClose: boolean;
    closed: boolean;
}

/** Fake Clowdy desktop app talking the real `DESKTOP_TABS_PATH` WebSocket protocol to a real daemon server. */
async function connectFakeApp(
    port: number,
    token: string,
    options: {
        authMode?: 'header' | 'subprotocol';
        sendHello?: boolean;
        initialTabs?: FakeTabState[];
    } = {}
) {
    const authMode = options.authMode ?? 'subprotocol';
    const protocols =
        authMode === 'subprotocol'
            ? [DESKTOP_TABS_SUBPROTOCOL, terminalTokenProtocol(token)]
            : [DESKTOP_TABS_SUBPROTOCOL];
    const headers = authMode === 'header' ? { authorization: `Bearer ${token}` } : undefined;
    const socket =
        authMode === 'header'
            ? new WebSocket(`ws://127.0.0.1:${port}${DESKTOP_TABS_PATH}`, {
                  protocols,
                  headers,
              } as never)
            : new WebSocket(`ws://127.0.0.1:${port}${DESKTOP_TABS_PATH}`, protocols);
    const tabs = new Map<string, FakeTabState>((options.initialTabs ?? []).map(item => [item.tab.tabId, item]));
    const attachments = new Map<string, { tabId: string; spaceId: string }>();
    const received: DesktopTabsRequest[] = [];
    const detachedIds: string[] = [];
    const held = new Set<string>();
    const waiting: DesktopTabsRequest[] = [];
    let closedEvent: { code: number; reason: string } | undefined;
    let nextTab = 100;

    const send = (message: DesktopTabsMessage) => {
        socket.send(JSON.stringify(message));
    };

    const handleRequest = (req: DesktopTabsRequest) => {
        if (req.type === 'detach') {
            attachments.delete(req.attachmentId);
            detachedIds.push(req.attachmentId);
            return;
        }
        if (held.has(req.type) || (req.type === 'command' && held.has(req.method))) {
            waiting.push(req);
            return;
        }
        if (req.type === 'list') {
            const listed = [...tabs.values()]
                .filter(entry => !entry.closed && entry.spaceId === req.spaceId)
                .map(entry => entry.tab);
            send({ type: 'result', id: req.id, result: listed });
            return;
        }
        if (req.type === 'open') {
            const tabId = `tab_${++nextTab}`;
            tabs.set(tabId, {
                tab: { tabId, url: req.url, title: 'Opened tab', selected: false, controlled: false },
                spaceId: req.spaceId,
                frameId: `frame_${tabId}`,
                url: req.url,
                size: { width: 700, height: 500, viewport: null },
                allowClose: true,
                closed: false,
            });
            send({ type: 'result', id: req.id, result: { tabId } });
            return;
        }
        if (req.type === 'close') {
            const entry = tabs.get(req.tabId);
            if (!entry || entry.closed || entry.spaceId !== req.spaceId) {
                send({ type: 'error', id: req.id, message: 'Tab not found' });
                return;
            }
            if (!entry.allowClose) {
                send({ type: 'result', id: req.id, result: { closed: false } });
                return;
            }
            entry.closed = true;
            send({ type: 'result', id: req.id, result: { closed: true } });
            for (const [attachmentId, att] of attachments) {
                if (att.tabId === req.tabId) {
                    attachments.delete(attachmentId);
                    send({ type: 'detached', attachmentId });
                }
            }
            return;
        }
        if (req.type === 'attach') {
            const entry = tabs.get(req.tabId);
            if (!entry || entry.closed || entry.spaceId !== req.spaceId) {
                send({ type: 'error', id: req.id, message: 'Tab cannot be attached' });
                return;
            }
            attachments.set(req.attachmentId, { tabId: req.tabId, spaceId: req.spaceId });
            send({
                type: 'result',
                id: req.id,
                result: {
                    width: entry.size.width,
                    height: entry.size.height,
                    viewport: entry.size.viewport,
                    frameId: entry.frameId,
                    url: entry.url,
                    chromeMajor: '134',
                },
            });
            return;
        }
        if (req.type === 'viewport') {
            const att = attachments.get(req.attachmentId);
            const entry = att ? tabs.get(att.tabId) : undefined;
            if (!entry) {
                send({ type: 'error', id: req.id, message: 'Attachment not found' });
                return;
            }
            entry.size = req.viewport
                ? { width: req.viewport.width, height: req.viewport.height, viewport: req.viewport }
                : { width: req.autoSize.width, height: req.autoSize.height, viewport: null };
            send({ type: 'result', id: req.id, result: entry.size });
            return;
        }
        if (req.type === 'command') {
            const att = attachments.get(req.attachmentId);
            const entry = att ? tabs.get(att.tabId) : undefined;
            if (!entry) {
                send({ type: 'error', id: req.id, message: 'Attachment not found' });
                return;
            }
            if (req.method === 'Page.getNavigationHistory') {
                send({
                    type: 'result',
                    id: req.id,
                    result: { currentIndex: 0, entries: [{ id: 1, url: entry.url }] },
                });
                return;
            }
            if (req.method === 'Page.navigate') {
                const targetUrl = String(req.params.url ?? '');
                if (targetUrl.includes('refuse-nav')) {
                    send({ type: 'error', id: req.id, message: 'Cannot navigate to invalid URL', refused: true });
                    return;
                }
                entry.url = targetUrl;
                send({ type: 'result', id: req.id, result: { frameId: entry.frameId } });
                return;
            }
            send({ type: 'result', id: req.id, result: {} });
        }
    };

    socket.onmessage = event => {
        const req = JSON.parse(String(event.data)) as DesktopTabsRequest;
        received.push(req);
        handleRequest(req);
    };
    socket.onclose = event => {
        closedEvent = { code: event.code, reason: event.reason };
    };

    await waitFor(() => socket.readyState === WebSocket.OPEN || !!closedEvent, 'desktop tabs socket open');
    if (socket.readyState === WebSocket.OPEN && options.sendHello !== false) {
        send({ type: 'hello', version: DESKTOP_TABS_VERSION });
    }

    const attachmentOf = (tabId?: string) => {
        for (const [attachmentId, att] of attachments) {
            if (!tabId || att.tabId === tabId) return attachmentId;
        }
        return undefined;
    };

    const emitEvent = (attachmentId: string, method: DesktopTabEvent, params: Record<string, unknown>) => {
        send({ type: 'event', attachmentId, method, params });
    };

    const emitFrame = (
        attachmentId: string,
        bytes: Buffer | Uint8Array = Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        overrides: { width?: number; height?: number; at?: number } = {}
    ) => {
        const att = attachments.get(attachmentId);
        const entry = att ? tabs.get(att.tabId) : undefined;
        const width = overrides.width ?? entry?.size.width ?? 700;
        const height = overrides.height ?? entry?.size.height ?? 500;
        emitEvent(attachmentId, 'Page.screencastFrame', {
            sessionId: 1,
            data: Buffer.from(bytes).toString('base64'),
            metadata: {
                pageScaleFactor: 1,
                deviceWidth: width,
                deviceHeight: height,
                scrollOffsetX: 0,
                scrollOffsetY: 0,
                timestamp: (overrides.at ?? Date.now() + 5) / 1000,
            },
        });
    };

    const emitSize = (attachmentId: string, size: DesktopTabSize) => {
        const att = attachments.get(attachmentId);
        const entry = att ? tabs.get(att.tabId) : undefined;
        if (entry) entry.size = size;
        send({ type: 'size', attachmentId, size });
    };

    const emitDetached = (attachmentId: string) => {
        attachments.delete(attachmentId);
        send({ type: 'detached', attachmentId });
    };

    const commandCount = (method: string) =>
        received.filter(req => req.type === 'command' && req.method === method).length;

    const release = (key: string) => {
        held.delete(key);
        for (const req of waiting.splice(0)) handleRequest(req);
    };

    const close = () => {
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
            socket.close();
        }
    };
    cleanup.push(close);

    return {
        socket,
        tabs,
        attachments,
        received,
        detachedIds,
        held,
        send,
        attachmentOf,
        emitEvent,
        emitFrame,
        emitSize,
        emitDetached,
        commandCount,
        release,
        closedEvent: () => closedEvent,
        close,
    };
}

describe('desktop browser tabs on the daemon socket', () => {
    test('enforces local-only authentication, origin rejection, schema and size limits, replacement, and timeouts', async () => {
        const h = await startHarness({}, { desktopTabs: { platform: 'darwin', requestTimeoutMs: 120 } });
        cleanup.push(() => h.stop());
        const { port, token } = h.daemon.info;
        const base = `http://127.0.0.1:${port}`;

        // Missing or wrong token is 401; browser origin is 403; non-WebSocket GET is 400.
        expect((await fetch(`${base}${DESKTOP_TABS_PATH}`)).status).toBe(401);
        expect(
            (await fetch(`${base}${DESKTOP_TABS_PATH}`, { headers: { authorization: 'Bearer wrong' } })).status
        ).toBe(401);
        expect(
            (
                await fetch(`${base}${DESKTOP_TABS_PATH}`, {
                    headers: { authorization: `Bearer ${token}`, origin: 'http://localhost:5173' },
                })
            ).status
        ).toBe(403);
        expect(
            (await fetch(`${base}${DESKTOP_TABS_PATH}`, { headers: { authorization: `Bearer ${token}` } })).status
        ).toBe(400);

        // Closed state on darwin when no app is connected.
        const before = await h.fetch(ROUTES.deviceBrowserTabs(h.personal.id));
        expect(before.status).toBe(200);
        expect(await before.json()).toEqual({ state: 'closed' });

        // Invalid message closes the socket with 1008.
        const badSchema = await connectFakeApp(port, token, { authMode: 'header' });
        expect(badSchema.socket.protocol).toBe(DESKTOP_TABS_SUBPROTOCOL);
        badSchema.socket.send(JSON.stringify({ type: 'unknown' }));
        await waitFor(() => badSchema.closedEvent() !== undefined, 'schema violation closed');
        expect(badSchema.closedEvent()?.code).toBe(1008);

        // Oversized message closes the socket with 1009.
        const tooBig = await connectFakeApp(port, token);
        tooBig.socket.send(
            JSON.stringify({ type: 'error', id: 1, message: 'x'.repeat(DESKTOP_TABS_MAX_MESSAGE_BYTES) })
        );
        await waitFor(() => tooBig.closedEvent() !== undefined, 'oversized message closed');
        expect(tooBig.closedEvent()?.code).toBe(1009);

        // Pending request times out with a clear message (no trailing period).
        const slow = await connectFakeApp(port, token);
        slow.held.add('list');
        const timedOut = await h.fetch(ROUTES.deviceBrowserTabs(h.personal.id));
        expect(timedOut.status).toBe(503);
        const timeoutBody = (await timedOut.json()) as { error: { code: string; message: string } };
        expect(timeoutBody.error.code).toBe('unavailable');
        expect(timeoutBody.error.message).not.toEndWith('.');

        // A new app connection replaces the previous one and fails its pending request cleanly.
        const pendingWhileReplacing = h.fetch(ROUTES.deviceBrowserTabs(h.personal.id));
        await waitFor(() => slow.received.filter(r => r.type === 'list').length >= 2, 'second list sent');
        const replacement = await connectFakeApp(port, token);
        await waitFor(() => slow.closedEvent() !== undefined, 'replaced socket closed');
        const replacedRes = await pendingWhileReplacing;
        expect(replacedRes.status).toBe(503);
        const replacedBody = (await replacedRes.json()) as { error: { code: string; message: string } };
        expect(replacedBody.error.code).toBe('unavailable');
        expect(replacedBody.error.message).not.toEndWith('.');

        const after = await h.fetch(ROUTES.deviceBrowserTabs(h.personal.id));
        expect(after.status).toBe(200);
        expect(await after.json()).toEqual({ state: 'open', tabs: [] });
        replacement.close();
    });

    test('reports state none on linux when disconnected, and open when an app connects', async () => {
        const h = await startHarness({}, { desktopTabs: { platform: 'linux' } });
        cleanup.push(() => h.stop());

        const none = await h.fetch(ROUTES.deviceBrowserTabs(h.personal.id));
        expect(none.status).toBe(200);
        expect(await none.json()).toEqual({ state: 'none' });

        const app = await connectFakeApp(h.daemon.info.port, h.daemon.info.token);
        const open = await h.fetch(ROUTES.deviceBrowserTabs(h.personal.id));
        expect(open.status).toBe(200);
        expect(await open.json()).toEqual({ state: 'open', tabs: [] });
        app.close();
    });

    test('idleness detaches an attached tab and leaves it open', async () => {
        const h = await startHarness({}, { desktopTabs: { platform: 'darwin' }, hostedBrowserIdleMs: 120 });
        cleanup.push(() => h.stop());
        const app = await connectFakeApp(h.daemon.info.port, h.daemon.info.token);
        const openSessionId = crypto.randomUUID();
        const opened = await h.fetch(ROUTES.deviceBrowserTabs(h.personal.id), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'open', sessionId: openSessionId, url: 'https://example.test/idle' }),
        });
        expect(opened.status).toBe(200);
        const { tabId } = (await opened.json()) as { tabId: string };
        const attachmentId = app.attachmentOf(tabId)!;
        expect(attachmentId).toBeString();
        await waitFor(() => app.detachedIds.includes(attachmentId), 'detach sent on idle expiry');
        expect(app.tabs.get(tabId)?.closed).toBe(false);
    });

    test('handles list, open, attach, stream frames/input, size, viewport, refused close, detach, browser switch, detached, app loss, and isolation', async () => {
        const h = await startHarness({}, { desktopTabs: { platform: 'darwin' } });
        cleanup.push(() => h.stop());
        const spaceA = h.personal.id;
        const { project: spaceB } = openFolder(h);

        const app = await connectFakeApp(h.daemon.info.port, h.daemon.info.token, {
            initialTabs: [
                {
                    tab: {
                        tabId: 'tab_a',
                        url: 'https://example.test/start',
                        title: 'Example',
                        selected: true,
                        controlled: false,
                    },
                    spaceId: spaceA,
                    frameId: 'frame_a',
                    url: 'https://example.test/start',
                    size: { width: 700, height: 500, viewport: null },
                    allowClose: false,
                    closed: false,
                },
                {
                    tab: { tabId: 'tab_file', selected: false, controlled: false },
                    spaceId: spaceA,
                    frameId: 'frame_file',
                    url: 'file:///Users/me/secret.html',
                    size: { width: 700, height: 500, viewport: null },
                    allowClose: true,
                    closed: false,
                },
            ],
        });

        // List returns both web and redacted non-web tabs.
        const listed = await h.fetch(ROUTES.deviceBrowserTabs(spaceA));
        expect(listed.status).toBe(200);
        expect(await listed.json()).toEqual({
            state: 'open',
            tabs: [
                {
                    tabId: 'tab_a',
                    url: 'https://example.test/start',
                    title: 'Example',
                    selected: true,
                    controlled: false,
                },
                { tabId: 'tab_file', selected: false, controlled: false },
            ],
        });

        // Close refused by page beforeunload returns `{ closed: false }` and keeps the tab.
        const closeRefused = await h.fetch(ROUTES.deviceBrowserTabs(spaceA), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'close', tabId: 'tab_a' }),
        });
        expect(closeRefused.status).toBe(200);
        expect(await closeRefused.json()).toEqual({ closed: false });

        // Attach existing tab and subscribe directly.
        const sessionId = crypto.randomUUID();
        const attached = await h.fetch(ROUTES.deviceBrowserTabs(spaceA), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'attach', sessionId, tabId: 'tab_a' }),
        });
        expect(attached.status).toBe(200);
        expect(await attached.json()).toEqual({ tabId: 'tab_a' });

        const attachmentId = app.attachmentOf('tab_a')!;
        expect(attachmentId).toBeString();

        // Isolation: wrong owner (non-owner member) is refused on HTTP routes and stream.
        const member = memberActor('b1', 'other_user', new Set([spaceA]));
        const memberRoutes = createRoutes({
            services: h.daemon.services,
            version: '0.0.0',
            startedAt: Date.now(),
            actorOf: () => member,
            shutdown: () => {},
            keepOpen: () => {},
        });
        const getTabsRoute = memberRoutes.find(
            route => route.method === 'GET' && route.pattern.test(ROUTES.deviceBrowserTabs(spaceA))
        )!;
        const postTabsRoute = memberRoutes.find(
            route => route.method === 'POST' && route.pattern.test(ROUTES.deviceBrowserTabs(spaceA))
        )!;
        await expect(
            Promise.resolve().then(() =>
                getTabsRoute.handle(
                    new Request(`http://127.0.0.1${ROUTES.deviceBrowserTabs(spaceA)}`),
                    new URL(`http://127.0.0.1${ROUTES.deviceBrowserTabs(spaceA)}`),
                    [spaceA]
                )
            )
        ).rejects.toMatchObject({ code: 'unauthorized' });
        await expect(
            Promise.resolve().then(() =>
                postTabsRoute.handle(
                    new Request(`http://127.0.0.1${ROUTES.deviceBrowserTabs(spaceA)}`, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ action: 'close', tabId: 'tab_a' }),
                    }),
                    new URL(`http://127.0.0.1${ROUTES.deviceBrowserTabs(spaceA)}`),
                    [spaceA]
                )
            )
        ).rejects.toMatchObject({ code: 'unauthorized' });

        // Isolation: other Space, wrong actor, and agent admission are refused.
        const signal = new AbortController().signal;
        await expect(
            h.daemon.services.hostedBrowser!.subscribe(LOCAL_OWNER_ACTOR, spaceB.id, sessionId, signal)
        ).rejects.toMatchObject({
            code: 'unavailable',
        });
        await expect(
            h.daemon.services.hostedBrowser!.subscribe(member, spaceA, sessionId, signal)
        ).rejects.toMatchObject({ code: 'unavailable' });
        await expect(
            h.daemon.services.hostedBrowser!.subscribe(
                { owner: true, backendId: 'b1', userId: 'u_other' },
                spaceA,
                sessionId,
                signal
            )
        ).rejects.toMatchObject({ code: 'unavailable' });
        await expect(
            h.daemon.services.hostedBrowser!.inspectAgentTarget(LOCAL_OWNER_ACTOR, spaceA, sessionId, signal)
        ).rejects.toMatchObject({ code: 'unavailable' });

        // Open stream on macOS/Windows (no Linux gate), receive frame at attached 700x500 size, send input & viewport.
        const stream = await h.daemon.services.hostedBrowser!.subscribe(LOCAL_OWNER_ACTOR, spaceA, sessionId, signal);
        await waitFor(() => app.commandCount('Page.startScreencast') >= 1, 'startScreencast');

        // Frame with wrong size (800x600) is ignored; frame at attached 700x500 arrives.
        app.emitFrame(attachmentId, Buffer.from('wrong-size'), { width: 800, height: 600 });
        app.emitFrame(attachmentId, Buffer.from('first-frame'));
        const first = await frameOf(stream);
        expect(first.url).toBe('https://example.test/start');
        expect(first.crop).toEqual({ x: 0, y: 0, width: 700, height: 500 });
        expect(first.data.toString()).toBe('first-frame');
        await waitFor(() => app.commandCount('Page.screencastFrameAck') >= 1, 'frame ack');

        // Click and typing reach the app through the pipe; never Emulation or favicon scripts.
        await stream.control({ action: 'click', sessionId, x: 0.5, y: 0.5 }, first.revision);
        await stream.control({ action: 'type', sessionId, text: 'hi' }, first.revision);
        expect(app.commandCount('Input.dispatchMouseEvent')).toBe(2);
        expect(app.commandCount('Input.insertText')).toBe(1);
        expect(
            app.received.some(req => {
                if (req.type !== 'command') return false;
                const method: string = req.method;
                return (
                    method.startsWith('Emulation.') ||
                    method === 'Page.createIsolatedWorld' ||
                    method === 'Runtime.evaluate'
                );
            })
        ).toBe(false);

        // Refused CDP command does not kill the session.
        const refusedNav = await stream
            .control({ action: 'open', sessionId, url: 'https://example.test/refuse-nav' })
            .then(
                () => undefined,
                error => error
            );
        expect(refusedNav).toMatchObject({ code: 'unavailable' });
        expect(stream.closed).toBe(false);

        // Viewport goes through `viewport` request, not Emulation.
        const deviceViewport = { width: 390, height: 844, deviceScaleFactor: 3, mobile: true };
        const castsBeforeViewport = app.commandCount('Page.startScreencast');
        await stream.control({ action: 'viewport', sessionId, viewport: deviceViewport });
        expect(app.received.some(req => req.type === 'viewport' && req.attachmentId === attachmentId)).toBe(true);
        await waitFor(() => app.commandCount('Page.startScreencast') > castsBeforeViewport, 'recapture after viewport');
        app.emitFrame(attachmentId, Buffer.from('mobile-frame'));
        const mobile = await frameOf(stream);
        expect(mobile.crop).toEqual({ x: 0, y: 0, width: 390, height: 844 });
        expect(mobile.controls.viewport).toEqual(deviceViewport);

        // App-initiated `size` update invalidates old revision and accepts frames at new size.
        const castsBeforeSize = app.commandCount('Page.startScreencast');
        app.emitSize(attachmentId, { width: 920, height: 610, viewport: null });
        await waitFor(() => app.commandCount('Page.startScreencast') > castsBeforeSize, 'recapture after size');
        await expect(
            stream.control({ action: 'click', sessionId, x: 0.5, y: 0.5 }, mobile.revision)
        ).rejects.toMatchObject({ code: 'conflict' });
        app.emitFrame(attachmentId, Buffer.from('resized-frame'));
        const resized = await frameOf(stream);
        expect(resized.crop).toEqual({ x: 0, y: 0, width: 920, height: 610 });
        expect(resized.controls.viewport).toBeNull();

        // Viewer ending session via browser-preview close sends `detach` and leaves the tab open.
        const closeSession = await h.fetch(ROUTES.hostedBrowser(spaceA), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'close', sessionId }),
        });
        expect(closeSession.status).toBe(200);
        await waitFor(() => app.detachedIds.includes(attachmentId), 'detach sent on viewer close');
        expect(app.tabs.get('tab_a')?.closed).toBe(false);
        expect((await stream.next()).done).toBe(true);

        // `open` action opens a new tab and attaches it, then viewer close detaches it while leaving it open.
        const openSessionId = crypto.randomUUID();
        const opened = await h.fetch(ROUTES.deviceBrowserTabs(spaceA), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'open', sessionId: openSessionId, url: 'https://example.test/opened' }),
        });
        expect(opened.status).toBe(200);
        const { tabId: openedTabId } = (await opened.json()) as { tabId: string };
        const openedAttachment = app.attachmentOf(openedTabId)!;
        expect(openedAttachment).toBeString();
        expect(
            (
                await h.fetch(ROUTES.hostedBrowser(spaceA), {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ action: 'close', sessionId: openSessionId }),
                })
            ).status
        ).toBe(200);
        await waitFor(() => app.detachedIds.includes(openedAttachment), 'detach sent on open session close');
        expect(app.tabs.get(openedTabId)?.closed).toBe(false);

        // `detached` from app ends the session with a clear message and does not send `detach` back.
        const detachedSessionId = crypto.randomUUID();
        await h.fetch(ROUTES.deviceBrowserTabs(spaceA), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'attach', sessionId: detachedSessionId, tabId: 'tab_a' }),
        });
        const detachedAttachment = app.attachmentOf('tab_a')!;
        const detachedStream = await h.daemon.services.hostedBrowser!.subscribe(
            LOCAL_OWNER_ACTOR,
            spaceA,
            detachedSessionId,
            signal
        );
        const waitingForDetach = detachedStream.next().then(
            () => undefined,
            error => error
        );
        app.emitDetached(detachedAttachment);
        expect(await waitingForDetach).toMatchObject({
            code: 'unavailable',
            message: 'The browser tab closed',
        });
        expect(app.detachedIds).not.toContain(detachedAttachment);

        // Browser switch off ends sessions (sending `detach`) and blocks GET/POST/stream.
        const switchSessionId = crypto.randomUUID();
        await h.fetch(ROUTES.deviceBrowserTabs(spaceA), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'attach', sessionId: switchSessionId, tabId: 'tab_a' }),
        });
        const switchAttachment = app.attachmentOf('tab_a')!;
        const currentSettings = (await (await h.fetch('/v1/browser-settings')).json()) as { revision: number };
        expect(
            (
                await h.fetch('/v1/browser-settings', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ enabled: false, revision: currentSettings.revision }),
                })
            ).status
        ).toBe(200);
        await waitFor(() => app.detachedIds.includes(switchAttachment), 'detach sent when Browser switch turned off');
        expect((await h.fetch(ROUTES.deviceBrowserTabs(spaceA))).status).toBe(503);
        expect(
            (
                await h.fetch(ROUTES.deviceBrowserTabs(spaceA), {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ action: 'close', tabId: 'tab_a' }),
                })
            ).status
        ).toBe(503);
        await expect(
            openHostedBrowserStream(
                h.daemon.services,
                LOCAL_OWNER_ACTOR,
                spaceA,
                switchSessionId,
                new ReadableStream<Uint8Array>(),
                signal
            )
        ).rejects.toMatchObject({ code: 'unavailable' });

        // Re-enable Browser switch, attach, then lose app connection -> stream ends with message.
        const disabledSettings = (await (await h.fetch('/v1/browser-settings')).json()) as { revision: number };
        await h.fetch('/v1/browser-settings', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ enabled: true, revision: disabledSettings.revision }),
        });
        const lossSessionId = crypto.randomUUID();
        await h.fetch(ROUTES.deviceBrowserTabs(spaceA), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'attach', sessionId: lossSessionId, tabId: 'tab_a' }),
        });
        const lossStream = await h.daemon.services.hostedBrowser!.subscribe(
            LOCAL_OWNER_ACTOR,
            spaceA,
            lossSessionId,
            signal
        );
        const waitingForLoss = lossStream.next().then(
            () => undefined,
            error => error
        );
        app.close();
        expect(await waitingForLoss).toMatchObject({
            code: 'unavailable',
            message: 'The Clowdy app disconnected',
        });
    });
});

describe('desktop browser tabs through the enrolled worker and Cloud relay', () => {
    test('advertises operations, streams attached tabs over hosted-browser-stream, and enforces owner, Space, and revocation boundaries', async () => {
        const f = await fixture({ desktopTabs: { platform: 'darwin' } }, { web: { respond: () => undefined } });
        const { project: spaceA } = openFolder(f.h);
        const { project: spaceB } = openFolder(f.h);

        // Link spaceA to f.space and add a non-owner member to test wrong-owner rejection through the relay.
        const linkRes = await f.h.fetch(`/v1/backend-worker/links/${encodeURIComponent(spaceA.id)}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ backendId: f.backendId, spaceId: f.space.id }),
        });
        expect(linkRes.status).toBe(200);
        const member = await f.store.db.write(async tx => {
            const created = await f.store.createUser(tx, f.admin.principal, 'Member');
            await f.store.setMembership(tx, f.admin.principal, f.team.id, created.user.id, 'member');
            await f.machines.update(tx, f.client.principal, f.machine.id, { teamId: f.team.id }, false);
            return created;
        });
        const memberToken = member.credential.token;
        await confirmFixtureClient(f, memberToken);

        // Worker advertises device-browser-tabs, device-browser-tab, and hosted-browser-stream.
        const health = (await (await f.remote(f.client.token, 'health')).json()) as {
            workspace: { operations: string[] };
        };
        expect(health.workspace.operations).toContain('hosted-browser-stream');
        expect(health.workspace.operations).toContain('device-browser-tabs');
        expect(health.workspace.operations).toContain('device-browser-tab');

        // Local app socket `/v1/browser/tabs` is never reachable through the relay.
        const relaySocketHttp = await f.remote(f.client.token, 'browser/tabs');
        expect(relaySocketHttp.ok).toBe(false);

        const tabsPath = `projects/${spaceA.id}/browser-tabs`;
        const previewPath = `projects/${spaceA.id}/browser-preview`;

        // Before app connects, relay reports `{ state: 'closed' }`.
        const closedRes = await f.remote(f.client.token, tabsPath);
        expect(closedRes.status).toBe(200);
        expect(await closedRes.json()).toEqual({ state: 'closed' });

        // Connect fake desktop app on the local daemon socket.
        const app = await connectFakeApp(f.h.daemon.info.port, f.h.daemon.info.token, {
            initialTabs: [
                {
                    tab: {
                        tabId: 'tab_relay',
                        url: 'https://relay.test/home',
                        title: 'Relay Home',
                        selected: true,
                        controlled: false,
                    },
                    spaceId: spaceA.id,
                    frameId: 'frame_relay',
                    url: 'https://relay.test/home',
                    size: { width: 700, height: 500, viewport: null },
                    allowClose: false,
                    closed: false,
                },
            ],
        });

        // Wrong owner (non-owner member) is refused on list, post, and stream (relay hides non-owned machines with 404).
        expect((await f.remote(memberToken, tabsPath)).status).toBe(404);
        expect(
            (
                await f.remote(memberToken, tabsPath, 'POST', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ action: 'close', tabId: 'tab_relay' }),
                })
            ).status
        ).toBe(404);

        // Owner lists tabs, sees close refused, opens and attaches a tab.
        const openRes = await f.remote(f.client.token, tabsPath);
        expect(openRes.status).toBe(200);
        expect(await openRes.json()).toEqual({
            state: 'open',
            tabs: [
                {
                    tabId: 'tab_relay',
                    url: 'https://relay.test/home',
                    title: 'Relay Home',
                    selected: true,
                    controlled: false,
                },
            ],
        });

        const refusedClose = await f.remote(f.client.token, tabsPath, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'close', tabId: 'tab_relay' }),
        });
        expect(refusedClose.status).toBe(200);
        expect(await refusedClose.json()).toEqual({ closed: false });

        const sessionId = crypto.randomUUID();
        const attachRes = await f.remote(f.client.token, tabsPath, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ action: 'attach', sessionId, tabId: 'tab_relay' }),
        });
        expect(attachRes.status).toBe(200);
        expect(await attachRes.json()).toEqual({ tabId: 'tab_relay' });
        const attachmentId = app.attachmentOf('tab_relay')!;

        async function openRelayStream(projectId: string, targetSessionId: string, token = f.client.token) {
            const query = new URLSearchParams({ sessionId: targetSessionId, version: String(STREAM_VERSION) });
            const streamPath = `/v1/machines/${f.machine.id}/daemon/v1/projects/${projectId}/browser-preview/stream?${query}`;
            const socket = new WebSocket(f.url.replace(/^http/, 'ws') + streamPath, {
                protocols: [HOSTED_BROWSER_STREAM_SUBPROTOCOL, terminalTokenProtocol(token)],
                headers: { origin: f.url },
            } as never);
            socket.binaryType = 'arraybuffer';
            cleanup.push(() => socket.close());
            const frames: HostedBrowserStreamFrame[] = [];
            const messages: HostedBrowserStreamServerMessage[] = [];
            let failed = false;
            let closed = false;
            socket.onerror = () => {
                failed = true;
            };
            socket.onclose = () => {
                closed = true;
            };
            socket.onmessage = event => {
                if (typeof event.data === 'string') {
                    const message = decodeHostedBrowserStreamServerMessage(event.data);
                    if (message) messages.push(message);
                } else {
                    const frame = decodeHostedBrowserStreamFrame(new Uint8Array(event.data));
                    if (frame) frames.push(frame);
                }
            };
            await waitFor(() => socket.readyState === WebSocket.OPEN || failed || closed, 'relay stream state');
            const ack = (frame: HostedBrowserStreamFrame) =>
                socket.send(
                    encodeHostedBrowserStreamMessage({
                        type: 'ack',
                        version: STREAM_VERSION,
                        sequence: frame.sequence,
                    })
                );
            return { socket, frames, messages, ack, failed: () => failed, closed: () => closed };
        }

        // Member and other Space cannot attach to spaceA's session through the relay stream.
        const memberStream = await openRelayStream(spaceA.id, sessionId, memberToken);
        expect(memberStream.socket.readyState).not.toBe(WebSocket.OPEN);
        const otherSpaceStream = await openRelayStream(spaceB.id, sessionId);
        expect(otherSpaceStream.socket.readyState).not.toBe(WebSocket.OPEN);

        // Owner attaches through `hosted-browser-stream`, receives frames, sends input and size changes.
        const viewer = await openRelayStream(spaceA.id, sessionId);
        expect(viewer.socket.readyState).toBe(WebSocket.OPEN);
        await waitFor(() => app.commandCount('Page.startScreencast') >= 1, 'relay startScreencast');

        app.emitFrame(attachmentId, Buffer.from([0xff, 0xd8, 0x01, 0xff, 0xd9]));
        const first = await waitFor(() => viewer.frames.shift(), 'first relay frame');
        expect(first.url).toBe('https://relay.test/home');
        expect(first.crop).toEqual({ x: 0, y: 0, width: 700, height: 500 });
        expect(first.data[0]).toBe(0xff);
        viewer.ack(first);

        // Click arrives at app and returns `control-result` ok.
        viewer.socket.send(
            encodeHostedBrowserStreamMessage({
                type: 'control',
                version: STREAM_VERSION,
                id: 1,
                inputEpoch: 0,
                revision: first.revision,
                action: { sessionId, action: 'click', x: 0.5, y: 0.5 },
            })
        );
        expect(await waitFor(() => viewer.messages.shift(), 'relay click result')).toMatchObject({
            type: 'control-result',
            id: 1,
            status: 'ok',
        });
        expect(app.commandCount('Input.dispatchMouseEvent')).toBe(2);

        // Size change from app reaches relay viewer and invalidates old revision.
        const castsBeforeSize = app.commandCount('Page.startScreencast');
        app.emitSize(attachmentId, { width: 1024, height: 640, viewport: null });
        await waitFor(() => app.commandCount('Page.startScreencast') > castsBeforeSize, 'relay size recapture');
        app.emitFrame(attachmentId, Buffer.from([0xff, 0xd8, 0x02, 0xff, 0xd9]));
        const resized = await waitFor(() => viewer.frames.shift(), 'resized relay frame');
        expect(resized.crop).toEqual({ x: 0, y: 0, width: 1024, height: 640 });
        expect(resized.revision).toBeGreaterThan(first.revision);
        viewer.ack(resized);

        // `detached` from app ends the relay stream cleanly with `{ type: 'end', reason: 'unavailable' }`.
        app.emitDetached(attachmentId);
        expect(await waitFor(() => viewer.messages.shift(), 'end message on detached')).toMatchObject({
            type: 'end',
            reason: 'unavailable',
        });
        await waitFor(() => viewer.socket.readyState === WebSocket.CLOSED, 'viewer closed after detached');

        // Open a new tab through the relay, stream it, then drop the app connection.
        const openedSessionId = crypto.randomUUID();
        const relayOpen = await f.remote(f.client.token, tabsPath, 'POST', {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                action: 'open',
                sessionId: openedSessionId,
                url: 'https://relay.test/new-tab',
            }),
        });
        expect(relayOpen.status).toBe(200);
        const { tabId: newTabId } = (await relayOpen.json()) as { tabId: string };
        const viewer2 = await openRelayStream(spaceA.id, openedSessionId);
        expect(viewer2.socket.readyState).toBe(WebSocket.OPEN);
        app.close();
        expect(await waitFor(() => viewer2.messages.shift(), 'end message on app loss')).toMatchObject({
            type: 'end',
            reason: 'unavailable',
        });
        await waitFor(() => viewer2.socket.readyState === WebSocket.CLOSED, 'viewer closed after app loss');
        expect(await (await f.remote(f.client.token, tabsPath)).json()).toEqual({ state: 'closed' });

        // Reconnect app, attach, close session via browser-preview -> detaches without closing tab.
        const app2 = await connectFakeApp(f.h.daemon.info.port, f.h.daemon.info.token, {
            initialTabs: [
                {
                    tab: {
                        tabId: 'tab_reconnected',
                        url: 'https://relay.test/reconnected',
                        title: 'Reconnected',
                        selected: true,
                        controlled: false,
                    },
                    spaceId: spaceA.id,
                    frameId: 'frame_reconnected',
                    url: 'https://relay.test/reconnected',
                    size: { width: 700, height: 500, viewport: null },
                    allowClose: true,
                    closed: false,
                },
            ],
        });
        expect(newTabId).toBeString();
        const detachSessionId = crypto.randomUUID();
        expect(
            (
                await f.remote(f.client.token, tabsPath, 'POST', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ action: 'attach', sessionId: detachSessionId, tabId: 'tab_reconnected' }),
                })
            ).status
        ).toBe(200);
        const detachAtt = app2.attachmentOf('tab_reconnected')!;
        expect(
            (
                await f.remote(f.client.token, previewPath, 'POST', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ action: 'close', sessionId: detachSessionId }),
                })
            ).status
        ).toBe(200);
        await waitFor(() => app2.detachedIds.includes(detachAtt), 'relay viewer close sends detach');
        expect(app2.tabs.get('tab_reconnected')?.closed).toBe(false);

        // Revoking enrollment / access sends `detach` and closes the active relay viewer.
        const revokeSessionId = crypto.randomUUID();
        expect(
            (
                await f.remote(f.client.token, tabsPath, 'POST', {
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ action: 'attach', sessionId: revokeSessionId, tabId: 'tab_reconnected' }),
                })
            ).status
        ).toBe(200);
        const revokeAtt = app2.attachmentOf('tab_reconnected')!;
        const revokedViewer = await openRelayStream(spaceA.id, revokeSessionId);
        expect(revokedViewer.socket.readyState).toBe(WebSocket.OPEN);
        expect(
            (
                await f.h.fetch(`/v1/backend-worker/memberships/${encodeURIComponent(f.backendId)}`, {
                    method: 'DELETE',
                })
            ).status
        ).toBe(200);
        await waitFor(() => app2.detachedIds.includes(revokeAtt), 'enrollment revocation sends detach');
        await waitFor(() => revokedViewer.socket.readyState === WebSocket.CLOSED, 'revoked relay viewer closed');
        expect(app2.tabs.get('tab_reconnected')?.closed).toBe(false);
    }, 20_000);
});
