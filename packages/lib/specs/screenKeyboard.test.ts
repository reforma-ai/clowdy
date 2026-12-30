import { afterEach, describe, expect, it, vi } from 'vitest';

import { usesScreenKeyboard, watchScreenKeyboard } from '../src/screenKeyboard';

/** A window with what the module reads of it: the kind of its pointer, the height left for the page and the field that has the focus. */
function device({ touch = true, fine = false, stored = new Map<string, string>() } = {}) {
    const listeners = new Map<string, (event?: unknown) => void>();
    const view = {
        width: 390,
        height: 780,
        scale: 1,
        addEventListener: (_: string, listener: () => void) => listeners.set('resize', listener),
        removeEventListener: () => listeners.delete('resize'),
    };
    const flags = new Set<string>();
    const win = {
        matchMedia: (query: string) => ({
            get matches() {
                if (query === '(any-pointer: fine)' || query === '(pointer: fine)') return fine;
                return touch && (query !== '(pointer: coarse)' || !fine);
            },
            addEventListener: (_: string, listener: () => void) => listeners.set('pointer', listener),
            removeEventListener: () => listeners.delete('pointer'),
        }),
        visualViewport: view,
        localStorage: {
            getItem: (key: string) => stored.get(key) ?? null,
            setItem: (key: string, value: string) => stored.set(key, value),
            removeItem: (key: string) => stored.delete(key),
        },
        document: {
            documentElement: {
                toggleAttribute: (name: string, on: boolean) => (on ? flags.add(name) : flags.delete(name)),
                removeAttribute: (name: string) => flags.delete(name),
            },
            activeElement: { matches: () => true },
        },
        addEventListener: (type: string, listener: (event?: unknown) => void) => listeners.set(type, listener),
        removeEventListener: (type: string) => listeners.delete(type),
    };
    vi.stubGlobal('window', win);
    stop = watchScreenKeyboard(win as unknown as Window);

    return {
        stored,
        point: (next: boolean) => {
            touch = next;
            listeners.get('pointer')?.();
        },
        flagged: () => flags.has('data-screen-keyboard'),
        resize: (height: number, width = view.width) => {
            Object.assign(view, { height, width });
            listeners.get('resize')?.();
        },
        key: (code: string, key = 'a', isTrusted = true) =>
            listeners.get('keydown')?.({ code, key, isTrusted, isComposing: false }),
    };
}

let stop = () => {};

afterEach(() => {
    stop();
    vi.unstubAllGlobals();
});

describe('the keyboard in use', () => {
    it('is a real one on a computer', () => {
        const { flagged } = device({ touch: false });

        expect([usesScreenKeyboard(), flagged()]).toEqual([false, false]);
    });

    it('is on the screen of a touch device, until a key of a real one is pressed, which the next visit knows', () => {
        const first = device();
        expect([usesScreenKeyboard(), first.flagged()]).toEqual([true, true]);

        first.key('KeyA');
        expect([usesScreenKeyboard(), first.flagged()]).toEqual([false, false]);

        stop();
        device({ stored: first.stored });
        expect(usesScreenKeyboard()).toBe(false);
    });

    it('takes no key of a drawn keyboard for a real one', () => {
        const { key, resize } = device();

        key('', 'Enter');
        key('', 'Unidentified');
        resize(460);
        key('KeyA');

        expect(usesScreenKeyboard()).toBe(true);
    });

    it('is on the screen again once it takes its part of the page', () => {
        const { key, resize } = device();
        key('KeyA');

        resize(724);
        expect(usesScreenKeyboard()).toBe(false);

        resize(460);
        expect(usesScreenKeyboard()).toBe(true);
    });

    it('follows a device that changes from a finger to a trackpad and back', () => {
        const { flagged, point } = device();

        point(false);
        expect([usesScreenKeyboard(), flagged()]).toEqual([false, false]);

        point(true);
        expect([usesScreenKeyboard(), flagged()]).toEqual([true, true]);
    });

    it('is not told by turning the device over', () => {
        const { key, resize } = device();
        key('KeyA');

        resize(390, 780);

        expect(usesScreenKeyboard()).toBe(false);
    });

    it('keeps the software keyboard available with a fine trackpad pointer', () => {
        const { flagged } = device({ fine: true });

        expect([usesScreenKeyboard(), flagged()]).toEqual([true, true]);
    });

    it('recognizes a floating keyboard without a visual viewport resize', () => {
        const { key, flagged, stored } = device({
            fine: true,
            stored: new Map([['clowdy:hardware-keyboard', 'true']]),
        });

        key('');

        expect([usesScreenKeyboard(), flagged(), stored.size]).toEqual([true, true, 0]);
    });

    it('ignores synthetic software key events when a hardware keyboard was detected', () => {
        const { key, flagged } = device({ stored: new Map([['clowdy:hardware-keyboard', 'true']]) });

        key('', 'a', false);

        expect([usesScreenKeyboard(), flagged()]).toEqual([false, false]);
    });
});
