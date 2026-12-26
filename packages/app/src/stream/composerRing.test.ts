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
const setVisibility = (state: 'hidden' | 'visible') => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
    document.dispatchEvent(new Event('visibilitychange'));
};

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubGlobal('CSS', { supports: vi.fn(() => true) });
    vi.stubGlobal('IntersectionObserver', undefined);
    vi.spyOn(window, 'matchMedia').mockReturnValue({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    } as unknown as MediaQueryList);
});

afterEach(() => {
    stop?.();
    stop = undefined;
    for (const card of cards.splice(0)) card.remove();
    Reflect.deleteProperty(document, 'visibilityState');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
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

    it('leaves the ring still when reduced motion is requested', () => {
        vi.spyOn(window, 'matchMedia').mockReturnValue({
            matches: true,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        } as unknown as MediaQueryList);
        const card = addCard();
        stop = startComposerRing();
        vi.advanceTimersByTime(3000);
        expect(angleOf(card)).toBeNull();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('pauses rings outside their scrollport and resumes them when visible', () => {
        let changed!: IntersectionObserverCallback;
        const observer = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
        vi.stubGlobal(
            'IntersectionObserver',
            class {
                constructor(callback: IntersectionObserverCallback) {
                    changed = callback;
                }
                observe = observer.observe;
                unobserve = observer.unobserve;
                disconnect = observer.disconnect;
            }
        );
        const card = addCard();
        stop = startComposerRing();
        vi.advanceTimersByTime(500);
        expect(angleOf(card)).toBeNull();
        changed(
            [{ target: card, isIntersecting: true } as unknown as IntersectionObserverEntry],
            observer as unknown as IntersectionObserver
        );
        vi.advanceTimersByTime(100);
        expect(angleOf(card)).not.toBeNull();
        changed(
            [{ target: card, isIntersecting: false } as unknown as IntersectionObserverEntry],
            observer as unknown as IntersectionObserver
        );
        const seen = angleOf(card);
        vi.advanceTimersByTime(1000);
        expect(angleOf(card)).toBe(seen);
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
