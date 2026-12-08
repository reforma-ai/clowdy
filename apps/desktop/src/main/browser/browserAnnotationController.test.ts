import { describe, expect, it, vi } from 'vitest';

import { BrowserAnnotationController, parseAnnotationCommand } from './browserAnnotationController';

import type { WebContents } from 'electron';

const { capture } = vi.hoisted(() => ({ capture: vi.fn() }));
vi.mock('./browserAnnotationImage', () => ({ captureAnnotationImage: capture }));
vi.mock('./browserAnnotationGuest', () => ({
    annotationGuestScript: (action: string, input?: unknown) => JSON.stringify({ action, input }),
}));

const scope = { tabId: 'tab', owner: 'chat-a' };
function fixture() {
    const execute = vi.fn(async (_world: number, scripts: { code: string }[]) => {
        const { action } = JSON.parse(scripts[0]!.code);
        if (action === 'poll')
            return {
                selection: {
                    sequence: 1,
                    viewport: { width: 300, height: 200 },
                    target: { kind: 'element', rect: { x: 20, y: 20, width: 30, height: 30 } },
                },
            };
        if (action === 'verify' || action === 'bind') return true;
    });
    const contents = {
        getURL: () => 'https://example.test/',
        getTitle: () => 'Page',
        getZoomFactor: () => 2,
        isDestroyed: () => false,
        executeJavaScriptInIsolatedWorld: execute,
    } as unknown as WebContents;
    const notify = vi.fn();
    const controller = new BrowserAnnotationController(notify);
    const pointerPosition = vi.fn(() => ({ x: 20, y: 25, visualScale: 0.5 }));
    const target = { contents, valid: () => true, visible: () => true, pointerPosition };
    return { controller, contents, target, execute, notify };
}

