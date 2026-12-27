// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { CornerMascot } from './CornerMascot';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const memory = () => {
    const data = new Map<string, string>();

    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
    };
};

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
const titlePointer = vi.fn<() => Promise<{ x: number; y: number } | null>>();

const mascot = () => container.querySelector<HTMLElement>('[data-expression]')!;
const svg = () => container.querySelector<SVGSVGElement>('[data-expression] svg[viewBox="0 0 100 100"]')!;
const face = () => container.querySelector<SVGGElement>('g[class*="face"]')!;
/** Lets the timers of the page run for a while, and the answers of the main process come back. */
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** The calls to the main process while the page runs for `ms`. */
async function callsDuring(ms: number) {
    const before = titlePointer.mock.calls.length;
    await pass(ms);

    return titlePointer.mock.calls.length - before;
}
const focusWindow = () => act(() => void window.dispatchEvent(new Event('focus')));
const blurWindow = () => act(() => void window.dispatchEvent(new Event('blur')));
/** A pointer seen by the page itself, over `x`, `y` of the window. */
const seePointer = (x: number, y: number, target: Element = container) =>
    act(() => void target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x, clientY: y })));
const leavePage = () => act(() => void window.dispatchEvent(new PointerEvent('pointerout', { relatedTarget: null })));
const setVisibility = (state: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    act(() => void document.dispatchEvent(new Event('visibilitychange')));
};

/** A message composer with an editor in it, in the page. */
function addComposer() {
    const composer = document.createElement('div');
    composer.setAttribute('data-message-composer', 'true');
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.tabIndex = 0;
    composer.append(editor);
    container.append(composer);

    return editor;
}

