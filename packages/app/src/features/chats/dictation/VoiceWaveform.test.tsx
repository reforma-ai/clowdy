// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { COMPACT_SAMPLE_MS, compactBars, pushBar, SAMPLE_MS, VoiceWaveform, waveAmplitude } from './VoiceWaveform';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('the bars', () => {
    it('lie flat for silence and room noise, and grow with the voice', () => {
        expect(waveAmplitude(0)).toBe(0);
        expect(waveAmplitude(0.2)).toBe(0);
        expect(waveAmplitude(Number.NaN)).toBe(0);
        expect(waveAmplitude(0.5)).toBeGreaterThan(0.2);
        expect(waveAmplitude(0.7)).toBeGreaterThan(waveAmplitude(0.5));
        expect(waveAmplitude(1)).toBe(1);
    });

    it('keep the newest readings that fit, oldest first', () => {
        expect(pushBar([0.1, 0.2], 0.3, 3)).toEqual([0.1, 0.2, 0.3]);
        expect(pushBar([0.1, 0.2, 0.3], 0.4, 3)).toEqual([0.2, 0.3, 0.4]);
    });

    it('of the compact mark come from the latest four readings', () => {
        expect(compactBars([0.1, 0.2, 0.3, 0.4, 0.5])).toEqual([0.3, 0.5, 0.4, 0.2]);
        expect(compactBars([0.5])).toEqual([0, 0.5, 0, 0]);
    });
});

describe('the waveform', () => {
    let container: HTMLDivElement;
    let root: Root;

    let reduced = false;

    beforeEach(() => {
        reduced = false;
        vi.spyOn(window, 'matchMedia').mockImplementation(
            query => ({ matches: reduced, media: query }) as MediaQueryList
        );
        vi.useFakeTimers();
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it('reads the microphone on its own clock while it is live, and stops when it is not', () => {
        const level = vi.fn(() => 0.6);

        act(() => root.render(<VoiceWaveform level={level} />));
        act(() => vi.advanceTimersByTime(SAMPLE_MS * 5));
        expect(level).toHaveBeenCalledTimes(5);

        act(() => root.render(<VoiceWaveform level={level} active={false} />));
        act(() => vi.advanceTimersByTime(SAMPLE_MS * 5));
        expect(level).toHaveBeenCalledTimes(5);
    });

    it('reads half as often when the system asks for less motion', () => {
        const level = vi.fn(() => 0.6);

        reduced = true;
        act(() => root.render(<VoiceWaveform level={level} />));
        act(() => vi.advanceTimersByTime(SAMPLE_MS * 4));
        expect(level).toHaveBeenCalledTimes(2);
    });

    it('stops reading when it leaves the page', () => {
        const level = vi.fn(() => 0.6);

        act(() => root.render(<VoiceWaveform level={level} compact />));
        act(() => vi.advanceTimersByTime(COMPACT_SAMPLE_MS * 2));
        expect(level).toHaveBeenCalledTimes(2);

        act(() => root.render(<span />));
        act(() => vi.advanceTimersByTime(COMPACT_SAMPLE_MS * 4));
        expect(level).toHaveBeenCalledTimes(2);
    });

    it('is hidden from screen readers', () => {
        act(() => root.render(<VoiceWaveform level={() => 0} />));

        expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
    });
});
