// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { HostedStreamViewer, retainedHostedSession } from './hostedStreamViewer';

import type { HostedBrowserRequest, HostedBrowserTarget } from '@clowdy/protocol';
import type { HostedBrowserStreamControl, HostedBrowserStreamFrame } from '@clowdy/protocol/hostedBrowserStream';
import type { HostedBrowserStreamHandlers } from '../../daemon/hostedBrowserStream';
import type { PlaceRef, Transport } from '../../daemon/transport';

const first: HostedBrowserStreamFrame = {
    sequence: 1,
    revision: 0,
    format: 'jpeg',
    data: new Uint8Array([255, 216]),
    url: 'http://fixture/',
    controls: { canGoBack: false, canGoForward: true, viewport: null },
    crop: { x: 0, y: 0, width: 800, height: 600 },
};
const down = { action: 'pointer', phase: 'down', button: 'left', x: 0.1, y: 0.2 } as const;
const move = { action: 'pointer', phase: 'move', x: 0.3, y: 0.4 } as const;
const up = { ...down, phase: 'up' } as const;
const cancel = { action: 'pointer', phase: 'cancel' } as const;

let urls = 0;
beforeEach(() => {
    urls = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++urls}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

function fixture(
    options: { target?: HostedBrowserTarget; deviceAttachment?: boolean; place?: PlaceRef; transport?: Transport } = {}
) {
    const streams: { session: string; handlers: HostedBrowserStreamHandlers; close: ReturnType<typeof vi.fn> }[] = [];
    let id = 0;
    const acknowledge = vi.fn((_sequence: number) => true);
    const control = vi.fn(
        (_action: HostedBrowserStreamControl, _revision: number, _epoch: number): number | undefined => ++id
    );
    const request = vi.fn(async (_project: string, _action: HostedBrowserRequest) => ({}));
    const transport =
        options.transport ??
        ({
            hostedBrowser: request,
            hostedBrowserGeneration: 0,
        } as unknown as Transport);
    transport.openHostedBrowserStream = (_project, session, handlers) => {
        const stream = { session, handlers, close: vi.fn(), acknowledge, control };
        streams.push(stream);
        return stream;
    };
    const events = { onPage: vi.fn(), onSettled: vi.fn(), onError: vi.fn(), onDisarm: vi.fn() };
    const viewer = new HostedStreamViewer({
        transport,
        projectId: 'prj_fixture',
        scope: `${transport.hostedBrowserGeneration}|fixture`,
        target: options.target,
        deviceAttachment: options.deviceAttachment,
        place: options.place,
        events,
    });
    const image = document.createElement('img');
    const f = {
        viewer,
        events,
        transport,
        streams,
        acknowledge,
        control,
        request,
        image,
        receive: (next: Partial<HostedBrowserStreamFrame> = {}) =>
            streams.at(-1)!.handlers.onFrame({ ...first, ...next }),
        load: () => image.dispatchEvent(new Event('load')),
        /** Receives and paints. */
        show(next: Partial<HostedBrowserStreamFrame> = {}) {
            f.receive(next);
            f.load();
        },
        result: (result: number, status: 'ok' | 'conflict' = 'ok', inputEpoch = 0) =>
            streams.at(-1)!.handlers.onControlResult?.({
                type: 'control-result',
                version: 1,
                id: result,
                status,
                inputEpoch,
            }),
        sent: () =>
            control.mock.calls.map(([action]) =>
                action.action === 'pointer' ? action.phase : action.action === 'type' ? action.text : action.action
            ),
    };
    return f;
}

/** A viewer that shows a page. */
async function opened(options: Parameters<typeof fixture>[0] = {}) {
    const f = fixture(options);
    f.viewer.command({ action: 'open', url: first.url });
    await vi.waitFor(() => expect(f.streams).toHaveLength(1));
    f.viewer.surface(f.image);
    f.show();
    return f;
}

it('tells the panel about a page once, and paints its later pictures without it', async () => {
    const f = await opened();
    expect(f.events.onPage).toHaveBeenCalledTimes(1);
    for (let sequence = 2; sequence < 12; sequence++) f.show({ sequence });
    expect(f.events.onPage).toHaveBeenCalledTimes(1);
    expect(f.image.src).toBe('blob:11');
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(11);
    f.show({ sequence: 12, url: 'http://fixture/#next' });
    f.show({ sequence: 13, url: 'http://fixture/#next', favicon: 'data:icon' });
    f.show({ sequence: 14, url: 'http://fixture/#next' });
    f.show({ sequence: 15, url: 'http://fixture/#next', favicon: null });
    expect(f.events.onPage.mock.calls.map(([page]) => [page.url, page.favicon])).toEqual([
        ['http://fixture/', undefined],
        ['http://fixture/#next', undefined],
        ['http://fixture/#next', 'data:icon'],
        ['http://fixture/#next', undefined],
    ]);
});

it('decodes one picture at a time and skips to the newest', async () => {
    const f = await opened();
    f.acknowledge.mockClear();
    for (const sequence of [2, 3, 4]) f.receive({ sequence });
    expect(f.image.src).toBe('blob:2');
    expect(f.acknowledge).not.toHaveBeenCalled();
    f.load();
    expect(f.image.src).toBe('blob:3');
    f.load();
    expect(f.acknowledge.mock.calls).toEqual([[2], [4]]);
});

it('does not hold the device back before the panel has an element', async () => {
    const f = fixture();
    f.viewer.command({ action: 'open', url: first.url });
    await vi.waitFor(() => expect(f.streams).toHaveLength(1));
    f.receive();
    expect(f.acknowledge).toHaveBeenCalledWith(1);
    expect(f.viewer.pointer(down)).toBe(false);
    f.viewer.surface(f.image);
    f.load();
    expect(f.viewer.pointer(down)).toBe(true);
});

it('fails on a picture that cannot be decoded', async () => {
    const f = await opened();
    f.receive({ sequence: 2 });
    f.image.dispatchEvent(new Event('error'));
    expect(f.events.onError).toHaveBeenCalledTimes(1);
    expect(f.streams[0]!.close).toHaveBeenCalled();
});

it('comes back to the page it left open, and a closed page is gone', async () => {
    const f = await opened();
    const { session } = f.streams[0]!;
    f.viewer.detach();
    expect(retainedHostedSession(f.transport, '0|fixture')).toMatchObject({ sessionId: session, url: first.url });
    const again = fixture({ transport: f.transport });
    expect(again.streams.map(stream => stream.session)).toEqual([session]);
    expect(f.request).toHaveBeenCalledTimes(1);
    again.viewer.close();
    expect(f.request.mock.calls.at(-1)![1]).toEqual({ action: 'close', sessionId: session });
    expect(fixture({ transport: f.transport }).streams).toHaveLength(0);
});

it('ignores a stream after the panel left or the account changed', async () => {
    const f = await opened();
    f.events.onPage.mockClear();
    Object.assign(f.transport, { hostedBrowserGeneration: 1 });
    f.receive({ sequence: 2, url: 'http://fixture/late' });
    f.viewer.detach();
    f.receive({ sequence: 3, url: 'http://fixture/later' });
    expect(f.events.onPage).not.toHaveBeenCalled();
    expect(retainedHostedSession(f.transport, '0|fixture')).toBeUndefined();
    f.viewer.close();
    expect(f.request).toHaveBeenCalledTimes(1);
});

it('reports a page that finished opening after the connection was replaced', async () => {
    const f = fixture();
    f.viewer.command({ action: 'open', url: first.url });
    Object.assign(f.transport, { hostedBrowserGeneration: 1 });
    await vi.waitFor(() => expect(f.events.onError).toHaveBeenCalledTimes(1));
    expect(f.streams).toHaveLength(0);
});

it('opens a new session after a failure and releases the one that may still run', async () => {
    const f = await opened();
    const old = f.streams[0]!;
    old.handlers.onError(new Error('Disconnected'));
    expect(f.events.onError).toHaveBeenCalledTimes(1);
    expect(f.viewer.pointer(down)).toBe(false);
    f.viewer.command({ action: 'reload' });
    f.viewer.command({ action: 'open', url: first.url });
    await vi.waitFor(() => expect(f.streams).toHaveLength(2));
    expect(f.streams[1]!.session).not.toBe(old.session);
    expect(f.request.mock.calls.map(([, action]) => [action.action, action.sessionId])).toEqual([
        ['open', old.session],
        ['close', old.session],
        ['open', f.streams[1]!.session],
    ]);
    old.handlers.onError(new Error('Late'));
    expect(f.events.onError).toHaveBeenCalledTimes(1);
    f.show();
    expect(f.viewer.pointer(down)).toBe(true);
});

it("attaches to an agent's tab without opening, keeping or closing it", async () => {
    const target = { sessionId: 'agent-session', tabId: 'agent-tab', url: first.url };
    const f = fixture({ target });
    expect(f.streams[0]!.session).toBe('agent-session');
    f.streams[0]!.handlers.onError(new Error('Disconnected'));
    f.viewer.command({ action: 'open', url: first.url });
    expect(f.streams.map(stream => stream.session)).toEqual(['agent-session', 'agent-session']);
    f.viewer.detach();
    expect(f.request).not.toHaveBeenCalled();
    expect(retainedHostedSession(f.transport, '0|fixture')).toBeUndefined();
});

it('opens and selects a scoped page in its worktree', async () => {
    const place = { folderId: 'folder', workspaceId: 'worktree' };
    const select = vi.fn(async () => ({ generation: 'selection' }));
    const create = vi.fn(async (_project: string, request: { sessionId: string; url: string }) => ({
        sessionId: request.sessionId,
        tabId: 'manual-tab',
        url: request.url,
    }));
    const request = vi.fn();
    const f = fixture({
        place,
        transport: {
            hostedBrowser: request,
            hostedBrowserGeneration: 0,
            capabilities: { hostedBrowserTargets: true },
            openHostedBrowserTarget: create,
            selectHostedBrowserTarget: select,
        } as unknown as Transport,
    });
    f.viewer.command({ action: 'open', url: first.url });
    await vi.waitFor(() => expect(f.streams).toHaveLength(1));
    const { session: sessionId } = f.streams[0]!;
    expect(create.mock.calls[0]![1]).toEqual({ sessionId, url: first.url, place });
    expect(select).toHaveBeenCalledWith('prj_fixture', { sessionId, tabId: 'manual-tab', place }, expect.anything());
    expect(request).not.toHaveBeenCalled();
});

it('sends input in order without waiting for results or pictures', async () => {
    const f = await opened();
    f.viewer.pointer(down);
    f.viewer.pointer(up);
    f.viewer.keyboard({ action: 'type', text: 'Hello 世界🙂' });
    f.viewer.keyboard({ action: 'key', key: 'Backspace' });
    f.viewer.pointer({ action: 'wheel', x: 0.5, y: 0.5, deltaX: 0, deltaY: 40 });
    expect(f.sent()).toEqual(['down', 'up', 'Hello 世界🙂', 'key', 'wheel']);
    expect(f.control.mock.calls.every(([, revision, epoch]) => revision === 0 && epoch === 0)).toBe(true);
});

it('joins moves and wheels that wait for the window, and nothing across other input', async () => {
    const f = await opened();
    for (let i = 0; i < 15; i++) f.viewer.keyboard({ action: 'type', text: `${i}` });
    expect(f.control).toHaveBeenCalledTimes(15);
    f.viewer.pointer(move);
    f.viewer.pointer({ ...move, x: 0.9 });
    f.viewer.pointer({ action: 'wheel', x: 0.5, y: 0.5, deltaX: 30, deltaY: 50 });
    f.viewer.pointer({ action: 'wheel', x: 0.5, y: 0.5, deltaX: 70, deltaY: -20 });
    f.viewer.keyboard({ action: 'key', key: 'Enter' });
    expect(f.control).toHaveBeenCalledTimes(15);
    for (let id = 1; id <= 3; id++) f.result(id);
    expect(f.control.mock.calls.slice(15).map(([action]) => action)).toEqual([
        expect.objectContaining({ phase: 'move', x: 0.9 }),
        expect.objectContaining({ action: 'wheel', deltaX: 100, deltaY: 30 }),
        expect.objectContaining({ action: 'key', key: 'Enter' }),
    ]);
});

it('splits long text between characters, and drops more than it can hold', async () => {
    const f = await opened();
    expect(f.viewer.keyboard({ action: 'type', text: '🙂'.repeat(600) })).toBe(true);
    expect(f.sent()).toEqual(['🙂'.repeat(512), '🙂'.repeat(88)]);
    expect(f.viewer.keyboard({ action: 'type', text: 'x'.repeat(9000) })).toBe(false);
    expect(f.events.onDisarm).toHaveBeenCalledTimes(1);
    expect(f.control).toHaveBeenCalledTimes(2);
});

it('after a refusal waits for every result, then goes on in the new epoch', async () => {
    const f = await opened();
    f.viewer.pointer(down);
    f.viewer.pointer(up);
    f.viewer.keyboard({ action: 'type', text: 'tail' });
    f.result(1, 'conflict', 1);
    expect(f.events.onDisarm).toHaveBeenCalledTimes(1);
    expect(f.viewer.keyboard({ action: 'type', text: 'early' })).toBe(false);
    f.result(2, 'conflict', 1);
    expect(f.viewer.pointer(down)).toBe(false);
    f.result(3, 'conflict', 1);
    expect(f.viewer.pointer(down)).toBe(true);
    expect(f.control.mock.calls.at(-1)).toEqual([expect.objectContaining({ phase: 'down' }), 0, 1]);
});

it('cancels a held button even when the window is full, and leaves a finished click alone', async () => {
    const f = await opened();
    f.viewer.pointer(down);
    f.viewer.pointer(up);
    f.viewer.pointer(cancel);
    expect(f.sent()).toEqual(['down', 'up']);
    f.viewer.pointer(down);
    for (let i = 0; i < 20; i++) f.viewer.keyboard({ action: 'key', key: 'Tab' });
    f.viewer.pointer(cancel);
    expect(f.control).toHaveBeenCalledTimes(16);
    expect(f.sent().at(-1)).toBe('cancel');
    expect(f.viewer.pointer(up)).toBe(false);
    for (let id = 1; id <= 16; id++) f.result(id, 'ok', 1);
    expect(f.control).toHaveBeenCalledTimes(16);
    expect(f.viewer.pointer(down)).toBe(true);
});

it('drops input meant for the page before', async () => {
    const f = await opened();
    f.viewer.pointer(down);
    f.receive({ sequence: 2, revision: 1 });
    expect(f.sent()).toEqual(['down', 'cancel']);
    expect(f.events.onDisarm).toHaveBeenCalledTimes(1);
    expect(f.viewer.keyboard({ action: 'type', text: 'too early' })).toBe(false);
    f.result(1, 'conflict', 1);
    f.result(2, 'ok', 1);
    f.load();
    expect(f.viewer.keyboard({ action: 'type', text: 'on the new page' })).toBe(true);
    expect(f.control.mock.calls.at(-1)!.slice(1)).toEqual([1, 1]);
});

it('takes no input while the page changes, and only the last command waits', async () => {
    const f = await opened();
    f.viewer.command({ action: 'reload' });
    expect(f.viewer.pointer(down)).toBe(false);
    f.viewer.command({ action: 'back' });
    f.viewer.command({ action: 'open', url: 'http://fixture/next' });
    expect(f.sent()).toEqual(['reload']);
    f.result(1);
    expect(f.events.onSettled).toHaveBeenCalledTimes(1);
    expect(f.sent()).toEqual(['reload', 'open']);
    f.result(2);
    // The panel cleared itself for the address, so even the same page is news to it.
    f.events.onPage.mockClear();
    f.show({ sequence: 2 });
    expect(f.events.onPage).toHaveBeenCalledTimes(1);
});

it('sends an address even when the picture it replaces was never painted', async () => {
    const f = await opened();
    f.receive({ sequence: 2, revision: 1 });
    f.viewer.command({ action: 'open', url: 'http://fixture/next' });
    f.viewer.surface(null);
    expect(f.sent()).toEqual(['open']);
});

it('does not take a late picture of the old page for the address just entered', async () => {
    const f = await opened();
    f.events.onPage.mockClear();
    f.viewer.command({ action: 'open', url: 'http://other/' });
    f.show({ sequence: 2 });
    expect(f.events.onPage).not.toHaveBeenCalled();
    f.show({ sequence: 3, revision: 1, url: 'http://other/' });
    expect(f.events.onPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: 'http://other/' }));

    // The address was refused, so the page that stayed comes back.
    f.result(1);
    f.events.onPage.mockClear();
    f.viewer.command({ action: 'open', url: 'http://refused/' });
    f.show({ sequence: 4, revision: 1, url: 'http://other/' });
    expect(f.events.onPage).not.toHaveBeenCalled();
    f.result(2, 'conflict', 1);
    expect(f.events.onPage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ url: 'http://other/' }));
});