beforeEach(async () => {
    vi.useFakeTimers();
    store = new RootStore(new FixtureTransport(), { storage: memory() });
    await store.load();
    // The fixtures hold chats that wait for an answer: a mascot with nothing to do sleeps.
    runInAction(() => {
        store.activity.chats.clear();
        store.activity.runs.clear();
    });
    vi.spyOn(store.transport, 'getHealth').mockResolvedValue(await store.transport.getHealth());
    titlePointer.mockReset();
    titlePointer.mockResolvedValue(null);
    window.desktop = { titlePointer } as never;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
        root.render(
            <RootStoreProvider value={store}>
                <CornerMascot />
            </RootStoreProvider>
        );
    });
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    store.dispose();
    window.desktop = undefined;
    Reflect.deleteProperty(document, 'visibilityState');
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the mascot asking where the pointer is', () => {
    it('asks while nothing else tells, and less often once the pointer stays where it was', async () => {
        focusWindow();
        expect(await callsDuring(1000)).toBeGreaterThanOrEqual(9);
        expect(await callsDuring(1000)).toBeLessThanOrEqual(11);
        await pass(20_000);
        // Half a second apart or more, where it began at a tenth.
        expect(await callsDuring(10_000)).toBeLessThanOrEqual(20);
    });

    it('asks again at the quick rate when the pointer moves', async () => {
        focusWindow();
        await pass(30_000);
        const slow = await callsDuring(2000);
        titlePointer.mockResolvedValue({ x: 40, y: 10 });
        await pass(500);
        titlePointer.mockResolvedValue({ x: 60, y: 10 });
        expect(await callsDuring(1000)).toBeGreaterThan(slow);
    });

    it('does not ask while the window has no focus or the page is hidden', async () => {
        blurWindow();
        expect(await callsDuring(3000)).toBe(0);
        focusWindow();
        expect(await callsDuring(1000)).toBeGreaterThan(0);
        blurWindow();
        expect(await callsDuring(3000)).toBe(0);
        focusWindow();
        setVisibility('hidden');
        expect(await callsDuring(3000)).toBe(0);
        setVisibility('visible');
        expect(await callsDuring(1000)).toBeGreaterThan(0);
    });

    it('does not ask while the composer has the focus, and asks again when it loses it', async () => {
        const editor = addComposer();
        const other = document.createElement('input');
        container.append(other);
        focusWindow();
        act(() => editor.focus());
        expect(mascot().dataset.expression).toBe('curious');
        await pass(200);
        expect(await callsDuring(5000)).toBe(0);
        act(() => other.focus());
        expect(await callsDuring(1000)).toBeGreaterThan(0);
    });

    it('asks only slowly while the pointer is seen over the page below the title band, and at the quick rate when it leaves the page', async () => {
        focusWindow();
        seePointer(300, 400);
        await pass(200);
        // The page cannot see the pointer move onto the drag region of the band, so it is looked for now and then.
        const seen = await callsDuring(5000);
        expect(seen).toBeGreaterThan(0);
        expect(seen).toBeLessThanOrEqual(17);
        seePointer(300, 20);
        expect(await callsDuring(1000)).toBeGreaterThanOrEqual(9);
        seePointer(300, 400);
        expect(await callsDuring(3000)).toBeLessThanOrEqual(11);
        leavePage();
        expect(await callsDuring(1000)).toBeGreaterThanOrEqual(9);
    });

    it('finds the pointer that moved from the page onto the drag region of the band without an event', async () => {
        focusWindow();
        seePointer(300, 60);
        await pass(200);
        expect(mascot().dataset.expression).toBe('sleeping');
        titlePointer.mockResolvedValue({ x: 45, y: 0 });
        await pass(400);
        expect(mascot().dataset.expression).toBe('curious');
    });

    it('follows the pointer that the main process finds over the title band and lets go when it leaves', async () => {
        focusWindow();
        titlePointer.mockResolvedValue({ x: 45, y: 0 });
        await pass(300);
        expect(svg().style.transform).toBe('rotate(1deg)');
        expect(face().style.transform).toBe('translate(1.875px, 0px)');
        expect(mascot().dataset.expression).toBe('curious');
        titlePointer.mockResolvedValue({ x: 450, y: 0 });
        await pass(300);
        expect(svg().style.transform).toBe('rotate(10deg)');
        titlePointer.mockResolvedValue(null);
        await pass(300);
        expect(svg().style.transform).toBe('');
        expect(face().style.transform).toBe('');
        expect(mascot().dataset.expression).toBe('sleeping');
    });

    it('ignores an answer that came after the page saw the pointer itself', async () => {
        focusWindow();
        let answer: (point: { x: number; y: number } | null) => void = () => {};
        titlePointer.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
        await pass(100);
        seePointer(300, 400);
        await act(async () => answer({ x: 450, y: 0 }));
        expect(svg().style.transform).toBe('rotate(0deg)');
        expect(mascot().dataset.expression).toBe('sleeping');
    });
});

describe('the mascot looking at the composer and at the pointer', () => {
    it('writes a transform only when it changes', async () => {
        const writes: string[] = [];
        const changes = new MutationObserver(records => {
            for (const record of records) writes.push(`${record.target.nodeName}:${record.attributeName}`);
        });
        changes.observe(svg(), { attributes: true, attributeFilter: ['style'] });
        changes.observe(face(), { attributes: true, attributeFilter: ['style'] });
        seePointer(450, 0, document.createElement('div'));
        for (let i = 0; i < 5; i++) seePointer(450, 0, document.body);
        await pass(1000);
        const before = writes.length;
        for (let i = 0; i < 5; i++) seePointer(450, 0, document.body);
        await pass(1000);
        changes.disconnect();
        expect(writes.length).toBe(before);
    });

    it('looks at the composer again when it changes size or the window does', async () => {
        const boxes = vi.fn(() => ({ left: 100, top: 0, width: 100, height: 0 }) as DOMRect);
        let resized: () => void = () => {};
        class FakeResizeObserver {
            constructor(callback: () => void) {
                resized = callback;
            }
            observe() {}
            disconnect() {}
        }
        vi.stubGlobal('ResizeObserver', FakeResizeObserver);
        // The effect of the mascot makes its observer when the page loads, so the mascot is drawn again with the fake in place.
        act(() => root.unmount());
        root = createRoot(container);
        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <CornerMascot />
                </RootStoreProvider>
            );
        });
        const editor = addComposer();
        editor.getBoundingClientRect = boxes;
        focusWindow();
        act(() => editor.focus());
        const first = svg().style.transform;
        expect(first).toMatch(/^rotate\(/);
        boxes.mockReturnValue({ left: 300, top: 0, width: 100, height: 0 } as DOMRect);
        act(() => resized());
        expect(svg().style.transform).not.toBe(first);
        const second = svg().style.transform;
        boxes.mockReturnValue({ left: 500, top: 0, width: 100, height: 0 } as DOMRect);
        act(() => void window.dispatchEvent(new Event('resize')));
        expect(svg().style.transform).not.toBe(second);
        vi.unstubAllGlobals();
    });
});

