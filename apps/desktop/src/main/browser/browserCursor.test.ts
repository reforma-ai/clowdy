// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';

import { BrowserCursor } from './browserCursor';

import type { CursorDebugger } from './browserCursor';

/** Simulates the debugger boundary while the controller and injected script run against a real DOM. */
function fixture(awaitEvaluation = false) {
    const scripts = new Map<string, string>();
    const opacityDuringEvaluation: string[] = [];
    let script = '';
    const debuggerClient: CursorDebugger = {
        async sendCommand(method, params = {}) {
            switch (method) {
                case 'Page.addScriptToEvaluateOnNewDocument':
                    script = String(params.source);
                    scripts.set('script', script);
                    return { identifier: 'script' };
                case 'Page.removeScriptToEvaluateOnNewDocument':
                    scripts.delete(String(params.identifier));
                    return {};
                case 'Page.getFrameTree':
                    return { frameTree: { frame: { id: 'frame' } } };
                case 'Page.createIsolatedWorld':
                    return { executionContextId: 1 };
                case 'Runtime.evaluate':
                    try {
                        // biome-ignore lint/security/noGlobalEval: This executes only the controller's generated script in a test DOM.
                        const evaluated = window.eval(String(params.expression));
                        const value = awaitEvaluation ? await evaluated : evaluated;
                        const host = document.querySelector<HTMLElement>('clowdy-agent-cursor');
                        if (host) opacityDuringEvaluation.push(host.style.opacity);
                        return { result: { value } };
                    } catch (error) {
                        return { exceptionDetails: { text: String(error) } };
                    }
                default:
                    throw new Error(`Unexpected ${method}`);
            }
        },
    };
    return {
        cursor: new BrowserCursor(debuggerClient),
        scripts,
        opacityDuringEvaluation,
        navigate() {
            const key = Object.keys(window).find(name => name.startsWith('__clowdyCursor_'))!;
            (window as unknown as Record<string, { dispose(): void }>)[key].dispose();
            document.documentElement.innerHTML = '<head></head><body></body>';
            // biome-ignore lint/security/noGlobalEval: This runs the previously registered test script.
            window.eval(script);
        },
    };
}

afterEach(() => {
    document.documentElement.innerHTML = '<head></head><body></body>';
    vi.useRealTimers();
});

it('shows, moves, dims, hides and removes an unclickable closed-shadow cursor', async () => {
    const { cursor, scripts } = fixture();
    vi.useFakeTimers();
    await cursor.start();
    const host = document.querySelector<HTMLElement>('clowdy-agent-cursor')!;
    expect([host.shadowRoot, host.getAttribute('aria-hidden'), host.style.pointerEvents, host.style.opacity]).toEqual([
        null,
        'true',
        'none',
        '0',
    ]);
    expect(host.hasAttribute('inert')).toBe(true);
    expect(host.style.getPropertyPriority('pointer-events')).toBe('important');
    const moving = cursor.move({ x: 35, y: 42 });
    await vi.advanceTimersByTimeAsync(250);
    await moving;
    expect([host.style.transform, host.style.opacity]).toEqual(['translate(35px, 42px)', '1']);
    await cursor.setPaused(true);
    expect(host.style.opacity).toBe('0.35');
    await cursor.setVisible(false);
    expect(host.style.opacity).toBe('0');
    await cursor.setVisible(true);
    expect(host.style.opacity).toBe('0.35');
    await cursor.dispose();
    expect([document.querySelector('clowdy-agent-cursor'), scripts.size]).toEqual([null, 0]);
});

it('restores cursor state after navigation without retaining the old document node', async () => {
    const { cursor, navigate, opacityDuringEvaluation } = fixture();
    vi.useFakeTimers();
    await cursor.start();
    const moving = cursor.move({ x: 12, y: 18 });
    await vi.advanceTimersByTimeAsync(250);
    await moving;
    await cursor.setVisible(false);
    const old = document.querySelector('clowdy-agent-cursor');
    navigate();
    opacityDuringEvaluation.length = 0;
    await cursor.navigation();
    expect(document.querySelector('clowdy-agent-cursor')).not.toBe(old);
    const current = document.querySelector<HTMLElement>('clowdy-agent-cursor')!;
    expect([current.style.transform, current.style.opacity]).toEqual(['translate(12px, 18px)', '0']);
    expect(opacityDuringEvaluation).not.toContain('1');
    await cursor.dispose();
});

