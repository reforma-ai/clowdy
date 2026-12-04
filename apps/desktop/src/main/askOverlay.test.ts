import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import {
    ASK_OVERLAY_NAME,
    ASK_OVERLAY_URL,
    allowAskOverlay,
    attachAskOverlay,
    registerAskOverlayIpc,
} from './askOverlay';

function fixture(id: number) {
    const contents = Object.assign(new EventEmitter(), { id, mainFrame: { url: 'app://clowdy/' } });
    const parent = Object.assign(new EventEmitter(), {
        webContents: contents,
        isDestroyed: () => false,
        isMinimized: () => false,
        isVisible: () => true,
        getContentBounds: () => ({ x: 100, y: 200, width: 800, height: 600 }),
        getContentSize: () => [800, 600],
    });
    const child = Object.assign(new EventEmitter(), {
        webContents: new EventEmitter(),
        isDestroyed: () => false,
        isVisible: () => false,
        setBounds: vi.fn(),
        showInactive: vi.fn(),
        hide: vi.fn(),
        destroy: vi.fn(),
    });
    attachAskOverlay(parent as never);
    let invoke: (event: unknown, bounds: unknown) => void = () => {};
    registerAskOverlayIpc({
        handle: (_channel: string, callback: typeof invoke) => {
            invoke = callback;
        },
    } as never);
    return { parent, contents, child, event: { sender: contents, senderFrame: contents.mainFrame }, invoke };
}

describe('native Ask window', () => {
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
});
