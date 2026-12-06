import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ screen: { getCursorScreenPoint: () => ({ x: 730, y: 210 }) } }));

import { IPC_CHANNELS } from '../shared/bridge';
import {
    ASK_OVERLAY_NAME,
    ASK_OVERLAY_URL,
    allowAskOverlay,
    attachAskOverlay,
    registerAskOverlayIpc,
} from './askOverlay';

function fixture(id: number, zoom = 1) {
    const contents = Object.assign(new EventEmitter(), {
        id,
        mainFrame: { url: 'app://clowdy/' },
        getZoomFactor: () => zoom,
    });
    const parent = Object.assign(new EventEmitter(), {
        webContents: contents,
        isDestroyed: () => false,
        isMinimized: () => false,
        isVisible: () => true,
        isFocused: vi.fn(() => false),
        getContentBounds: () => ({ x: 100, y: 200, width: 800, height: 600 }),
        getContentSize: () => [800, 600],
    });
    const child = Object.assign(new EventEmitter(), {
        webContents: Object.assign(new EventEmitter(), { setZoomFactor: vi.fn() }),
        isDestroyed: () => false,
        isVisible: vi.fn(() => false),
        isFocused: vi.fn(() => false),
        setBounds: vi.fn(),
        showInactive: vi.fn(),
        focus: vi.fn(),
        hide: vi.fn(),
        destroy: vi.fn(),
        setIgnoreMouseEvents: vi.fn(),
    });
    attachAskOverlay(parent as never);
    const handlers = new Map<string, (...args: any[]) => void>();
    let cursor: (event: { sender: typeof contents; senderFrame: unknown; returnValue?: unknown }) => void = () => {};
    registerAskOverlayIpc({
        on: (_channel: string, callback: typeof cursor) => {
            cursor = callback;
        },
        handle: (channel: string, callback: (...args: any[]) => void) => {
            handlers.set(channel, callback);
        },
    } as never);
    return {
        parent,
        contents,
        child,
        event: { sender: contents, senderFrame: contents.mainFrame },
        invoke: handlers.get(IPC_CHANNELS.askOverlayBounds)!,
        surface: handlers.get(IPC_CHANNELS.surfaceOverlayBounds)!,
        cursor,
    };
}