it('refuses another move until the current movement completes', async () => {
    const { cursor } = fixture();
    vi.useFakeTimers();
    await cursor.start();
    const movement = cursor.move({ x: 20, y: 30 });
    await expect(cursor.move({ x: 40, y: 50 })).rejects.toThrow('Cursor is already moving');
    await vi.advanceTimersByTimeAsync(250);
    await movement;
    await cursor.dispose();
});

it('follows successive drag positions without waiting for animated movement', async () => {
    const { cursor } = fixture();
    await cursor.start();
    await cursor.track({ x: 10, y: 20 });
    await cursor.track({ x: 80, y: 90 });
    const host = document.querySelector<HTMLElement>('clowdy-agent-cursor')!;
    expect([host.style.transform, host.style.opacity]).toEqual(['translate(80px, 90px)', '1']);
    await cursor.dispose();
});

it('animates a click around the cursor tip and returns to rest', async () => {
    const animate = vi.spyOn(SVGElement.prototype, 'animate');
    const { cursor } = fixture();
    await cursor.start();
    await cursor.track({ x: 80, y: 90 });
    await cursor.click();
    expect(animate).toHaveBeenCalledWith(
        [
            { transform: 'rotate(0deg) scale(1)', offset: 0, easing: 'ease-in-out' },
            { transform: 'rotate(-2deg) scale(0.99)', offset: 1 / 3, easing: 'ease-in-out' },
            { transform: 'rotate(0deg) scale(1)', offset: 1 },
        ],
        { duration: 180 }
    );
    await cursor.dispose();
    animate.mockRestore();
});

it('waits for two frames before reporting a tracked position and a hidden cursor', async () => {
    const frames: FrameRequestCallback[] = [];
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
        frames.push(callback);
        return frames.length;
    });
    const frame = async () => {
        for (let i = 0; i < 50 && frames.length === 0; i++) await Promise.resolve();
        expect(frames).toHaveLength(1);
        frames.shift()!(0);
    };
    const { cursor } = fixture(true);
    const start = cursor.start();
    await frame();
    await frame();
    await start;
    let complete = false;
    const track = cursor.track({ x: 80, y: 90 }).then(() => {
        complete = true;
    });
    await frame();
    expect(complete).toBe(false);
    await frame();
    await track;
    const hidden = cursor.setVisible(false);
    await frame();
    await frame();
    await hidden;
    expect(document.querySelector<HTMLElement>('clowdy-agent-cursor')?.style.opacity).toBe('0');
    const dispose = cursor.dispose();
    await frame();
    await frame();
    await dispose;
    request.mockRestore();
});

it('fails a visibility change instead of waiting forever for rendering', async () => {
    vi.useFakeTimers();
    let deliver = true;
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
        if (deliver) void Promise.resolve().then(() => callback(0));
        return 1;
    });
    const { cursor } = fixture(true);
    await cursor.start();
    deliver = false;
    const hidden = cursor.setVisible(false);
    const failed = expect(hidden).rejects.toThrow('Browser cursor timed out');
    await vi.advanceTimersByTimeAsync(2_001);
    await failed;
    const disposing = cursor.dispose();
    const cleanupFailed = expect(disposing).rejects.toThrow('Browser cursor timed out');
    await vi.advanceTimersByTimeAsync(2_001);
    await cleanupFailed;
    await expect(cursor.dispose()).rejects.toThrow('Browser cursor timed out');
    request.mockRestore();
});

