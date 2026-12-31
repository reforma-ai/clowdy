import { THEMES, type Theme } from '@clowdy/constants';
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { useSyncExternalStore } from 'react';

import {
    buildColorSchemeCss,
    type ColorSchemeConfig,
    type ColorSchemeState,
    CUSTOM_PRESET_ID,
    colorSchemeSignature,
    DEFAULT_PRESET_ID,
    defaultColorSchemeState,
    findPreset,
    isSameColorConfig,
    parseThemeString,
    resolveModeConfig,
    sanitizeColorSchemeState,
    sanitizeConfig,
    type ThemeMode,
} from './colorScheme';

const THEME_KEY = 'clowdy:theme';
const COLOR_SCHEME_KEY = 'clowdy:color-scheme';
const COLOR_SCHEME_STYLE_ID = 'clowdy-color-scheme';
const COLOR_SCHEME_ATTR = 'data-color-scheme';

/** How the system bars of a phone should look to be one piece with the page. */
export interface SystemBarTheme {
    dark: boolean;
    /** The page's background, as a CSS color. */
    backgroundColor: string;
}

let theme: Theme = 'system';
let colorScheme: ColorSchemeState = defaultColorSchemeState();
let storageBound = false;
const systemBarListeners = new Set<(bars: SystemBarTheme) => void>();
const themeListeners = new Set<() => void>();

function readStoredTheme(): Theme {
    try {
        const stored = localStorage.getItem(THEME_KEY);

        return THEMES.find(candidate => candidate === stored) ?? 'system';
    } catch {
        return 'system';
    }
}

function readStoredColorScheme(): ColorSchemeState {
    try {
        const raw = localStorage.getItem(COLOR_SCHEME_KEY);
        if (!raw) return defaultColorSchemeState();

        return sanitizeColorSchemeState(JSON.parse(raw));
    } catch {
        return defaultColorSchemeState();
    }
}

function persistColorScheme(next: ColorSchemeState): void {
    try {
        const defaults = defaultColorSchemeState();
        const isPristine =
            next.light.preset === DEFAULT_PRESET_ID &&
            next.dark.preset === DEFAULT_PRESET_ID &&
            isSameColorConfig(next.light.custom, defaults.light.custom) &&
            isSameColorConfig(next.dark.custom, defaults.dark.custom);
        if (isPristine) {
            localStorage.removeItem(COLOR_SCHEME_KEY);
        } else {
            localStorage.setItem(COLOR_SCHEME_KEY, JSON.stringify(next));
        }
    } catch {
        // The choice still applies for this session.
    }
}

function applyColorSchemeToDocument(doc: Document, state: ColorSchemeState): void {
    const signature = colorSchemeSignature(state);
    const css = buildColorSchemeCss(state);
    const existing = doc.getElementById(COLOR_SCHEME_STYLE_ID);

    if (!signature || !css) {
        doc.documentElement.removeAttribute(COLOR_SCHEME_ATTR);
        existing?.remove();

        return;
    }

    let style = existing instanceof HTMLStyleElement ? existing : null;
    if (!style) {
        existing?.remove();
        style = doc.createElement('style');
        style.id = COLOR_SCHEME_STYLE_ID;
        doc.head.append(style);
    }
    if (style.textContent !== css) {
        style.textContent = css;
    }
    doc.documentElement.setAttribute(COLOR_SCHEME_ATTR, signature);
}

/** A phone paints its own bars, over and under an installed web app, in `theme-color`: the page's background, so they look like one piece with it. */
function paintSystemBars(): void {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');

    if (!meta && systemBarListeners.size === 0) return;

    const bars = getSystemBarTheme();
    if (meta) meta.content = bars.backgroundColor;
    for (const listener of [...systemBarListeners]) listener(bars);
}

function notifyThemeListeners(): void {
    for (const listener of [...themeListeners]) listener();
}

export function getSystemBarTheme(): SystemBarTheme {
    return {
        dark: document.documentElement.classList.contains('dark'),
        backgroundColor: getComputedStyle(document.body).backgroundColor,
    };
}

/** For a native shell, whose bars do not read `theme-color`: calls back at once and each time the bars are painted. Returns what stops it. */
export function onSystemBarThemeChange(listener: (bars: SystemBarTheme) => void): () => void {
    systemBarListeners.add(listener);
    listener(getSystemBarTheme());

    return () => void systemBarListeners.delete(listener);
}

