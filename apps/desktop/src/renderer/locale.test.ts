// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { DesktopBridge } from '../shared/bridge';

beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    window.desktop = undefined;
});

afterEach(() => vi.unstubAllGlobals());

it('uses a saved explicit choice in a renderer without a shell', async () => {
    localStorage.setItem('clowdy:locale', 'ru');
    const locale = await import('./locale');
    await locale.initLocale();
    expect([locale.getLocaleChoice(), document.documentElement.lang]).toEqual(['ru', 'ru']);
});

it('does not let a delayed boot snapshot replace a new choice', async () => {
    let finish!: (value: { choice: 'en'; locale: 'en' }) => void;
    window.desktop = {
        getLocale: () =>
            new Promise(resolve => {
                finish = resolve;
            }),
    } as DesktopBridge;
    const locale = await import('./locale');
    const boot = locale.initLocale();
    locale.setLocaleChoice('es');
    finish({ choice: 'en', locale: 'en' });
    await boot;
    expect([locale.getLocaleChoice(), document.documentElement.lang, localStorage.getItem('clowdy:locale')]).toEqual([
        'es',
        'es',
        'es',
    ]);
});

it('keeps the latest rapid choice while shell writes finish', async () => {
    let finish!: () => void;
    let stored = 'en';
    window.desktop = {
        setLocale: async choice => {
            if (choice === 'es')
                await new Promise<void>(resolve => {
                    finish = resolve;
                });
            stored = choice;
            return { choice, locale: choice === 'system' ? 'en' : choice };
        },
    } as DesktopBridge;
    const locale = await import('./locale');
    locale.setLocaleChoice('es');
    await Promise.resolve();
    locale.setLocaleChoice('ru');
    finish();
    await vi.waitFor(() => expect(stored).toBe('ru'));
    expect([locale.getLocaleChoice(), document.documentElement.lang]).toEqual(['ru', 'ru']);
});

it('migrates the local choice when a newly installed shell has no saved preference', async () => {
    localStorage.setItem('clowdy:locale', 'ru');
    const setLocale = vi.fn(async () => ({ choice: 'ru', locale: 'ru', persisted: true }) as const);
    vi.stubGlobal('desktop', {
        getLocale: async () => ({ choice: 'system', locale: 'en', persisted: false }),
        setLocale,
    } satisfies Pick<DesktopBridge, 'getLocale' | 'setLocale'>);
    const locale = await import('./locale');
    await locale.initLocale();
    expect([setLocale.mock.calls, locale.getLocaleChoice(), document.documentElement.lang]).toEqual([
        [['ru']],
        'ru',
        'ru',
    ]);
});