describe('the symbols that float up from the mascot', () => {
    const symbols = () => [...container.querySelectorAll('[class*="codingSymbol"]')].map(node => node.textContent);
    const iterate = () =>
        act(() => {
            for (const spark of container.querySelectorAll('[class*="sparks"] > span'))
                spark.dispatchEvent(new Event('animationiteration', { bubbles: true }));
        });

    it('stay as they are while the mascot sleeps and change while it works', async () => {
        vi.spyOn(Math, 'random').mockReturnValue(0.99);
        const asleep = symbols();
        expect(mascot().dataset.expression).toBe('sleeping');
        iterate();
        expect(symbols()).toEqual(asleep);
        act(() =>
            runInAction(() => {
                store.activity.chats.set('spark-chat', {
                    id: 'spark-chat',
                    projectId: FIXTURE_PROJECT_ID,
                    title: 'A',
                    orchestratorRunId: 'spark-run',
                });
                store.activity.runs.set('spark-run', {
                    id: 'spark-run',
                    projectId: FIXTURE_PROJECT_ID,
                    rootRunId: 'spark-run',
                    chatId: 'spark-chat',
                    name: 'A',
                    summary: 'A',
                    status: 'running',
                });
            })
        );
        expect(mascot().dataset.expression).toBe('working');
        iterate();
        expect(symbols()).toEqual(['>', '>', '>']);
    });
});

