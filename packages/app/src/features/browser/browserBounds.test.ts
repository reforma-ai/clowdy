// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserWelcome } from './BrowserWelcome';
import { watchBrowserBounds } from './browserBounds';

import type { BrowserBounds } from '../../bridge/browser';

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
    it('hides a preview whenever a scrolling ancestor clips any part of it', () => {
        const dock = document.createElement('div');
        dock.style.overflow = 'auto';
        dock.getBoundingClientRect = () => rect(100, 100, 200, 200);
        Object.defineProperties(dock, { clientWidth: { value: 200 }, clientHeight: { value: 200 } });
        const host = document.createElement('div');
        let top = 120;
        host.getBoundingClientRect = () => rect(120, top, 100, 90);
        dock.append(host);
        document.body.append(dock);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds), { requireFullyVisible: true });
        flushFrame();
        top = 95;
        document.dispatchEvent(new Event('scroll'));
        flushFrame();
        top = 120;
        document.dispatchEvent(new Event('scroll'));
        flushFrame();
        expect(states).toEqual([
            { x: 120, y: 120, width: 100, height: 90 },
            null,
            { x: 120, y: 120, width: 100, height: 90 },
        ]);
        stop();
    });
    it('keeps the native page hidden until the opening panel animation finishes', () => {
        const panel = document.createElement('div');
        panel.setAttribute('data-side-panel', '');
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(400, 100, 300, 400);
        panel.append(host);
        document.body.append(panel);
        let running = true;
        panel.getAnimations = () => (running ? [{ playState: 'running', pending: false } as Animation] : []);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        expect(states).toEqual([null]);
        running = false;
        flushFrame();
        expect(states).toEqual([null, { x: 400, y: 100, width: 300, height: 400 }]);
        stop();
    });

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

    it('says the page is hidden only because something covers it, so a picture can stand in its place', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(400, 100, 300, 400);
        document.body.append(host);
        const reports: [BrowserBounds | null, boolean][] = [];
        const stop = watchBrowserBounds(host, (bounds, covered) => reports.push([bounds, covered]));
        flushFrame();
        // The rail's tooltip, a menu and a dialog are all drawn by the window, over the page.
        for (const [attribute, value] of [
            ['role', 'tooltip'],
            ['role', 'menu'],
            ['data-modal-overlay', ''],
        ] as const) {
            const overlay = document.createElement('div');
            overlay.setAttribute(attribute, value);
            overlay.getBoundingClientRect = () => rect(380, 120, 100, 60);
            document.body.append(overlay);
            await Promise.resolve();
            flushFrame();
            overlay.remove();
            await Promise.resolve();
            flushFrame();
        }
        expect(reports).toEqual([
            [{ x: 400, y: 100, width: 300, height: 400 }, false],
            [null, true],
            [{ x: 400, y: 100, width: 300, height: 400 }, false],
            [null, true],
            [{ x: 400, y: 100, width: 300, height: 400 }, false],
            [null, true],
            [{ x: 400, y: 100, width: 300, height: 400 }, false],
        ]);
        stop();
    });

    it('gives no picture to a page that is hidden for another reason', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(400, 100, 300, 400);
        document.body.append(host);
        const reports: [BrowserBounds | null, boolean][] = [];
        const stop = watchBrowserBounds(host, (bounds, covered) => reports.push([bounds, covered]));
        flushFrame();
        // A card the panel draws in the page's place: the page behind it is blank.
        const card = document.createElement('section');
        card.setAttribute('data-browser-page-overlay', '');
        card.getBoundingClientRect = () => rect(400, 100, 300, 400);
        host.append(card);
        await Promise.resolve();
        flushFrame();
        // A window that is not visible shows nothing, covered or not.
        card.remove();
        const menu = document.createElement('div');
        menu.setAttribute('role', 'menu');
        menu.getBoundingClientRect = () => rect(380, 120, 100, 60);
        document.body.append(menu);
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        await Promise.resolve();
        flushFrame();
        expect(reports).toEqual([
            [{ x: 400, y: 100, width: 300, height: 400 }, false],
            [null, false],
        ]);
        stop();
    });

    it('restores the same bounds after a window is hidden without an animation frame', () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(400, 100, 300, 400);
        document.body.append(host);
        const reports: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => reports.push(bounds));
        flushFrame();

        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
        document.dispatchEvent(new Event('visibilitychange'));

        expect(reports).toEqual([
            { x: 400, y: 100, width: 300, height: 400 },
            null,
            { x: 400, y: 100, width: 300, height: 400 },
        ]);
        stop();
    });

    it('restores the page while a screenshot preview has a native surface and hides it if that surface fails', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(400, 100, 300, 400);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const tooltip = document.createElement('div');
        tooltip.setAttribute('role', 'tooltip');
        tooltip.getBoundingClientRect = () => rect(420, 120, 250, 200);
        const surface = document.createElement('div');
        tooltip.append(surface);
        document.body.append(tooltip);
        await Promise.resolve();
        flushFrame();
        surface.setAttribute('data-native-surface', 'ready');
        await Promise.resolve();
        flushFrame();
        surface.removeAttribute('data-native-surface');
        await Promise.resolve();
        flushFrame();
        tooltip.remove();
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([
            { x: 400, y: 100, width: 300, height: 400 },
            null,
            { x: 400, y: 100, width: 300, height: 400 },
            null,
            { x: 400, y: 100, width: 300, height: 400 },
        ]);
        stop();
    });

    it('does not resize or freeze the page for toasts clipped to the browser header', async () => {
        const browser = document.createElement('div');
        browser.setAttribute('data-browser-toast-anchor', '');
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(100, 180, 600, 500);
        browser.append(host);
        document.body.append(browser);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const region = document.createElement('div');
        region.setAttribute('data-toast-region', '');
        const toast = document.createElement('div');
        toast.setAttribute('data-toast', '');
        toast.setAttribute('role', 'alertdialog');
        // The element's unclipped rectangle extends below the header.
        toast.getBoundingClientRect = () => rect(300, 120, 380, 100);
        region.append(toast);
        document.body.append(region);
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([{ x: 100, y: 180, width: 600, height: 500 }]);
        stop();
    });

    it('keeps the page on show above a toast that lies over its lower part, and gives the room back when the toast goes', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(100, 100, 600, 600);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const toast = document.createElement('div');
        toast.setAttribute('data-toast', '');
        toast.setAttribute('role', 'alertdialog');
        toast.getBoundingClientRect = () => rect(300, 620, 380, 70);
        document.body.append(toast);
        await Promise.resolve();
        flushFrame();
        toast.remove();
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([
            { x: 100, y: 100, width: 600, height: 600 },
            { x: 100, y: 100, width: 600, height: 520 },
            { x: 100, y: 100, width: 600, height: 600 },
        ]);
        stop();
    });

    it('hides the page when a toast leaves too little of it, and when a menu covers it beside a toast', async () => {
        const host = document.createElement('div');
        host.getBoundingClientRect = () => rect(100, 100, 600, 300);
        document.body.append(host);
        const states: (BrowserBounds | null)[] = [];
        const stop = watchBrowserBounds(host, bounds => states.push(bounds));
        flushFrame();
        const toast = document.createElement('div');
        toast.setAttribute('data-toast', '');
        toast.setAttribute('role', 'alertdialog');
        toast.getBoundingClientRect = () => rect(300, 180, 380, 70);
        document.body.append(toast);
        await Promise.resolve();
        flushFrame();
        // The toast moves down and leaves room, so the page is back, until a menu covers it.
        toast.getBoundingClientRect = () => rect(300, 340, 380, 70);
        toast.className = 'moved';
        await Promise.resolve();
        flushFrame();
        const menu = document.createElement('div');
        menu.setAttribute('role', 'menu');
        menu.getBoundingClientRect = () => rect(150, 120, 100, 100);
        document.body.append(menu);
        await Promise.resolve();
        flushFrame();
        expect(states).toEqual([
            { x: 100, y: 100, width: 600, height: 300 },
            null,
            { x: 100, y: 100, width: 600, height: 240 },
            null,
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