describe('native Ask window', () => {
    it('keeps bounded surfaces separate from Ask and from other windows', () => {
        const first = fixture(410);
        const second = fixture(411);
        const id = '9a72820f-f986-44aa-9b99-2fbd119c4100';
        const name = `clowdy-surface-${id}`;
        expect(allowAskOverlay(first.contents as never, ASK_OVERLAY_URL, name)?.action).toBe('allow');
        expect(allowAskOverlay(first.contents as never, ASK_OVERLAY_URL, name)).toBeUndefined();
        expect(allowAskOverlay(first.contents as never, ASK_OVERLAY_URL, 'clowdy-surface-bad')).toBeUndefined();
        expect(() => second.surface(second.event, id, null)).toThrow();
        first.surface(first.event, id, { x: 20, y: 30, width: 100, height: 80 }, { ignoreMouseEvents: true });
        first.contents.emit('did-create-window', first.child, { frameName: name });
        expect(first.child.setBounds).toHaveBeenCalledWith({ x: 120, y: 230, width: 100, height: 80 });
        expect(first.child.setIgnoreMouseEvents).toHaveBeenCalledWith(true, { forward: true });
        expect(allowAskOverlay(first.contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME)?.action).toBe('allow');
        first.parent.emit('sheet-begin');
        expect(first.child.hide).toHaveBeenCalled();
        first.parent.emit('sheet-end');
        first.surface(first.event, id, null);
        expect(first.child.hide).toHaveBeenCalled();
        first.contents.emit('did-start-navigation', {}, 'app://clowdy/', false, true);
        expect(first.child.destroy).toHaveBeenCalledOnce();
        first.parent.emit('closed');
        second.parent.emit('closed');
    });
    it('focuses an interactive surface once only when the owning app is focused', () => {
        const { parent, contents, child, event, surface } = fixture(412);
        const id = '9a72820f-f986-44aa-9b99-2fbd119c4100';
        const name = `clowdy-surface-${id}`;
        const bounds = { x: 20, y: 30, width: 100, height: 80 };
        allowAskOverlay(contents as never, ASK_OVERLAY_URL, name);
        contents.emit('did-create-window', child, { frameName: name });
        child.isVisible.mockReturnValue(true);
        parent.isFocused.mockReturnValue(true);
        surface(event, id, bounds, { focusOnShow: true });
        surface(event, id, { ...bounds, x: 40 }, { focusOnShow: true });
        expect(child.focus).toHaveBeenCalledOnce();
        parent.emit('closed');
    });

    it('provides the screen cursor only to the owning trusted app while its child exists', () => {
        const { parent, contents, child, event, cursor } = fixture(406, 1.25);
        const before = { ...event, returnValue: undefined as unknown };
        cursor(before);
        expect(before.returnValue).toBeNull();
        allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME);
        contents.emit('did-create-window', child);
        const hidden = { ...event, returnValue: undefined as unknown };
        cursor(hidden);
        expect(hidden.returnValue).toBeNull();
        child.isVisible.mockReturnValue(true);
        const unfocused = { ...event, returnValue: undefined as unknown };
        cursor(unfocused);
        expect(unfocused.returnValue).toBeNull();
        child.isFocused.mockReturnValue(true);
        const trusted = { ...event, returnValue: undefined as unknown };
        cursor(trusted);
        expect(trusted.returnValue).toEqual({ x: 730, y: 210, zoom: 1.25 });
        child.isFocused.mockReturnValue(false);
        parent.isFocused.mockReturnValue(true);
        const parentFocused = { ...event, returnValue: undefined as unknown };
        cursor(parentFocused);
        expect(parentFocused.returnValue).toEqual({ x: 730, y: 210, zoom: 1.25 });
        const untrusted = { ...event, senderFrame: { url: 'https://evil.test' }, returnValue: undefined as unknown };
        cursor(untrusted);
        expect(untrusted.returnValue).toBeNull();
        parent.emit('closed');
    });
    it('allows one exact child of a registered app window and rejects other popup requests', () => {
        const { parent, contents, child } = fixture(401);
        expect(allowAskOverlay(contents as never, 'https://example.com/', ASK_OVERLAY_NAME)).toBeUndefined();
        expect(allowAskOverlay(contents as never, ASK_OVERLAY_URL, 'other')).toBeUndefined();
        expect(allowAskOverlay({ id: 402 } as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME)).toBeUndefined();
        expect(allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME)?.action).toBe('allow');
        expect(allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME)).toBeUndefined();
        contents.emit('did-create-window', child);
        expect(allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME)).toBeUndefined();
        parent.emit('closed');
    });

    it('positions and hides a child, rejects out-of-window bounds and closes it on navigation', () => {
        const { parent, contents, child, event, invoke } = fixture(403);
        allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME);
        contents.emit('did-create-window', child);
        invoke(event, { x: 20, y: 30, width: 300, height: 400 });
        expect(child.setBounds).toHaveBeenLastCalledWith({ x: 120, y: 230, width: 300, height: 400 });
        expect(child.showInactive).toHaveBeenCalled();
        parent.emit('move');
        expect(child.setBounds).toHaveBeenCalledTimes(2);
        child.hide.mockClear();
        child.showInactive.mockClear();
        parent.emit('sheet-begin');
        expect(child.hide).toHaveBeenCalledOnce();
        invoke(event, { x: 20, y: 30, width: 300, height: 400 });
        expect(child.showInactive).not.toHaveBeenCalled();
        parent.emit('sheet-end');
        expect(child.showInactive).toHaveBeenCalledOnce();
        expect(() => invoke(event, { x: -1, y: 0, width: 300, height: 400 })).toThrow();
        expect(() => invoke({ ...event, senderFrame: { url: 'https://evil.test' } }, null)).toThrow();
        invoke(event, null);
        expect(child.hide).toHaveBeenCalled();
        contents.emit('did-start-navigation', {}, 'app://clowdy/#modal', true, true);
        expect(child.destroy).not.toHaveBeenCalled();
        contents.emit('did-start-navigation', {}, 'app://clowdy/', false, true);
        expect(child.destroy).toHaveBeenCalledOnce();
        parent.emit('closed');
    });

    it.each([
        { zoom: 0.8, x: 999, y: 749 },
        { zoom: 1.25, x: 639, y: 479 },
    ])('clips fractional zoom rounding at the window edge for $zoom', ({ zoom, x, y }) => {
        const { parent, contents, child, event, invoke } = fixture(405, zoom);
        allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME);
        contents.emit('did-create-window', child);
        invoke(event, { x, y, width: 1, height: 1 });
        expect(child.setBounds).toHaveBeenLastCalledWith({ x: 899, y: 799, width: 1, height: 1 });
        expect(() => invoke(event, { x, y, width: 2, height: 1 })).toThrow();
        parent.emit('closed');
    });

    it.each([
        {
            zoom: 0.8,
            bounds: { x: 250, y: 125, width: 500, height: 500 },
            expected: { x: 300, y: 300, width: 400, height: 400 },
        },
        {
            zoom: 1.25,
            bounds: { x: 160, y: 80, width: 320, height: 320 },
            expected: { x: 300, y: 300, width: 400, height: 400 },
        },
    ])('places and scales the child at zoom $zoom', ({ zoom, bounds, expected }) => {
        const { parent, contents, child, event, invoke } = fixture(404, zoom);
        allowAskOverlay(contents as never, ASK_OVERLAY_URL, ASK_OVERLAY_NAME);
        contents.emit('did-create-window', child);
        invoke(event, bounds);
        expect(child.setBounds).toHaveBeenLastCalledWith(expected);
        expect(child.webContents.setZoomFactor).toHaveBeenLastCalledWith(zoom);
        parent.emit('closed');
    });
});
