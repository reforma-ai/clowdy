import { afterEach, expect, it, vi } from 'vitest';

import { applyAppearance, readAppearance, setAppearance, watchAppearance } from './appearance';

afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
});
it('defaults to system and follows system changes until an explicit preference is saved', () => {
    const media = new EventTarget() as EventTarget & { matches: boolean };
    media.matches = true;
    vi.stubGlobal('matchMedia', () => media);
    const stop = watchAppearance();
    expect([readAppearance(), document.documentElement.dataset.theme]).toEqual(['system', 'dark']);
    setAppearance('light');
    media.dispatchEvent(new Event('change'));
    expect(document.documentElement.dataset.theme).toBe('light');
    setAppearance('system');
    media.matches = false;
    media.dispatchEvent(new Event('change'));
    expect(document.documentElement.dataset.theme).toBe('light');
    stop();
});
it('ignores an invalid stored preference', () => {
    localStorage.setItem('clowdy-appearance', 'unexpected');
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    applyAppearance();
    expect(document.documentElement.dataset.theme).toBe('dark');
});
