// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { followedPreferences, onPreferenceChosen, takePreference } from './stores/followedPreferences';
import {
    applyThemeString,
    canAddCustomTheme,
    deleteCustomTheme,
    getColorSchemeState,
    getSystemBarTheme,
    getTheme,
    initTheme,
    onSystemBarThemeChange,
    resetModeColorScheme,
    saveCustomTheme,
    setColorSchemePreview,
    setModeThemeSelection,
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

describe('custom color schemes and account sync', () => {
    it('syncs custom themes via followPreferences while keeping active device selection local', () => {
        const synced = followedPreferences().map(entry => entry.key);
        expect(synced).toContain('clowdy:custom-themes');
        expect(synced).not.toContain('clowdy:color-scheme');
        expect(synced).not.toContain('clowdy:theme');

        // Receiving synced custom themes from the account makes them available immediately without changing device selection.
        const customPref = followedPreferences().find(entry => entry.key === 'clowdy:custom-themes')!;
        takePreference(customPref, [
            {
                id: 'custom-from-mac',
                name: 'Mac Indigo',
                mode: 'dark',
                config: { base: '#14151a', accent: '#6c79f2', contrast: 50 },
            },
        ]);
        expect(getColorSchemeState().customThemes).toHaveLength(1);
        expect(getColorSchemeState().customThemes[0].id).toBe('custom-from-mac');
        expect(getColorSchemeState().selection.dark).toBe('default');

        // Selecting it on this device applies its tokens.
        setModeThemeSelection('dark', 'custom-from-mac');
        expect(document.getElementById('clowdy-color-scheme')?.textContent).toContain('--color-primary: #6c79f2;');

        // Deleting it from another device falls back cleanly to Reforma default.
        takePreference(customPref, []);
        expect(document.getElementById('clowdy-color-scheme')).toBeNull();
    });

    it('creates, updates, deletes custom themes, and applies pasted Linear theme strings', () => {
        const created = saveCustomTheme({
            name: 'Warm Studio',
            mode: 'light',
            config: {
                base: '#f7f7f4',
                accent: '#d87347',
                contrast: 25,
                sidebar: { base: '#efece7', accent: '#d87347', contrast: 30 },
            },
        })!;

        expect(created).not.toBeNull();
        expect(getColorSchemeState().selection.light).toBe(created.id);
        expect(document.getElementById('clowdy-color-scheme')?.textContent).toContain('--color-background: #efece7;');

        const pasted = applyThemeString('#121824,#4f8cf5,55');
        expect(pasted?.mode).toBe('dark');
        expect(getColorSchemeState().selection.dark).toBe(pasted?.theme.id);
        expect(applyThemeString('invalid')).toBeNull();

        deleteCustomTheme(created.id);
        expect(getColorSchemeState().selection.light).toBe('default');
        expect(getColorSchemeState().customThemes.find(entry => entry.id === created.id)).toBeUndefined();
    });

    it('live-previews a draft theme and temporarily forces mode without persisting until saved', () => {
        setTheme('light');
        expect(document.documentElement.classList.contains('dark')).toBe(false);

        setColorSchemePreview({
            mode: 'dark',
            config: { base: '#14151a', accent: '#6c79f2', contrast: 50 },
            forceMode: true,
        });
        expect(document.documentElement.classList.contains('dark')).toBe(true);
        expect(document.getElementById('clowdy-color-scheme')?.textContent).toContain('--color-primary: #6c79f2;');
        expect(localStorage.getItem('clowdy:color-scheme')).toBeNull();
        expect(localStorage.getItem('clowdy:custom-themes')).toBeNull();

        setColorSchemePreview(null);
        expect(document.documentElement.classList.contains('dark')).toBe(false);
        expect(document.getElementById('clowdy-color-scheme')).toBeNull();
    });

    it('syncs active class and custom color scheme stylesheet into a child document and resets on storage clear', () => {
        setTheme('dark');
        setModeThemeSelection('dark', 'midnight');

        const childDoc = document.implementation.createHTMLDocument('popup');
        syncThemeToDocument(childDoc);

        expect(childDoc.documentElement.classList.contains('dark')).toBe(true);
        expect(childDoc.documentElement.getAttribute('data-color-scheme')).toBe(
            document.documentElement.getAttribute('data-color-scheme')
        );
        expect(childDoc.getElementById('clowdy-color-scheme')?.textContent).toBe(
            document.getElementById('clowdy-color-scheme')?.textContent
        );

        localStorage.clear();
        window.dispatchEvent(new StorageEvent('storage', { key: null }));
        expect(getColorSchemeState().selection.dark).toBe('default');
        expect(document.getElementById('clowdy-color-scheme')).toBeNull();

        resetModeColorScheme('dark');
        expect(getColorSchemeState().selection.dark).toBe('default');
    });

    it('notifies account sync on legacy v1 migration and refuses creating past MAX_CUSTOM_THEMES without dropping existing themes', () => {
        const chosen = vi.fn();
        const stop = onPreferenceChosen(chosen);
        localStorage.setItem(
            'clowdy:color-scheme',
            JSON.stringify({
                light: { preset: 'custom', custom: { base: '#f7f7f4', accent: '#d87347', contrast: 30 } },
                dark: { preset: 'default', custom: { base: '#242526', accent: '#d97348', contrast: 40 } },
            })
        );
        initTheme();
        stop();

        expect(chosen).toHaveBeenCalledWith(expect.objectContaining({ key: 'clowdy:custom-themes' }));
        expect(getColorSchemeState().customThemes).toHaveLength(1);

        // Fill up to the 24-theme limit; the 25th save must return null and preserve the first theme.
        const firstId = getColorSchemeState().customThemes[0].id;
        for (let i = 1; i < 24; i++) {
            expect(
                saveCustomTheme(
                    { name: `Theme ${i}`, mode: 'dark', config: { base: '#14151a', accent: '#6c79f2', contrast: 45 } },
                    { select: false }
                )
            ).not.toBeNull();
        }
        expect(canAddCustomTheme()).toBe(false);
        expect(
            saveCustomTheme({
                name: 'Overflow',
                mode: 'dark',
                config: { base: '#14151a', accent: '#6c79f2', contrast: 45 },
            })
        ).toBeNull();
        expect(getColorSchemeState().customThemes).toHaveLength(24);
        expect(getColorSchemeState().customThemes[0].id).toBe(firstId);
    });
});
