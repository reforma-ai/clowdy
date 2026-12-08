// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { annotationGuestScript } from './browserAnnotationGuest';

import type { AnnotationGuestPoll } from './browserAnnotationGuest';

const run = (...args: Parameters<typeof annotationGuestScript>) => {
    // Evaluating the fixed snippet models its private isolated-world global.
    // biome-ignore lint/security/noGlobalEval: Exercise the exact program Electron receives.
    return eval(annotationGuestScript(...args));
};

const point = (phase: 'down' | 'move' | 'up', x: number, y: number, shift = false) =>
    run('pointer', { phase, x, y, ...{ shift }, button: 0 });

describe('annotation guest isolated program', () => {
    let element: HTMLDivElement;
    let shadow: ShadowRoot;
    beforeEach(() => {
        element = document.createElement('div');
        document.body.append(element);
        vi.spyOn(document, 'elementFromPoint').mockReturnValue(element);
        vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 80, 60));
        const attach = vi.spyOn(Element.prototype, 'attachShadow');
        run('install');
        shadow = attach.mock.results[0]!.value as ShadowRoot;
    });
    afterEach(() => {
        run('stop');
        element.remove();
        vi.restoreAllMocks();
    });
    it('accepts a native selection and verifies its live geometry; ignores synthetic pointer events', () => {
        element.dispatchEvent(new PointerEvent('pointerdown', { clientX: 35, clientY: 40, bubbles: true }));
        element.dispatchEvent(new PointerEvent('pointerup', { clientX: 35, clientY: 40, bubbles: true }));
        expect(run('poll')).toEqual({});
        point('down', 35, 40);
        point('up', 35, 40);
        const result = run('poll') as AnnotationGuestPoll;
        expect(result.selection?.target).toEqual({ kind: 'element', rect: { x: 20, y: 30, width: 80, height: 60 } });
        expect(result.selection?.pin).toMatchObject({ x: 35, y: 40 });
        const pin = shadow.querySelector<HTMLElement>('.annotation-pin')!;
        expect(pin.dataset.enter).toBe('comment');
        expect(run('verify', result.selection!.sequence)).toBe(true);
        vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(21, 30, 80, 60));
        expect(run('verify', result.selection!.sequence)).toBe(false);
        vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 80, 60));
        expect(run('verify', result.selection!.sequence)).toBe(true);
        window.dispatchEvent(new Event('scroll'));
        expect(shadow.querySelector('.annotation-pin')).toBe(pin);
        expect(run('verify', result.selection!.sequence)).toBe(false);
    });

    it('rebinds a dragged element pin to the element under its tip, and keeps the original on an invalid drop', () => {
        const other = document.createElement('section');
        document.body.append(other);
        vi.spyOn(other, 'getBoundingClientRect').mockReturnValue(new DOMRect(200, 30, 80, 60));
        vi.spyOn(document, 'elementFromPoint').mockImplementation((x: number) =>
            x >= 200 && x <= 280 ? other : x >= 400 ? document.body : element
        );
        point('down', 35, 40);
        point('up', 35, 40);
        const { selection } = run('poll') as AnnotationGuestPoll;
        expect(run('bind', { sequence: selection!.sequence, id: 'draft' })).toBe(true);
        // The pin's tip sits at the click; its 24 px droplet rises above it.
        expect(run('dragPin', { phase: 'down', x: 45, y: 30, button: 0, id: 'draft' })).toBe(true);
        run('dragPin', { phase: 'move', x: 215, y: 50, button: 0, id: 'draft' });
        expect(shadow.querySelector('.drop')).not.toBeNull();
        expect(run('position', 'draft')).toMatchObject({ x: 205, y: 60 });
        expect(run('dragPin', { phase: 'up', x: 215, y: 50, button: 0, id: 'draft' })).toBe('changed');
        const moved = (run('poll') as AnnotationGuestPoll).selection!;
        expect(moved.sequence).toBeGreaterThan(selection!.sequence);
        expect(moved.target).toEqual({ kind: 'element', rect: { x: 200, y: 30, width: 80, height: 60 } });
        expect(run('verify', moved.sequence)).toBe(true);
        expect(run('position', 'draft')).toMatchObject({ x: 205, y: 60 });
        // A failed capture returns to the previous element; an accepted earlier one can be selected again.
        run('revert');
        expect(run('position', 'draft')).toMatchObject({ x: 35, y: 40 });
        expect(run('verify', selection!.sequence)).toBe(true);
        // The document body is not a comment target: the pin returns and nothing is captured.
        run('dragPin', { phase: 'down', x: 45, y: 30, button: 0, id: 'draft' });
        run('dragPin', { phase: 'move', x: 600, y: 50, button: 0, id: 'draft' });
        expect(run('dragPin', { phase: 'up', x: 600, y: 50, button: 0, id: 'draft' })).toBe(true);
        expect(run('poll')).toEqual({});
        expect(run('position', 'draft')).toMatchObject({ x: 35, y: 40 });
        // A short press on the pin is not a drag.
        run('dragPin', { phase: 'down', x: 45, y: 30, button: 0, id: 'draft' });
        expect(run('dragPin', { phase: 'up', x: 46, y: 31, button: 0, id: 'draft' })).toBe(true);
        expect(run('poll')).toEqual({});
        expect(run('dragPin', { phase: 'down', x: 300, y: 300, button: 0 })).toBe(false);
        other.remove();
    });

    it('resizes a region from its pin and from the round opposite handle, across corners and within bounds', () => {
        point('down', 100, 80);
        point('move', 140, 100);
        point('up', 140, 100);
        const first = (run('poll') as AnnotationGuestPoll).selection!;
        expect(first.target).toEqual({ kind: 'regions', rects: [{ x: 100, y: 80, width: 40, height: 20 }] });
        run('bind', { sequence: first.sequence, id: 'area' });
        const handle = () => shadow.querySelector<HTMLElement>('.region-handle');
        expect(handle()?.style.left).toBe('94px');
        expect(handle()?.style.top).toBe('74px');
        const drag = (from: [number, number], to: [number, number]) => {
            expect(run('dragPin', { phase: 'down', x: from[0], y: from[1], button: 0, id: 'area' })).toBe(true);
            run('dragPin', { phase: 'move', x: (from[0] + to[0]) / 2, y: (from[1] + to[1]) / 2, button: 0 });
            const result = run('dragPin', { phase: 'up', x: to[0], y: to[1], button: 0, id: 'area' });
            return [result, (run('poll') as AnnotationGuestPoll).selection] as const;
        };
        // The pin follows the gesture-end corner past the fixed one.
        const [changed, crossed] = drag([150, 90], [90, 60]);
        expect(changed).toBe('changed');
        expect(crossed?.target).toEqual({ kind: 'regions', rects: [{ x: 80, y: 70, width: 20, height: 10 }] });
        expect(crossed?.pin).toMatchObject({ x: 80, y: 70 });
        expect(run('position', 'area')).toMatchObject({ x: 80, y: 70 });
        // The round handle moves the opposite corner; the pin stays.
        const [, grown] = drag([101, 81], [300, 200]);
        expect(grown?.target).toEqual({ kind: 'regions', rects: [{ x: 80, y: 70, width: 219, height: 129 }] });
        expect(run('position', 'area')).toMatchObject({ x: 80, y: 70 });
        // A region never collapses below the minimum and never leaves the viewport.
        const [, tiny] = drag([299, 199], [81, 71]);
        expect(tiny?.target).toEqual({ kind: 'regions', rects: [{ x: 80, y: 70, width: 8, height: 8 }] });
        const [, clamped] = drag([88, 78], [innerWidth + 500, innerHeight + 500]);
        expect(clamped?.target).toEqual({
            kind: 'regions',
            rects: [{ x: 80, y: 70, width: innerWidth - 80, height: innerHeight - 70 }],
        });
        expect(run('verify', clamped!.sequence)).toBe(true);
    });

    it('changes a saved comment only as a candidate until it is saved or refused', () => {
        point('down', 100, 80);
        point('up', 140, 100);
        const first = (run('poll') as AnnotationGuestPoll).selection!;
        run('markers', [{ id: 'saved', target: first.target, sequence: first.sequence }]);
        run('dismiss');
        expect(shadow.querySelector('button.annotation-pin')?.textContent).toBe('1');
        run('editor', 'saved');
        expect(shadow.querySelector('.region-handle')).not.toBeNull();
        run('dragPin', { phase: 'down', x: 150, y: 90, button: 0, id: 'saved' });
        run('dragPin', { phase: 'move', x: 200, y: 150, button: 0, id: 'saved' });
        // While dragging, the stored marker is replaced by the candidate, which keeps its number.
        expect(shadow.querySelector('button.annotation-pin')).toBeNull();
        expect(shadow.querySelector('div.annotation-pin')?.textContent).toBe('1');
        expect(run('dragPin', { phase: 'up', x: 200, y: 150, button: 0, id: 'saved' })).toBe('changed');
        const moved = (run('poll') as AnnotationGuestPoll).selection!;
        expect(moved.target).toEqual({ kind: 'regions', rects: [{ x: 100, y: 80, width: 90, height: 80 }] });
        expect(run('position', 'saved')).toMatchObject({ x: 190, y: 160 });
        // Refusal returns to the stored selection.
        run('select', null);
        expect(run('position', 'saved')).toMatchObject({ x: 140, y: 100 });
        expect(shadow.querySelector('button.annotation-pin')).not.toBeNull();
        // Saving binds the stored marker to the new selection.
        run('dragPin', { phase: 'down', x: 150, y: 90, button: 0, id: 'saved' });
        run('dragPin', { phase: 'up', x: 200, y: 150, button: 0, id: 'saved' });
        const saved = (run('poll') as AnnotationGuestPoll).selection!;
        run('markers', [{ id: 'saved', target: saved.target, sequence: saved.sequence }]);
        run('dismiss');
        expect(run('position', 'saved')).toMatchObject({ x: 190, y: 160 });
    });

    it('does not outline or capture document gaps, but still allows a region drag there', () => {
        vi.spyOn(document, 'elementFromPoint').mockReturnValue(document.body);
        point('move', 200, 200);
        expect(shadow.querySelector('.hover, .element-label')).toBeNull();
        point('down', 200, 200);
        point('up', 200, 200);
        expect(run('poll')).toEqual({});
        point('down', 200, 200, true);
        point('move', 250, 250, true);
        expect(shadow.querySelector('.selected')).not.toBeNull();
        point('up', 250, 250, true);
        expect((run('poll') as AnnotationGuestPoll).selection?.target.kind).toBe('regions');
        expect(shadow.querySelector('.selected')).toBeNull();
        expect(shadow.querySelector('.selected-element')).not.toBeNull();
        expect(shadow.querySelector<HTMLElement>('.annotation-cursor')?.dataset.kind).toBe('');
    });

    it('draws one rectangle without Shift accumulation, supports Space suspension and dismiss', () => {
        point('down', 30, 40, true);
        point('move', 60, 70, true);
        point('up', 60, 70, true);
        point('down', 100, 80, true);
        point('up', 140, 100, true);
        const result = run('poll') as AnnotationGuestPoll;
        expect(result.selection?.target).toEqual({
            kind: 'regions',
            rects: [{ x: 100, y: 80, width: 40, height: 20 }],
        });
        run('space', true);
        point('down', 35, 40);
        point('up', 35, 40);
        expect(run('poll')).toEqual({});
        run('space', false);
        run('dismiss');
        expect(run('verify', result.selection!.sequence)).toBe(false);
    });

    it('keeps trusted Space from the site while comments run, and only then', () => {
        const press = (type: string, init: KeyboardEventInit, trusted = true) => {
            const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
            if (trusted) Object.defineProperty(event, 'isTrusted', { value: true });
            const seen = vi.fn();
            element.addEventListener(type, seen);
            element.dispatchEvent(event);
            element.removeEventListener(type, seen);
            return { prevented: event.defaultPrevented, reached: seen.mock.calls.length > 0 };
        };
        const kept = { prevented: true, reached: false };
        const passed = { prevented: false, reached: true };
        for (const type of ['keydown', 'keypress', 'keyup'])
            expect(press(type, { code: 'Space', key: ' ' })).toEqual(kept);
        run('space', true);
        expect(press('keydown', { code: 'Space', key: ' ', repeat: true })).toEqual(kept);
        run('space', false);
        expect(press('keydown', { code: 'Space', key: ' ' }, false)).toEqual(passed);
        expect(press('keydown', { code: 'Space', key: ' ', metaKey: true })).toEqual(passed);
        expect(press('keydown', { code: 'KeyA', key: 'a' })).toEqual(passed);
        run('stop');
        expect(press('keydown', { code: 'Space', key: ' ' })).toEqual(passed);
    });

    it('hides the flying cursor on Space and restores it without another mouse move', () => {
        point('move', 35, 40);
        const cursor = shadow.querySelector<HTMLElement>('.annotation-cursor')!;
        expect(cursor.dataset.kind).toBe('comment');
        run('space', true);
        expect(cursor.dataset.kind).toBe('');
        run('space', { held: false, point: { x: 120, y: 90, visualScale: 1 } });
        expect(cursor.dataset.kind).toBe('comment');
        expect(cursor.style.transform).toBe('translate(120px, 90px) scale(1)');
    });

    it('restores the cursor at the current pointer on dismissal and hides it outside the page', () => {
        point('down', 35, 40);
        point('up', 35, 40);
        run('dismiss', { x: 120, y: 90, visualScale: 0.5 });
        const cursor = shadow.querySelector<HTMLElement>('.annotation-cursor')!;
        expect(cursor.style.transform).toBe('translate(120px, 90px) scale(0.5)');
        expect(cursor.dataset.kind).toBe('comment');
        run('editor');
        run('dismiss');
        expect(cursor.dataset.kind).toBe('');
    });

    it('refuses a visible password field and invalidates regions on viewport changes', () => {
        const input = document.createElement('input');
        input.type = 'password';
        vi.spyOn(input, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 90, 20));
        document.body.append(input);
        point('down', 40, 50);
        point('up', 40, 50);
        expect(run('poll')).toEqual({ reason: 'sensitive-surface' });
        input.remove();
        point('down', 40, 50, true);
        point('up', 65, 70, true);
        const selection = (run('poll') as AnnotationGuestPoll).selection!;
        expect(run('verify', selection.sequence)).toBe(true);
        const original = window.innerWidth;
        vi.spyOn(window, 'innerWidth', 'get').mockReturnValue(original - 20);
        window.dispatchEvent(new Event('resize'));
        expect(run('verify', selection.sequence)).toBe(false);
    });

    it('only exposes marker IDs from the current visible set and hides stale anchors', async () => {
        point('down', 40, 50);
        point('up', 40, 50);
        const result = run('poll') as AnnotationGuestPoll;
        const selection = result.selection!;
        expect(run('bind', { id: 'comment-a', sequence: selection.sequence })).toBe(true);
        run('dismiss');
        run('markers', [{ id: 'comment-a', target: selection.target }]);
        const marker = shadow.querySelector<HTMLButtonElement>('button.annotation-pin')!;
        expect(point('move', 50, 40)).toEqual({
            id: 'comment-a',
            position: { x: 40, y: 50, viewport: { width: innerWidth, height: innerHeight } },
        });
        expect(marker.hasAttribute('data-hovered')).toBe(true);
        expect(shadow.querySelector<HTMLElement>('.annotation-cursor')?.dataset.kind).toBe('pointer');
        expect(shadow.querySelector('button.annotation-pin')).toBe(marker);
        expect(point('move', 100, 100)).toBeNull();
        expect(marker.hasAttribute('data-hovered')).toBe(false);
        expect(shadow.querySelector<HTMLElement>('.annotation-cursor')?.dataset.kind).toBe('comment');
        point('down', 50, 40);
        point('up', 50, 40);
        expect(run('poll')).toEqual({
            markerId: 'comment-a',
            markerAnchor: { x: 40, y: 50, viewport: { width: innerWidth, height: innerHeight } },
        });
        run('markers', []);
        point('down', 50, 40);
        point('up', 50, 40);
        expect((run('poll') as AnnotationGuestPoll).markerId).toBeUndefined();
        element.remove();
        await new Promise(resolve => setTimeout(resolve, 0));
        run('markers', [{ id: 'comment-a', target: selection.target }]);
        point('down', 50, 40);
        point('up', 50, 40);
        expect((run('poll') as AnnotationGuestPoll).markerId).toBeUndefined();
    });
    it('keeps an element marker through unrelated mutations but drops changed or reparented targets', () => {
        element.textContent = 'original example';
        point('down', 40, 50);
        point('up', 40, 50);
        const selection = (run('poll') as AnnotationGuestPoll).selection!;
        expect(run('bind', { id: 'keep', sequence: selection.sequence })).toBe(true);
        run('dismiss');
        const unrelated = document.createElement('aside');
        document.body.append(unrelated);
        unrelated.textContent = 'unrelated update';
        run('markers', [{ id: 'keep', target: selection.target }]);
        point('down', 50, 40);
        point('up', 50, 40);
        expect(run('poll')).toEqual({
            markerId: 'keep',
            markerAnchor: { x: 40, y: 50, viewport: { width: innerWidth, height: innerHeight } },
        });
        element.textContent = 'changed example';
        run('markers', [{ id: 'keep', target: selection.target }]);
        point('down', 50, 40);
        point('up', 50, 40);
        expect((run('poll') as AnnotationGuestPoll).markerId).toBeUndefined();
        point('down', 40, 50);
        point('up', 40, 50);
        const changed = (run('poll') as AnnotationGuestPoll).selection!;
        expect(run('bind', { id: 'moved', sequence: changed.sequence })).toBe(true);
        run('dismiss');
        unrelated.append(element);
        run('markers', [{ id: 'moved', target: changed.target }]);
        point('down', 50, 40);
        point('up', 50, 40);
        expect((run('poll') as AnnotationGuestPoll).markerId).toBeUndefined();
        unrelated.remove();
    });

    it('does not reuse a region when a different live element occupies a sample point', () => {
        point('down', 30, 40, true);
        point('up', 60, 70, true);
        const selection = (run('poll') as AnnotationGuestPoll).selection!;
        expect(run('bind', { id: 'region', sequence: selection.sequence })).toBe(true);
        run('dismiss');
        const overlay = document.createElement('aside');
        document.body.append(overlay);
        vi.spyOn(document, 'elementFromPoint').mockReturnValue(overlay);
        vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 30, 80, 60));
        run('markers', [{ id: 'region', target: selection.target }]);
        point('down', 35, 45);
        point('up', 35, 45);
        expect((run('poll') as AnnotationGuestPoll).markerId).toBeUndefined();
        overlay.remove();
    });

    it('clears an annotation-owned text range on Space and preserves a later native selection', () => {
        element.textContent = 'Hello world';
        const node = element.firstChild!;
        const originalCaret = Object.getOwnPropertyDescriptor(document, 'caretPositionFromPoint');
        Object.defineProperty(document, 'caretPositionFromPoint', {
            configurable: true,
            value: (x: number) => ({ offsetNode: node, offset: x < 40 ? 0 : 5 }),
        });
        const originalRects = Object.getOwnPropertyDescriptor(Range.prototype, 'getClientRects');
        Object.defineProperty(Range.prototype, 'getClientRects', {
            configurable: true,
            value: () => [new DOMRect(20, 30, 80, 60)],
        });
        try {
            point('move', 30, 40);
            const cursor = shadow.querySelector<HTMLElement>('.annotation-cursor')!;
            const bubble = cursor.querySelector('.bubble');
            expect(cursor.dataset.kind).toBe('text');
            const caret = cursor.querySelector('svg.caret')!;
            expect(caret.getAttribute('viewBox')).toBe('0 0 15 23');
            expect(caret.querySelector('path')?.getAttribute('paint-order')).toBe('stroke fill');
            expect(caret.querySelector('path')?.getAttribute('d')).toContain('M10.5927 3.50493');
            run('theme', '#8c8afa');
            expect((shadow.host as HTMLElement).style.getPropertyValue('--annotation-accent')).toBe('#8c8afa');
            run('theme', '#6d6af8');
            expect(shadow.querySelector('.hover')).not.toBeNull();
            expect(cursor.dataset.kind).toBe('text');
            expect(cursor.querySelector('.bubble')).toBe(bubble);
            expect(shadow.querySelector('.element-tag')?.textContent).toBe('div');
            expect(shadow.querySelector('.element-size')?.textContent).toBe('80 × 60');
            point('down', 30, 40);
            point('up', 30, 40);
            expect((run('poll') as AnnotationGuestPoll).selection?.target.kind).toBe('element');
            expect(shadow.querySelector('.selected-element')).not.toBeNull();
            expect(shadow.querySelector<HTMLElement>('.annotation-pin')?.dataset.enter).toBe('text');
            run('dismiss', { x: 30, y: 40, visualScale: 1 });
            expect(cursor.dataset.kind).toBe('text');
            expect(cursor.querySelector('.bubble')).toBe(bubble);
            expect(shadow.querySelector('.hover')).not.toBeNull();
            point('down', 30, 40);
            point('up', 50, 40);
            const selection = (run('poll') as AnnotationGuestPoll).selection!;
            expect(selection.target.kind).toBe('text');
            expect(window.getSelection()?.toString()).toBe('Hello');
            expect(selection.pin).toMatchObject({ x: 50, y: 40 });
            expect(shadow.querySelector('.outline')).toBeNull();
            expect(shadow.querySelector('.annotation-pin')).not.toBeNull();
            window.dispatchEvent(new Event('blur'));
            expect(window.getSelection()?.toString()).toBe('Hello');
            document.dispatchEvent(new Event('mouseleave'));
            expect(cursor.dataset.kind).toBe('');
            run('space', true);
            expect(window.getSelection()?.rangeCount).toBe(0);
            run('space', false);
            expect(window.getSelection()?.toString()).toBe('Hello');
            run('space', true);
            window.getSelection()?.setBaseAndExtent(node, 6, node, 11);
            run('space', false);
            run('dismiss');
            expect(window.getSelection()?.toString()).toBe('world');

            point('down', 30, 40);
            point('up', 50, 40);
            const second = (run('poll') as AnnotationGuestPoll).selection!;
            expect(run('bind', { id: 'text', sequence: second.sequence })).toBe(true);
            expect(window.getSelection()?.toString()).toBe('Hello');
            run('dismiss');
            expect(window.getSelection()?.rangeCount).toBe(0);
            const aside = document.createElement('aside');
            document.body.append(aside);
            run('markers', [{ id: 'text', target: second.target }]);
            point('down', 60, 30);
            point('up', 60, 30);
            expect(run('poll')).toEqual({
                markerId: 'text',
                markerAnchor: { x: 50, y: 40, viewport: { width: innerWidth, height: innerHeight } },
            });
            node.textContent = 'Hello NEW';
            run('markers', [{ id: 'text', target: second.target }]);
            point('down', 60, 30);
            point('up', 60, 30);
            expect((run('poll') as AnnotationGuestPoll).markerId).toBeUndefined();
            aside.remove();

            point('down', 30, 40);
            point('up', 50, 40);
            expect(window.getSelection()?.toString()).toBe('Hello');
            run('stop');
            expect(window.getSelection()?.rangeCount).toBe(0);
            window.getSelection()?.setBaseAndExtent(node, 6, node, 9);
            run('install');
            run('stop');

            expect(window.getSelection()?.toString()).toBe('NEW');
        } finally {
            window.getSelection()?.removeAllRanges();
            if (originalCaret) Object.defineProperty(document, 'caretPositionFromPoint', originalCaret);
            else Reflect.deleteProperty(document, 'caretPositionFromPoint');
            if (originalRects) Object.defineProperty(Range.prototype, 'getClientRects', originalRects);
            else Reflect.deleteProperty(Range.prototype, 'getClientRects');
        }
    });
});
