// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserWelcome } from './BrowserWelcome';
import { watchBrowserBounds } from './browserBounds';

import type { BrowserBounds } from '../../../shared/browser';

let callbacks: Map<number, FrameRequestCallback>;
let frameId: number;
let resize: (() => void) | undefined;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function rect(left: number, top: number, width: number, height: number): DOMRect {
    return {
        left,
        top,
        right: left + width,
        bottom: top + height,
        x: left,
        y: top,
        width,
        height,
        toJSON: () => ({}),
    } as DOMRect;
}

function flushFrame(): void {
    const pending = [...callbacks.values()];
    callbacks.clear();
    for (const callback of pending) callback(0);
}

beforeEach(() => {
    callbacks = new Map();
    frameId = 0;
    resize = undefined;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
        const id = ++frameId;
        callbacks.set(id, callback);
        return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => callbacks.delete(id));
    vi.stubGlobal(
        'ResizeObserver',
        class {
            constructor(callback: () => void) {
                resize = callback;
            }
            observe() {}
            disconnect() {}
        }
    );
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
});

afterEach(() => {
    document.body.replaceChildren();
    vi.unstubAllGlobals();
});

describe('browser view bounds', () => {
    it('hides the native page while the browser import offer covers it and restores it on dismissal', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(400, 100, 300, 400);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const root = createRoot(host);
        await act(async () =>
            root.render(createElement(BrowserWelcome, { isOpen: true, onLater() {}, onImport() {} }))
        );
        const overlay = host.querySelector('section')!;
        overlay.getBoundingClientRect = () => rect(400, 100, 300, 400);
        await Promise.resolve();
        flushFrame();
        await act(async () => root.unmount());
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([
            { x: 400, y: 100, width: 300, height: 400 },
            null,
            { x: 400, y: 100, width: 300, height: 400 },
        ]);
        stop();
    });

    it('hides the native page for an app overlay and restores it after the overlay closes', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(400, 100, 300, 400);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const overlay = document.createElement('div');
        overlay.setAttribute('data-modal-overlay', '');
        overlay.getBoundingClientRect = () => rect(0, 0, 1000, 800);
        document.body.append(overlay);
        await Promise.resolve();
        flushFrame();
        overlay.remove();
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([
            { x: 400, y: 100, width: 300, height: 400 },
            null,
            { x: 400, y: 100, width: 300, height: 400 },
        ]);
        stop();
    });

    it('keeps the page width while Ask opens and closes', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(100, 100, 600, 400);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const overlay = document.createElement('div');
        overlay.setAttribute('data-browser-overlay', '');
        overlay.getBoundingClientRect = () => rect(500, 300, 300, 300);
        document.body.append(overlay);
        await Promise.resolve();
        flushFrame();
        overlay.remove();
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([{ x: 100, y: 100, width: 600, height: 400 }]);
        stop();
    });

    it('keeps the full page width when Ask is in its native child window', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(100, 100, 600, 400);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const native = document.createElement('div');
        native.setAttribute('data-native-overlay', '');
        native.getBoundingClientRect = () => rect(500, 300, 300, 300);
        document.body.append(native);
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([{ x: 100, y: 100, width: 600, height: 400 }]);
        stop();
    });

    it('updates for resizing and leaves no repeating animation frame while idle', () => {
        const host = document.createElement('div');
        let width = 300;
        host.getBoundingClientRect = () => rect(400, 100, width, 400);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        expect(callbacks.size).toBe(0);
        width = 250;
        resize?.();
        flushFrame();
        expect(states).toEqual([
            { x: 400, y: 100, width: 300, height: 400 },
            { x: 400, y: 100, width: 250, height: 400 },
        ]);
        expect(callbacks.size).toBe(0);
        stop();
    });
});