describe('the blink of the eyes', () => {
    const animate = vi.fn();
    const eyes = () => container.querySelector('g[class*="openEyes"]')!;
    /** The blinks, as against the other turns of the mascot, which play on the whole drawing. */
    const blinks = () => animate.mock.instances.filter(instance => instance === eyes()).length;

    beforeEach(() => {
        animate.mockReset();
        Object.defineProperty(SVGElement.prototype, 'animate', { configurable: true, value: animate });
        vi.spyOn(window, 'matchMedia').mockReturnValue({
            matches: false,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        } as unknown as MediaQueryList);
    });

    afterEach(() => {
        Reflect.deleteProperty(SVGElement.prototype, 'animate');
        Reflect.deleteProperty(SVGElement.prototype, 'getAnimations');
    });

    it('blinks 2.76 seconds after the mascot looks at the composer, and every 6 seconds after that', async () => {
        const editor = addComposer();
        focusWindow();
        act(() => editor.focus());
        expect(mascot().dataset.expression).toBe('curious');
        await pass(2759);
        expect(blinks()).toBe(0);
        await pass(1);
        expect(blinks()).toBe(1);
        expect(animate.mock.calls.find((_, index) => animate.mock.instances[index] === eyes())?.[1]).toEqual({
            duration: 240,
        });
        await pass(5999);
        expect(blinks()).toBe(1);
        await pass(1);
        expect(blinks()).toBe(2);
    });

    it('blinks while it waits for an answer, and not when it sleeps or works', async () => {
        await pass(20_000);
        expect(mascot().dataset.expression).toBe('sleeping');
        expect(blinks()).toBe(0);
        act(() =>
            runInAction(() => {
                store.activity.chats.set('blink-chat', {
                    id: 'blink-chat',
                    projectId: FIXTURE_PROJECT_ID,
                    title: 'A',
                    orchestratorRunId: 'blink-run',
                });
                store.activity.runs.set('blink-run', {
                    id: 'blink-run',
                    projectId: FIXTURE_PROJECT_ID,
                    rootRunId: 'blink-run',
                    chatId: 'blink-chat',
                    name: 'A',
                    summary: 'A',
                    status: 'running',
                });
            })
        );
        expect(mascot().dataset.expression).toBe('working');
        await pass(20_000);
        expect(blinks()).toBe(0);
        act(() =>
            runInAction(() => {
                store.activity.runs.set('blink-run', {
                    ...store.activity.runs.get('blink-run')!,
                    status: 'waiting_user',
                });
            })
        );
        expect(mascot().dataset.expression).toBe('waiting');
        await pass(2760);
        expect(blinks()).toBe(1);
    });

    it('cancels only its own blink when the mascot looks away, not the animations the new expression starts on the eyes', async () => {
        const blink = { cancel: vi.fn() };
        // The reading of the working face and the fade of the eyes are the stylesheet's, and they start with the expression that the blink is cleaned up for.
        const sheet = { cancel: vi.fn() };
        animate.mockReturnValue(blink);
        Object.defineProperty(SVGElement.prototype, 'getAnimations', {
            configurable: true,
            value: () => [sheet, blink],
        });
        const editor = addComposer();
        const other = document.createElement('input');
        container.append(other);
        focusWindow();
        act(() => editor.focus());
        await pass(2760);
        expect(blinks()).toBe(1);
        act(() => other.focus());
        expect(mascot().dataset.expression).toBe('sleeping');
        expect(blink.cancel).toHaveBeenCalledTimes(1);
        expect(sheet.cancel).not.toHaveBeenCalled();
    });

    it('stops when the mascot looks away, and does not blink when motion is reduced', async () => {
        const editor = addComposer();
        const other = document.createElement('input');
        container.append(other);
        focusWindow();
        act(() => editor.focus());
        await pass(2000);
        act(() => other.focus());
        expect(mascot().dataset.expression).toBe('sleeping');
        await pass(20_000);
        expect(blinks()).toBe(0);
        vi.spyOn(window, 'matchMedia').mockReturnValue({
            matches: true,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        } as unknown as MediaQueryList);
        act(() => editor.focus());
        expect(mascot().dataset.expression).toBe('curious');
        await pass(20_000);
        expect(blinks()).toBe(0);
    });
});

describe('mascot CPU load polling across devices', () => {
    it('polls the bound active device transport instead of always polling this computer', async () => {
        const baseHealth = await store.transport.getHealth();
        const localHealth = vi.spyOn(store.transport, 'getHealth');
        localHealth.mockClear();
        const remoteHealth = vi.fn(async () => ({ ...baseHealth, cpuLoad: 0.95 }));
        const remoteTransport = overrideTransport(new FixtureTransport(), {
            isLocal: false,
            getHealth: remoteHealth,
        });

        await act(async () => {
            root.render(
                <RootStoreProvider value={store}>
                    <PlaceTransportProvider value={remoteTransport}>
                        <CornerMascot />
                    </PlaceTransportProvider>
                </RootStoreProvider>
            );
        });

        await pass(10_000);
        expect(remoteHealth).toHaveBeenCalled();
        expect(localHealth).not.toHaveBeenCalled();
        expect(mascot().hasAttribute('data-high-load')).toBe(true);
    });

    it('does not poll an unavailable primary transport in cloudOnly mode without a bound device', async () => {
        const unavailableHealth = vi.fn(async () => {
            throw new Error('unavailable');
        });
        const cloudTransport = overrideTransport(new FixtureTransport(), { getHealth: unavailableHealth });
        const cloudStore = new RootStore(cloudTransport, { cloudOnly: true, storage: memory() });
        try {
            await act(async () => {
                root.render(
                    <RootStoreProvider value={cloudStore}>
                        <CornerMascot />
                    </RootStoreProvider>
                );
            });
            await pass(10_000);
            expect(unavailableHealth).not.toHaveBeenCalled();
        } finally {
            cloudStore.dispose();
        }
    });
});
