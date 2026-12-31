// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    applyThemeString,
    getColorSchemeState,
    getSystemBarTheme,
    getTheme,
    initTheme,
    onSystemBarThemeChange,
    resetModeColorScheme,
    setModeColorPreset,
    setModeCustomColors,
    setTheme,
    syncThemeToDocument,
} from './theme';

function stubDarkSystem(dark: boolean) {
    vi.stubGlobal('matchMedia', () => ({ matches: dark, addEventListener: () => undefined }));
}

beforeEach(() => {
    localStorage.clear();
    document.documentElement.className = '';
    document.documentElement.removeAttribute('data-color-scheme');
    document.getElementById('clowdy-color-scheme')?.remove();
    window.desktop = undefined;
    stubDarkSystem(false);
    initTheme();
});

describe('theme', () => {
    it('follows the system appearance by default', () => {
        stubDarkSystem(true);
        initTheme();

        expect(getTheme()).toBe('system');
        expect(document.documentElement.classList.contains('dark')).toBe(true);
    });

    it('applies and remembers an explicit choice, whatever the system says', () => {
        stubDarkSystem(true);
        setTheme('light');

        expect(document.documentElement.classList.contains('dark')).toBe(false);
        expect(localStorage.getItem('clowdy:theme')).toBe('light');

        initTheme();
        expect(getTheme()).toBe('light');
        expect(document.documentElement.style.colorScheme).toBe('light');
    });

    it('tells the window, so the native material follows', () => {
        const setThemeSource = vi.fn(async () => undefined);

        window.desktop = {
            platform: 'darwin',
            material: true,
            setThemeSource,
            chooseDirectories: async () => [],
            onDaemonChange: () => () => undefined,
            ready: async () => undefined,
            getUpdateStatus: async () => ({ shell: '0.1.2', bundle: 0, ready: null, daemonWaiting: false }),
            onUpdateStatus: () => () => undefined,
            restartToUpdate: async () => undefined,
            replaceDaemon: async () => undefined,
            getOpenApps: async () => ({ editors: [], terminals: [], fileManagers: [] }),
            openPath: async () => undefined,
            readClipboardFiles: async () => [],
            writeClipboardFiles: async () => undefined,
            pasteClipboardFiles: async () => undefined,
            onFindCommand: () => () => undefined,
        };
        setTheme('dark');

        expect(setThemeSource).toHaveBeenCalledWith('dark');
        expect(document.documentElement.classList.contains('dark')).toBe(true);
    });

    it("keeps the phone's own bars at the color of the page", () => {
        document.head.innerHTML =
            '<meta name="theme-color" content="#000"><style>body { background-color: #f8f7f5 } .dark body { background-color: #242526 }</style>';
        const bars = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!;

        setTheme('light');
        expect(bars.content).toBe(getComputedStyle(document.body).backgroundColor);
        const light = bars.content;

        setTheme('dark');
        expect(bars.content).toBe(getComputedStyle(document.body).backgroundColor);
        expect(bars.content).not.toBe(light);
        document.head.innerHTML = '';
    });

    it('falls back to the system appearance when the stored value is unknown or storage throws', () => {
        localStorage.setItem('clowdy:theme', 'sepia');
        initTheme();
        expect(getTheme()).toBe('system');

        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
            throw new Error('blocked');
        });
        expect(() => initTheme()).not.toThrow();
        vi.restoreAllMocks();
    });
});

it('tells a native shell the colors of its bars at once and at each change, until it stops listening', () => {
    document.head.innerHTML =
        '<style>body { background-color: #f8f7f5 } .dark body { background-color: #242526 }</style>';
    setTheme('light');
    const bars = vi.fn();
    const stop = onSystemBarThemeChange(bars);
    const light = getSystemBarTheme();
    setTheme('dark');
    const dark = getSystemBarTheme();
    stop();
    setTheme('light');

    expect(bars.mock.calls).toEqual([[light], [dark]]);
    expect([light.dark, dark.dark]).toEqual([false, true]);
    expect(light.backgroundColor).not.toBe(dark.backgroundColor);
    document.head.innerHTML = '';
});

