import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

import { closeBrowserContents, refuseAgentBeforeUnload } from './browserClose';

import type { WebContents } from 'electron';

it('waits for destruction before confirming close and preserves a pending request', async () => {
    const waiters = new Map<number, () => void>();
    const contents = Object.assign(new EventEmitter(), {
        id: 1,
        isDestroyed: () => false,
        debugger: { isAttached: () => false },
        close: vi.fn(),
    });
    const result = closeBrowserContents(contents as unknown as WebContents, waiters);
    expect(contents.close).toHaveBeenCalledWith({ waitForBeforeUnload: true });
    expect(() => closeBrowserContents(contents as unknown as WebContents, waiters)).toThrow('already closing');
    contents.emit('destroyed');
    await expect(result).resolves.toBe(true);
    expect(waiters.size).toBe(0);
});

it('reports a completed beforeunload refusal and permits a later attempt', async () => {
    const waiters = new Map<number, () => void>();
    const contents = Object.assign(new EventEmitter(), {
        id: 1,
        isDestroyed: () => false,
        debugger: { isAttached: () => false },
        close: vi.fn(),
    });
    const result = closeBrowserContents(contents as unknown as WebContents, waiters);
    waiters.get(1)?.();
    await expect(result).resolves.toBe(false);
    const retry = closeBrowserContents(contents as unknown as WebContents, waiters);
    contents.emit('destroyed');
    await expect(retry).resolves.toBe(true);
});

it('refuses a close if the debugger remains attached', () => {
    const close = vi.fn();
    const contents = { id: 1, isDestroyed: () => false, debugger: { isAttached: () => true }, close };
    expect(() => closeBrowserContents(contents as unknown as WebContents, new Map())).toThrow('debugger');
    expect(close).not.toHaveBeenCalled();
});

it('refuses an agent beforeunload without a dialog and waits for the renderer barrier', async () => {
    const waiters = new Map<number, () => void>();
    const barrier = Promise.withResolvers<void>();
    const contents = Object.assign(new EventEmitter(), {
        id: 1,
        isDestroyed: () => false,
        debugger: { isAttached: () => false },
        close: vi.fn(),
        executeJavaScript: vi.fn(() => barrier.promise),
    });
    const result = closeBrowserContents(contents as unknown as WebContents, waiters);
    expect(refuseAgentBeforeUnload(contents as unknown as WebContents, new Set([1]), waiters)).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(contents.executeJavaScript).toHaveBeenCalledWith('void 0');
    expect(waiters.has(1)).toBe(true);
    barrier.resolve();
    await expect(result).resolves.toBe(false);
    expect(refuseAgentBeforeUnload(contents as unknown as WebContents, new Set(), waiters)).toBe(false);
});

it.each(['rejected', 'thrown'])(
    'keeps the close pending after a %s renderer barrier until destruction',
    async failure => {
        const waiters = new Map<number, () => void>();
        const contents = Object.assign(new EventEmitter(), {
            id: 1,
            isDestroyed: () => false,
            debugger: { isAttached: () => false },
            close: vi.fn(),
            executeJavaScript: vi.fn(() => {
                if (failure === 'thrown') throw new Error('Renderer unavailable');
                return Promise.reject(new Error('Renderer unavailable'));
            }),
        });
        const result = closeBrowserContents(contents as unknown as WebContents, waiters);
        expect(refuseAgentBeforeUnload(contents as unknown as WebContents, new Set([1]), waiters)).toBe(true);
        await new Promise(resolve => setImmediate(resolve));
        await Promise.resolve();
        expect(waiters.has(1)).toBe(true);
        expect(() => closeBrowserContents(contents as unknown as WebContents, waiters)).toThrow('already closing');
        contents.emit('destroyed');
        await expect(result).resolves.toBe(true);
        expect(waiters.size).toBe(0);
    }
);

it('does not let a late renderer barrier complete a later close attempt', async () => {
    const waiters = new Map<number, () => void>();
    const firstBarrier = Promise.withResolvers<void>();
    const lateBarrier = Promise.withResolvers<void>();
    const contents = Object.assign(new EventEmitter(), {
        id: 1,
        isDestroyed: () => false,
        debugger: { isAttached: () => false },
        close: vi.fn(),
        executeJavaScript: vi.fn().mockReturnValueOnce(firstBarrier.promise).mockReturnValueOnce(lateBarrier.promise),
    });
    const first = closeBrowserContents(contents as unknown as WebContents, waiters);
    refuseAgentBeforeUnload(contents as unknown as WebContents, new Set([1]), waiters);
    refuseAgentBeforeUnload(contents as unknown as WebContents, new Set([1]), waiters);
    await new Promise(resolve => setImmediate(resolve));
    firstBarrier.resolve();
    await expect(first).resolves.toBe(false);
    const second = closeBrowserContents(contents as unknown as WebContents, waiters);
    lateBarrier.resolve();
    await Promise.resolve();
    expect(waiters.has(1)).toBe(true);
    contents.emit('destroyed');
    await expect(second).resolves.toBe(true);
});

it('keeps an uncertain synchronous close failure pending until destruction', async () => {
    const waiters = new Map<number, () => void>();
    const contents = Object.assign(new EventEmitter(), {
        id: 1,
        isDestroyed: () => false,
        debugger: { isAttached: () => false },
        close: vi.fn(() => {
            throw new Error('Close failed');
        }),
    });
    const result = closeBrowserContents(contents as unknown as WebContents, waiters);
    expect(waiters.has(1)).toBe(true);
    contents.emit('destroyed');
    await expect(result).resolves.toBe(true);
});
