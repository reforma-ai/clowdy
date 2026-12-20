// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

const KEY = 'clowdy:space-switcher-mode';

/** The preference is read once, when its module loads, so each case loads it again over the storage it set up. */
async function load() {
    vi.resetModules();

    return (await import('./spaceSwitcherPreference')).spaceSwitcher;
}

beforeEach(() => localStorage.clear());

describe('the space switcher preference', () => {
    it('starts on the top tabs when nothing was chosen', async () => {
        expect((await load()).mode).toBe('tabs');
    });

    it.each(['selector', 'tabs', 'rail'] as const)('keeps the chosen layout %s', async mode => {
        localStorage.setItem(KEY, JSON.stringify(mode));

        expect((await load()).mode).toBe(mode);
    });

    it('falls back to the top tabs for a value it does not know', async () => {
        localStorage.setItem(KEY, JSON.stringify('carousel'));

        expect((await load()).mode).toBe('tabs');
    });

    it('remembers a choice for the next start', async () => {
        (await load()).setMode('selector');

        expect((await load()).mode).toBe('selector');
    });
});