describe('browser annotation session boundary', () => {
    it('rejects malformed commands and unbound capture IDs', async () => {
        expect(() => parseAnnotationCommand({ type: 'start', tabId: 'tab', owner: '' })).toThrow();
        expect(() => parseAnnotationCommand({ type: 'markers', ...scope, markers: Array(9).fill({}) })).toThrow();
        expect(() => parseAnnotationCommand({ type: 'bind', ...scope, sequence: NaN, annotationId: 'id' })).toThrow();
        const { controller, target } = fixture();
        await controller.command({ type: 'start', ...scope }, target);
        await expect(
            controller.command({ type: 'bind', ...scope, annotationId: 'id', sequence: 9 }, target)
        ).rejects.toThrow('Unknown annotation selection');
    });

    it('starts while the toolbar temporarily covers a valid page and ignores a release without page down', async () => {
        const { controller, target, contents, notify, execute } = fixture();
        expect(
            await controller.command({ type: 'start', ...scope, sessionId: 'new' }, { ...target, visible: () => false })
        ).toEqual({ active: true });
        controller.pointer(contents, { type: 'mouseUp', button: 'left', x: 30, y: 40 }, 1);
        await controller.command({ type: 'poll', ...scope }, target);
        expect(notify).not.toHaveBeenCalled();
        expect(
            execute.mock.calls
                .map(([, scripts]) => JSON.parse(scripts[0]!.code))
                .some(action => action.action === 'pointer')
        ).toBe(false);
        await controller.command({ type: 'stop', ...scope, sessionId: 'old' }, target);
        expect(await controller.command({ type: 'poll', ...scope }, target)).toEqual({ active: true });
    });

    it('suppresses native activation, forwards scaled pointer coordinates, permits hover and temporary Space interaction', async () => {
        const { controller, contents, target, execute, notify } = fixture();
        capture.mockResolvedValueOnce(Buffer.from('image'));
        await controller.command({ type: 'start', ...scope }, target);
        expect(controller.pointer(contents, { type: 'mouseMove', x: 30, y: 40 }, 0.5)).toBe(false);
        expect(controller.pointer(contents, { type: 'mouseDown', button: 'left', x: 30, y: 40 }, 0.5)).toBe(true);
        expect(controller.pointer(contents, { type: 'mouseUp', button: 'left', x: 30, y: 40 }, 0.5)).toBe(true);

        controller.pointer(contents, { type: 'mouseDown', button: 'left', x: 40, y: 50 }, 1);
        await controller.command({ type: 'poll', ...scope }, target);
        expect(notify.mock.calls.some(([event]) => event.result.outsideClick)).toBe(true);
        await controller.command({ type: 'dismiss', ...scope }, target);
        expect(execute.mock.calls.map(([, scripts]) => JSON.parse(scripts[0]!.code))).toContainEqual({
            action: 'dismiss',
            input: { x: 20, y: 25, visualScale: 0.5 },
        });
        expect(controller.space(contents, true)).toBe(true);
        expect(controller.pointer(contents, { type: 'mouseDown', button: 'left', x: 30, y: 40 }, 0.5)).toBe(false);
        expect(controller.space(contents, false)).toBe(true);
        await controller.command({ type: 'dismiss', ...scope }, target);
        expect(execute.mock.calls.map(([, scripts]) => JSON.parse(scripts[0]!.code))).toContainEqual({
            action: 'pointer',
            input: { phase: 'down', x: 30, y: 40, button: 0, visualScale: 1 },
        });
    });

    it('suspends from the window while hovering and restores the current cursor on release', async () => {
        const { controller, contents, target, execute, notify } = fixture();
        await controller.command({ type: 'start', ...scope }, target);
        expect(controller.spaceFromWindow(contents, 400)).toBe(true);
        expect(controller.pointer(contents, { type: 'mouseDown', button: 'left', x: 40, y: 50 }, 1)).toBe(false);
        expect(controller.pointer(contents, { type: 'mouseUp', button: 'left', x: 40, y: 50 }, 1)).toBe(false);
        expect(controller.space(contents, false)).toBe(true);
        await controller.command({ type: 'poll', ...scope }, target);
        expect(notify.mock.calls.map(([event]) => event.result.suspended)).toEqual([true, false]);
        expect(execute.mock.calls.map(([, scripts]) => JSON.parse(scripts[0]!.code))).toContainEqual({
            action: 'space',
            input: { held: false, point: { x: 20, y: 25, visualScale: 0.5 } },
        });
        await controller.command({ type: 'editor', ...scope }, target);
        expect(controller.spaceFromWindow(contents, 400)).toBe(false);
    });

    it('releases a window Space tap the page never saw, and keeps a hold its auto-repeat confirmed', async () => {
        const { controller, contents, target, notify } = fixture();
        await controller.command({ type: 'start', ...scope }, target);
        vi.useFakeTimers();
        try {
            const suspended = () => notify.mock.calls.map(([event]) => event.result.suspended);
            expect(controller.spaceFromWindow(contents, 400)).toBe(true);
            vi.advanceTimersByTime(399);
            expect(suspended()).toEqual([true]);
            vi.advanceTimersByTime(1);
            expect(suspended()).toEqual([true, false]);

            expect(controller.spaceFromWindow(contents, 400)).toBe(true);
            // The first auto-repeat reaches the page, which will now see the release itself.
            expect(controller.space(contents, true)).toBe(true);
            vi.advanceTimersByTime(1000);
            expect(suspended()).toEqual([true, false, true]);
            expect(controller.space(contents, false)).toBe(true);
            expect(suspended()).toEqual([true, false, true, false]);

            expect(controller.spaceFromWindow(contents, 400)).toBe(true);
            controller.stop();
            vi.advanceTimersByTime(1000);
            expect(suspended()).toEqual([true, false, true, false, true]);
        } finally {
            vi.useRealTimers();
        }
    });

    it('keeps a delayed capture bound to its originating draft when only the chat changes', async () => {
        const { controller, target, contents, notify } = fixture();
        let release!: () => void;
        let began!: () => void;
        const beganCapture = new Promise<void>(resolve => (began = resolve));
        const wait = new Promise<void>(resolve => (release = resolve));
        capture.mockImplementationOnce(async (_contents, _viewport, _target, check) => {
            check();
            began();
            await wait;
            check();
            return Buffer.from('image');
        });
        await controller.command({ type: 'start', ...scope }, target);
        // No renderer poll is issued: native pointer-up itself starts capture.
        controller.pointer(contents, { type: 'mouseDown', button: 'left', x: 30, y: 40 }, 1);
        controller.pointer(contents, { type: 'mouseUp', button: 'left', x: 30, y: 40 }, 1);
        await beganCapture;
        const next = controller.command({ type: 'start', tabId: scope.tabId, owner: 'chat-b' }, target);
        release();
        expect(await next).toEqual({ active: true });
        expect(notify).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                owner: scope.owner,
                tabId: scope.tabId,
                result: expect.objectContaining({
                    selection: expect.objectContaining({
                        annotationId: expect.any(String),
                        page: expect.objectContaining({ url: 'https://example.test/' }),
                    }),
                }),
            })
        );
        expect(await controller.command({ type: 'poll', ...scope }, target)).toEqual({ active: false });
    });

    it('rejects capture when the document changes even if the chat remains selected', async () => {
        const { controller, target, contents, notify } = fixture();
        let release!: () => void;
        let began!: () => void;
        const beganCapture = new Promise<void>(resolve => (began = resolve));
        const wait = new Promise<void>(resolve => (release = resolve));
        capture.mockImplementationOnce(async (_contents, _viewport, _target, check) => {
            check();
            began();
            await wait;
            check();
            return Buffer.from('image');
        });
        await controller.command({ type: 'start', ...scope }, target);
        controller.pointer(contents, { type: 'mouseDown', button: 'left', x: 30, y: 40 }, 1);
        controller.pointer(contents, { type: 'mouseUp', button: 'left', x: 30, y: 40 }, 1);
        await beganCapture;
        controller.resetDocument(contents);
        release();
        await controller.command({ type: 'stop', ...scope }, target);
        expect(notify).toHaveBeenCalledExactlyOnceWith({
            ...scope,
            result: { active: true, reason: 'capture-changed' },
        });
    });

    it('does not install an already cancelled session', async () => {
        const { controller, target, execute } = fixture();
        const started = controller.command({ type: 'start', ...scope }, target);
        const stopped = controller.command({ type: 'stop', ...scope }, target);
        expect(await started).toEqual({ active: false });
        expect(await stopped).toEqual({ active: false });
        expect(execute).not.toHaveBeenCalled();
    });
});
