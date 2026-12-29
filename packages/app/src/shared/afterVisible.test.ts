// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { afterVisible } from './afterVisible';

const show = (state: DocumentVisibilityState) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
};

describe('a delay that counts only time on screen', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('runs once after the delay in a visible page', () => {
        const run = vi.fn();
        afterVisible(run, 3000);
        vi.advanceTimersByTime(2999);
        expect(run).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        show('visible');
        vi.advanceTimersByTime(3000);
        expect(run).toHaveBeenCalledOnce();
    });

    it.each([
        ['starts in a hidden page', true],
        ['is under way when the page is hidden', false],
    ])('gives the whole delay after the return when it %s', (_, hiddenFirst) => {
        const run = vi.fn();
        if (hiddenFirst) show('hidden');
        afterVisible(run, 3000);
        if (!hiddenFirst) {
            vi.advanceTimersByTime(2000);
            show('hidden');
        }
        vi.advanceTimersByTime(60_000);
        show('visible');
        vi.advanceTimersByTime(2999);
        expect(run).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(run).toHaveBeenCalledOnce();
    });

    it('does nothing once canceled, also when the page returns', () => {
        const run = vi.fn();
        const cancel = afterVisible(run, 3000);
        cancel();
        show('visible');
        vi.advanceTimersByTime(3000);
        expect(run).not.toHaveBeenCalled();
    });
});