/** Subscribes to changes in Light/Dark/System mode or custom color schemes. */
export function onThemeChange(listener: () => void): () => void {
    themeListeners.add(listener);

    return () => void themeListeners.delete(listener);
}

/** Mirrors the active theme class, color-scheme, and custom token stylesheet into a child popup document. */
export function syncThemeToDocument(target: Document): void {
    target.documentElement.className = document.documentElement.className;
    target.documentElement.style.colorScheme = document.documentElement.style.colorScheme;
    applyColorSchemeToDocument(target, colorScheme);
}

/** `.dark` on `<html>` switches the design tokens; `system` follows the OS appearance. */
function apply(): void {
    const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);

    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    applyColorSchemeToDocument(document, colorScheme);
    paintSystemBars();
    notifyThemeListeners();
}

export function getTheme(): Theme {
    return theme;
}

export function getResolvedThemeMode(): ThemeMode {
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function getColorSchemeState(): ColorSchemeState {
    return colorScheme;
}

export function useColorSchemeState(): ColorSchemeState {
    return useSyncExternalStore(onThemeChange, getColorSchemeState, getColorSchemeState);
}

/** Applies and remembers the appearance, and tells the window so its native material follows. */
export function setTheme(next: Theme): void {
    theme = next;

    try {
        localStorage.setItem(THEME_KEY, next);
    } catch {
        // The choice still applies for this session.
    }

    apply();
    void window.desktop?.setThemeSource(next);
}

function updateColorScheme(next: ColorSchemeState): void {
    colorScheme = next;
    persistColorScheme(next);
    applyColorSchemeToDocument(document, colorScheme);
    paintSystemBars();
    notifyThemeListeners();
}

/** Selects a named preset (including `default` or `custom`) for one mode, preserving saved custom values. */
export function setModeColorPreset(mode: ThemeMode, presetId: string): void {
    if (presetId !== CUSTOM_PRESET_ID && !findPreset(mode, presetId)) return;

    const current = colorScheme[mode];
    const nextMode = {
        preset: presetId,
        custom: current.custom,
    };

    updateColorScheme({
        ...colorScheme,
        [mode]: nextMode,
    });
}

/** Updates one or more custom fields (Base, Accent, Contrast) for a mode and switches that mode to `custom`. */
export function setModeCustomColors(mode: ThemeMode, patch: Partial<ColorSchemeConfig>): void {
    const baseConfig = resolveModeConfig(colorScheme, mode);
    const nextConfig = sanitizeConfig({ ...baseConfig, ...patch }, baseConfig);

    updateColorScheme({
        ...colorScheme,
        [mode]: {
            preset: CUSTOM_PRESET_ID,
            custom: nextConfig,
        },
    });
}

/** Resets a mode back to Clowdy's default Warm Workshop scheme and clears its saved custom values. */
export function resetModeColorScheme(mode: ThemeMode): void {
    const defaults = defaultColorSchemeState();

    updateColorScheme({
        ...colorScheme,
        [mode]: defaults[mode],
    });
}

/** Parses and applies a pasted theme string, targeting the mode matching its base luminance. */
export function applyThemeString(raw: string): { mode: ThemeMode; config: ColorSchemeConfig } | null {
    const parsed = parseThemeString(raw);
    if (!parsed) return null;

    setModeCustomColors(parsed.inferredMode, parsed.config);

    return { mode: parsed.inferredMode, config: parsed.config };
}

function handleStorage(event: StorageEvent): void {
    if (event.key === null) {
        theme = readStoredTheme();
        colorScheme = readStoredColorScheme();
        apply();
    } else if (event.key === THEME_KEY) {
        theme = readStoredTheme();
        apply();
    } else if (event.key === COLOR_SCHEME_KEY) {
        colorScheme = readStoredColorScheme();
        applyColorSchemeToDocument(document, colorScheme);
        paintSystemBars();
        notifyThemeListeners();
    }
}

/** Restores the remembered appearance and keeps `system` in step with the OS. */
export function initTheme(): void {
    theme = readStoredTheme();
    colorScheme = readStoredColorScheme();
    apply();
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', apply);
    // The background of a phone is not the one of a wide screen, and a tablet window can become either.
    matchMedia(COMPACT_SCREEN_QUERY).addEventListener('change', paintSystemBars);
    if (!storageBound) {
        storageBound = true;
        window.addEventListener('storage', handleStorage);
    }
    void window.desktop?.setThemeSource(theme);
}