describe('custom color schemes', () => {
    it('injects and removes the scoped token stylesheet and persists across initTheme', () => {
        expect(document.getElementById('clowdy-color-scheme')).toBeNull();
        expect(document.documentElement.hasAttribute('data-color-scheme')).toBe(false);

        setModeColorPreset('dark', 'linear');
        expect(document.getElementById('clowdy-color-scheme')?.textContent).toContain('--color-primary: #6c79f2;');
        expect(document.documentElement.getAttribute('data-color-scheme')).toContain('d:#14151A,#6C79F2,45');
        expect(localStorage.getItem('clowdy:color-scheme')).toContain('"preset":"linear"');

        // Re-init restores persisted scheme.
        document.getElementById('clowdy-color-scheme')?.remove();
        document.documentElement.removeAttribute('data-color-scheme');
        initTheme();
        expect(getColorSchemeState().dark.preset).toBe('linear');
        expect(document.getElementById('clowdy-color-scheme')).not.toBeNull();

        // Resetting removes the style tag and clears storage.
        resetModeColorScheme('dark');
        expect(document.getElementById('clowdy-color-scheme')).toBeNull();
        expect(document.documentElement.hasAttribute('data-color-scheme')).toBe(false);
        expect(localStorage.getItem('clowdy:color-scheme')).toBeNull();
    });

    it('switches a mode to custom on color tweaks and applies pasted Linear theme strings', () => {
        setModeCustomColors('light', { accent: '#5e6ad2', contrast: 70 });
        expect(getColorSchemeState().light).toEqual({
            preset: 'custom',
            custom: { base: '#f8f7f5', accent: '#5e6ad2', contrast: 70 },
        });

        const pasted = applyThemeString('#121824,#4f8cf5,55');
        expect(pasted).toEqual({
            mode: 'dark',
            config: { base: '#121824', accent: '#4f8cf5', contrast: 55 },
        });
        expect(getColorSchemeState().dark).toEqual({
            preset: 'custom',
            custom: { base: '#121824', accent: '#4f8cf5', contrast: 55 },
        });

        expect(applyThemeString('invalid')).toBeNull();
    });

    it('syncs active class and custom color scheme stylesheet into a child document', () => {
        setTheme('dark');
        setModeColorPreset('dark', 'midnight');

        const childDoc = document.implementation.createHTMLDocument('popup');
        syncThemeToDocument(childDoc);

        expect(childDoc.documentElement.classList.contains('dark')).toBe(true);
        expect(childDoc.documentElement.getAttribute('data-color-scheme')).toBe(
            document.documentElement.getAttribute('data-color-scheme')
        );
        expect(childDoc.getElementById('clowdy-color-scheme')?.textContent).toBe(
            document.getElementById('clowdy-color-scheme')?.textContent
        );
    });

    it('preserves saved custom colors when switching presets and resets on storage clear events', () => {
        setModeCustomColors('dark', { base: '#181420', accent: '#a975f7', contrast: 65 });
        setModeColorPreset('dark', 'linear');
        expect(getColorSchemeState().dark.preset).toBe('linear');
        expect(getColorSchemeState().dark.custom).toEqual({ base: '#181420', accent: '#a975f7', contrast: 65 });

        // Returning to default still keeps saved custom in storage until explicitly reset.
        setModeColorPreset('dark', 'default');
        expect(getColorSchemeState().dark.custom).toEqual({ base: '#181420', accent: '#a975f7', contrast: 65 });
        expect(localStorage.getItem('clowdy:color-scheme')).not.toBeNull();

        // Another window clearing localStorage fires a storage event with key: null.
        setModeColorPreset('dark', 'linear');
        localStorage.clear();
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(getColorSchemeState().dark.preset).toBe('default');
        expect(document.getElementById('clowdy-color-scheme')).toBeNull();
    });
});
