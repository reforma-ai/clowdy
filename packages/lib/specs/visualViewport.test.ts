// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { watchVisualViewport } from '../src/visualViewport';

function frame({ height = 1024, offsetTop = 0, innerHeight = 1024, available = true } = {}) {
    const viewport = Object.assign(new EventTarget(), { height, offsetTop });
    const win = Object.assign(new EventTarget(), { innerHeight, visualViewport: available ? viewport : null });
    const element = document.createElement('div');
    const stop = watchVisualViewport(element, win as unknown as Window);

    return { viewport, win, style: element.style, stop };
}

describe('visual viewport shell clearance', () => {
    it('uses the exact visible frame through keyboard resize and pan, then clears it on close', () => {
        const { viewport, style, stop } = frame();

        viewport.height = 600;
        viewport.dispatchEvent(new Event('resize'));
        expect(style).toMatchObject({ top: '0px', height: '600px', bottom: 'auto' });
        expect(style.getPropertyValue('--keyboard-height')).toBe('424px');

        viewport.offsetTop = 80;
        viewport.dispatchEvent(new Event('scroll'));
        expect(style).toMatchObject({ top: '80px', height: '600px', bottom: 'auto' });

        Object.assign(viewport, { height: 1024, offsetTop: 0 });
        viewport.dispatchEvent(new Event('resize'));
        expect(style).toMatchObject({ top: '', height: '', bottom: '' });
        expect(style.getPropertyValue('--keyboard-height')).toBe('');
        stop();
    });

    it('does not subtract the keyboard twice when Android already resizes the layout viewport', () => {
        const { viewport, win, style, stop } = frame({ height: 600, innerHeight: 600 });

        expect(style).toMatchObject({ top: '', height: '', bottom: '' });

        // Layout viewport changes can arrive after the visual viewport event.
        win.innerHeight = 1024;
        win.dispatchEvent(new Event('resize'));
        expect(style).toMatchObject({ top: '0px', height: '600px', bottom: 'auto' });

        win.innerHeight = 600;
        win.dispatchEvent(new Event('resize'));
        expect(style).toMatchObject({ top: '', height: '', bottom: '' });
        stop();
    });

    it('restores the shell and ignores subsequent viewport events after stopping', () => {
        const { viewport, style, stop } = frame({ height: 600, offsetTop: 40 });

        stop();
        viewport.height = 500;
        viewport.dispatchEvent(new Event('resize'));
        viewport.dispatchEvent(new Event('scroll'));

        expect(style).toMatchObject({ top: '', height: '', bottom: '' });
    });

    it('leaves normal desktop and unavailable visual viewports alone', () => {
        const desktop = frame({ height: 1023 });
        const unavailable = frame({ available: false });

        expect([desktop.style, unavailable.style]).toMatchObject([
            { top: '', height: '', bottom: '' },
            { top: '', height: '', bottom: '' },
        ]);
        desktop.stop();
        unavailable.stop();
    });

    it('follows viewport panning even when its height has not changed', () => {
        const { style, stop } = frame({ offsetTop: 20 });

        expect(style).toMatchObject({ top: '20px', height: '1024px', bottom: 'auto' });
        stop();
    });
});
