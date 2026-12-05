// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import styles from './ComposerSurface.module.css';
import { startComposerRing } from './composerRing';

let stop: (() => void) | undefined;
const cards: HTMLElement[] = [];

function addCard(attributes: Record<string, string> = {}) {
    const card = document.createElement('div');
    card.className = styles.surface;
    for (const [name, value] of Object.entries(attributes)) card.setAttribute(name, value);
    document.body.append(card);
    cards.push(card);

    return card;
}

const angleOf = (card: HTMLElement) => card.getAttribute('data-ring-angle');
/** The angle in degrees, or `NaN` for none. A timer may fire a few milliseconds late, which is one step more or less than the clock says. */
const degrees = (card: HTMLElement) => Number.parseFloat(angleOf(card) ?? 'NaN');
const setVisibility = (state: 'hidden' | 'visible') =>
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) });
});

afterEach(() => {
    stop?.();
    stop = undefined;
    for (const card of cards.splice(0)) card.remove();
    Reflect.deleteProperty(document, 'visibilityState');
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('the ring of the composer card', () => {
    it('turns once in six seconds, in steps of five degrees', () => {
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
        const card = addCard();
        stop = startComposerRing();
        expect(angleOf(card)).toBe('0deg');
        vi.advanceTimersByTime(1500);
        expect(Math.abs(degrees(card) - 90)).toBeLessThanOrEqual(5);
        vi.advanceTimersByTime(1500);
        expect(Math.abs(degrees(card) - 180)).toBeLessThanOrEqual(5);
        vi.advanceTimersByTime(2900);
        expect(degrees(card)).toBeGreaterThanOrEqual(350);
        expect(degrees(card) % 5).toBe(0);
        vi.advanceTimersByTime(200);
        expect(degrees(card)).toBeLessThanOrEqual(10);
    });

    it('touches a card 12 times a second at most', () => {
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
        const card = addCard();
        const writes = vi.spyOn(card, 'setAttribute');
        stop = startComposerRing();
        writes.mockClear();
        vi.advanceTimersByTime(10_000);
        expect(writes.mock.calls.length).toBeLessThanOrEqual(121);
        expect(writes.mock.calls.length).toBeGreaterThanOrEqual(115);
    });

    it('moves a card that appears later, and one in each place that composers are', () => {
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
        stop = startComposerRing();
        vi.advanceTimersByTime(2000);
        const first = addCard();
        const second = addCard();
        vi.advanceTimersByTime(300);
        expect(angleOf(first)).toBe(angleOf(second));
        expect(angleOf(first)).not.toBeNull();
    });

    it('leaves the ring of a card that nobody can write to standing still', () => {
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
        const card = addCard();
        stop = startComposerRing();
        vi.advanceTimersByTime(1000);
        expect(angleOf(card)).not.toBeNull();
        card.setAttribute('data-disabled', '');
        vi.advanceTimersByTime(100);
        expect(angleOf(card)).toBeNull();
        card.removeAttribute('data-disabled');
        vi.advanceTimersByTime(100);
        expect(angleOf(card)).not.toBeNull();
    });

    it('does not move anything while the window is hidden, and goes on when it shows again', () => {
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
        const card = addCard();
        stop = startComposerRing();
        vi.advanceTimersByTime(500);
        setVisibility('hidden');
        vi.advanceTimersByTime(500);
        const seen = angleOf(card);
        const writes = vi.spyOn(card, 'setAttribute');
        vi.advanceTimersByTime(3000);
        expect(writes).not.toHaveBeenCalled();
        expect(angleOf(card)).toBe(seen);
        setVisibility('visible');
        vi.advanceTimersByTime(300);
        expect(angleOf(card)).not.toBe(seen);
    });

    it('does nothing where the browser cannot read an angle from an attribute, which is left to the animation of the stylesheet', () => {
        vi.stubGlobal('CSS', { supports: vi.fn(() => false) });
        const card = addCard();
        stop = startComposerRing();
        vi.advanceTimersByTime(3000);
        expect(angleOf(card)).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('does nothing more once stopped', () => {
        vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
        const card = addCard();
        const stopRing = startComposerRing();
        vi.advanceTimersByTime(500);
        stopRing();
        const seen = angleOf(card);
        vi.advanceTimersByTime(3000);
        expect(angleOf(card)).toBe(seen);
        expect(vi.getTimerCount()).toBe(0);
    });
});