it('fails a navigation refresh instead of waiting forever for rendering', async () => {
    vi.useFakeTimers();
    let deliver = true;
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
        if (deliver) void Promise.resolve().then(() => callback(0));
        return 1;
    });
    const { cursor } = fixture(true);
    await cursor.start();
    deliver = false;
    const navigation = cursor.navigation();
    const failed = expect(navigation).rejects.toThrow('Browser cursor timed out');
    await vi.advanceTimersByTimeAsync(2_001);
    await failed;
    const disposing = cursor.dispose();
    const cleanupFailed = expect(disposing).rejects.toThrow('Browser cursor timed out');
    await vi.advanceTimersByTimeAsync(2_001);
    await cleanupFailed;
    request.mockRestore();
});

it('bounds startup and refuses cleanup while its pending evaluation cannot settle', async () => {
    vi.useFakeTimers();
    const request = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);
    const { cursor, scripts } = fixture(true);
    const starting = cursor.start();
    const failed = expect(starting).rejects.toThrow('Browser cursor timed out');
    await vi.advanceTimersByTimeAsync(4_100);
    await failed;
    expect([document.querySelector('clowdy-agent-cursor') !== null, scripts.size]).toEqual([true, 1]);
    request.mockRestore();
});

it('waits for a late cursor update before removing the overlay and script', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const effects: string[] = [];
    const delayed = new Promise<void>(resolve => {
        finish = () => {
            effects.push('late update');
            resolve();
        };
    });
    const cursor = new BrowserCursor({
        sendCommand: async (method, params) => {
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
            if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame' } } };
            if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
            if (method === 'Page.removeScriptToEvaluateOnNewDocument') effects.push('remove script');
            if (method === 'Runtime.evaluate') {
                const expression = String(params?.expression);
                if (expression.includes('.visible(...[false])')) await delayed;
                if (expression.includes('?.dispose()')) effects.push('remove overlay');
            }
            return { result: {} };
        },
    });
    await cursor.start();
    const hidden = cursor.setVisible(false);
    const failed = expect(hidden).rejects.toThrow('Browser cursor timed out');
    await vi.advanceTimersByTimeAsync(2_001);
    await failed;
    await expect(cursor.setVisible(true)).rejects.toThrow('Cursor is not active');
    const disposing = cursor.dispose();
    expect(effects).toEqual([]);
    finish();
    await disposing;
    expect(effects).toEqual(['late update', 'remove overlay', 'remove script']);
});

it('removes a script registration that succeeds after startup times out', async () => {
    vi.useFakeTimers();
    let registered!: (value: { identifier: string }) => void;
    const pending = new Promise<{ identifier: string }>(resolve => {
        registered = resolve;
    });
    const removals: string[] = [];
    const cursor = new BrowserCursor({
        sendCommand: async (method, params) => {
            if (method === 'Page.addScriptToEvaluateOnNewDocument') return pending;
            if (method === 'Page.removeScriptToEvaluateOnNewDocument') removals.push(String(params?.identifier));
            return {};
        },
    });
    const starting = cursor.start();
    const failed = expect(starting).rejects.toThrow('Browser cursor timed out');
    await vi.advanceTimersByTimeAsync(2_001);
    await failed;
    registered({ identifier: 'late' });
    await vi.advanceTimersByTimeAsync(0);
    expect(removals).toEqual(['late']);
});

it('rejects invalid positions and use after disposal', async () => {
    const { cursor } = fixture();
    await cursor.start();
    await expect(cursor.move({ x: Number.NaN, y: 0 })).rejects.toThrow();
    await cursor.dispose();
    await expect(cursor.setVisible(true)).rejects.toThrow();
});

it('interrupts a pending move when paused, preventing a caller from dispatching after Stop', async () => {
    const { cursor } = fixture();
    vi.useFakeTimers();
    await cursor.start();
    const movement = cursor.move({ x: 20, y: 30 });
    const failed = expect(movement).rejects.toThrow('Cursor movement was interrupted');
    await vi.advanceTimersByTimeAsync(1);
    await cursor.setPaused(true);
    await vi.advanceTimersByTimeAsync(250);
    await failed;
    await expect(cursor.move({ x: 40, y: 50 })).rejects.toThrow('Cursor is paused');
    await cursor.dispose();
});