it('gives the page the size of the panel and waits for a picture of it', async () => {
    const f = fixture();
    f.viewer.resize({ width: 650, height: 602 });
    f.viewer.command({ action: 'open', url: first.url });
    await vi.waitFor(() => expect(f.streams).toHaveLength(1));
    f.viewer.surface(f.image);
    f.show();
    f.viewer.resize({ width: 420, height: 602 });
    f.viewer.resize({ width: 320, height: 602 });
    f.result(1);
    const sizes = () => f.control.mock.calls.map(([action]) => 'autoSize' in action && action.autoSize);
    expect(sizes()).toEqual([
        { width: 650, height: 602 },
        { width: 320, height: 602 },
    ]);
    f.result(2);
    expect(f.viewer.pointer(down)).toBe(false);
    f.show({ sequence: 2, revision: 2, crop: { x: 0, y: 0, width: 320, height: 602 } });
    expect(f.viewer.pointer(down)).toBe(true);
    expect(f.control).toHaveBeenCalledTimes(3);
});

it('keeps an emulated device while the panel resizes, and leaves it for the measured size', async () => {
    const f = await opened();
    const viewport = { width: 390, height: 844, deviceScaleFactor: 3, mobile: true };
    f.show({ sequence: 2, controls: { ...first.controls, viewport } });
    f.viewer.resize({ width: 320, height: 602 });
    expect(f.control).not.toHaveBeenCalled();
    f.viewer.command({ action: 'viewport', viewport: null });
    expect(f.control.mock.calls[0]![0]).toMatchObject({ viewport: null, autoSize: { width: 320, height: 602 } });
});

it('fits an app tab that keeps its size and accepts changes in its size without a resize loop', async () => {
    const f = fixture({
        deviceAttachment: true,
        target: { sessionId: crypto.randomUUID(), tabId: 'native', url: first.url },
    });
    f.viewer.surface(f.image);
    f.show();
    f.viewer.resize({ width: 320, height: 602 });
    f.result(1);
    f.show({ sequence: 2, revision: 1, crop: { x: 0, y: 0, width: 1200, height: 800 } });
    expect(f.control.mock.calls.filter(([action]) => action.action === 'viewport')).toHaveLength(1);
    expect(f.viewer.pointer(down)).toBe(true);
    f.result(2);
    f.show({ sequence: 3, revision: 2, crop: { x: 0, y: 0, width: 600, height: 1000 } });
    expect(f.events.onDisarm).toHaveBeenCalled();
    f.result(3);
    expect(f.viewer.pointer(move)).toBe(true);
    expect(f.control.mock.calls.filter(([action]) => action.action === 'viewport')).toHaveLength(1);
    f.viewer.detach();
    expect(retainedHostedSession(f.transport, '0|fixture')).toBeUndefined();
});
