import { SHIKI_THEME_DARK, SHIKI_THEME_LIGHT, THEMES, type Theme } from '@clowdy/constants';
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { useSyncExternalStore } from 'react';

import {
    type ActiveColorSchemeSelection,
    buildColorSchemeCss,
    type CodeHighlighterTheme,
    type ColorSchemeConfig,
    type ColorSchemePreviewOverride,
    type ColorSchemeState,
    CUSTOM_THEME_ID,
    colorSchemeSignature,
    DEFAULT_DARK_TRANSLUCENCY,
    DEFAULT_LIGHT_TRANSLUCENCY,
    DEFAULT_PRESET_ID,
    defaultModeConfig,
    defaultSelection,
    findPreset,
    hasSavedCustomThemes,
    inferModeFromBase,
    parseThemeString,
    resolveCodeHighlighterTheme,
    resolveWindowTranslucency,
    type SavedCustomThemes,
    sanitizeConfig,
    sanitizeCustomThemes,
    sanitizeSelection,
    sanitizeWindowTranslucency,
    type ThemeMode,
    type WindowTranslucencyOverrides,
} from './colorScheme';
import { followPreferences, preferenceWritten } from './stores/followedPreferences';

const THEME_KEY = 'clowdy:theme';
/** Device-local active Light/Dark preset or custom theme IDs. */
const COLOR_SCHEME_KEY = 'clowdy:color-scheme';
/** Device-local manual window translucency overrides (`0..100` per mode). */
const WINDOW_TRANSLUCENCY_KEY = 'clowdy:window-translucency';
/** Account-synced library of named custom themes available on every device of the person. */
const CUSTOM_THEMES_KEY = 'clowdy:custom-themes';
const COLOR_SCHEME_STYLE_ID = 'clowdy-color-scheme';
const COLOR_SCHEME_ATTR = 'data-color-scheme';
const WINDOW_MATERIAL_TINT_VAR = '--window-material-tint';

/** How the system bars of a phone should look to be one piece with the page. */
export interface SystemBarTheme {
    dark: boolean;
    /** The page's background, as a CSS color. */
    backgroundColor: string;
}

let theme: Theme = 'system';
let customThemes: SavedCustomThemes = {};
let selection: ActiveColorSchemeSelection = defaultSelection();
let windowTranslucency: WindowTranslucencyOverrides = {};
let snapshot: ColorSchemeState = { selection, customThemes };
let activePreview: ColorSchemePreviewOverride | null = null;
let storageBound = false;
const systemBarListeners = new Set<(bars: SystemBarTheme) => void>();
const themeListeners = new Set<() => void>();

function rebuildSnapshot(): void {
    snapshot = { selection, customThemes };
}

function readStoredWindowTranslucency(): WindowTranslucencyOverrides {
    try {
        const raw = localStorage.getItem(WINDOW_TRANSLUCENCY_KEY);
        if (!raw) return {};

        return sanitizeWindowTranslucency(JSON.parse(raw));
    } catch {
        return {};
    }
}

function persistWindowTranslucency(next: WindowTranslucencyOverrides): void {
    try {
        if (next.light === undefined && next.dark === undefined) {
            localStorage.removeItem(WINDOW_TRANSLUCENCY_KEY);
        } else {
            localStorage.setItem(WINDOW_TRANSLUCENCY_KEY, JSON.stringify(next));
        }
    } catch {
        // The choice still applies for this session.
    }
}

function applyWindowMaterialTint(doc: Document, mode: ThemeMode): void {
    const translucency = resolveWindowTranslucency(snapshot, mode, windowTranslucency, activePreview);
    const baseDefault = mode === 'dark' ? DEFAULT_DARK_TRANSLUCENCY : DEFAULT_LIGHT_TRANSLUCENCY;
    if (translucency === baseDefault) {
        doc.documentElement.style.removeProperty(WINDOW_MATERIAL_TINT_VAR);
    } else {
        doc.documentElement.style.setProperty(WINDOW_MATERIAL_TINT_VAR, `${100 - translucency}%`);
    }
}

function readStoredTheme(): Theme {
    try {
        const stored = localStorage.getItem(THEME_KEY);

        return THEMES.find(candidate => candidate === stored) ?? 'system';
    } catch {
        return 'system';
    }
}

function readStoredCustomThemes(): SavedCustomThemes {
    try {
        const raw = localStorage.getItem(CUSTOM_THEMES_KEY);
        if (!raw) return {};

        return sanitizeCustomThemes(JSON.parse(raw));
    } catch {
        return {};
    }
}

function readStoredSelection(themes: SavedCustomThemes): {
    selection: ActiveColorSchemeSelection;
    migratedCustoms: SavedCustomThemes;
} {
    try {
        const raw = localStorage.getItem(COLOR_SCHEME_KEY);
        if (!raw) return { selection: defaultSelection(), migratedCustoms: {} };

        return sanitizeSelection(JSON.parse(raw), themes);
    } catch {
        return { selection: defaultSelection(), migratedCustoms: {} };
    }
}

function persistSelection(next: ActiveColorSchemeSelection): void {
    try {
        if (next.light === DEFAULT_PRESET_ID && next.dark === DEFAULT_PRESET_ID) {
            localStorage.removeItem(COLOR_SCHEME_KEY);
        } else {
            localStorage.setItem(COLOR_SCHEME_KEY, JSON.stringify(next));
        }
    } catch {
        // The choice still applies for this session.
    }
}

function persistCustomThemes(next: SavedCustomThemes, notifyAccount = true): void {
    try {
        if (!hasSavedCustomThemes(next)) {
            localStorage.removeItem(CUSTOM_THEMES_KEY);
        } else {
            localStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(next));
        }
        if (notifyAccount) preferenceWritten(CUSTOM_THEMES_KEY);
    } catch {
        // The choice still applies for this session.
    }
}

function applyColorSchemeToDocument(
    doc: Document,
    state: ColorSchemeState,
    preview: ColorSchemePreviewOverride | null
): void {
    const signature = colorSchemeSignature(state, preview);
    const css = buildColorSchemeCss(state, preview);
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
    const mode = getResolvedThemeMode();
    target.documentElement.className = document.documentElement.className;
    target.documentElement.style.colorScheme = document.documentElement.style.colorScheme;
    applyColorSchemeToDocument(target, snapshot, activePreview);
    applyWindowMaterialTint(target, mode);
}

/** `.dark` on `<html>` switches the design tokens; `system` follows the OS appearance. */
function apply(): void {
    const naturalDark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    const dark = activePreview?.forceMode ? activePreview.mode === 'dark' : naturalDark;
    const mode: ThemeMode = dark ? 'dark' : 'light';

    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.style.colorScheme = mode;
    applyColorSchemeToDocument(document, snapshot, activePreview);
    applyWindowMaterialTint(document, mode);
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
    return snapshot;
}

export function useColorSchemeState(): ColorSchemeState {
    return useSyncExternalStore(onThemeChange, getColorSchemeState, getColorSchemeState);
}

export function getWindowTranslucencyOverrides(): WindowTranslucencyOverrides {
    return windowTranslucency;
}

export function useWindowTranslucencyOverrides(): WindowTranslucencyOverrides {
    return useSyncExternalStore(onThemeChange, getWindowTranslucencyOverrides, getWindowTranslucencyOverrides);
}

export function getEffectiveWindowTranslucency(mode: ThemeMode = getResolvedThemeMode()): number {
    return resolveWindowTranslucency(snapshot, mode, windowTranslucency, activePreview);
}

/** Sets a manual device-local window translucency override (`0..100`) for one mode. */
export function setModeWindowTranslucency(mode: ThemeMode, value: number): void {
    const clamped = Math.round(Math.min(100, Math.max(0, value)));
    windowTranslucency = { ...windowTranslucency, [mode]: clamped };
    persistWindowTranslucency(windowTranslucency);
    apply();
}

/** Clears the manual window translucency override for one mode so it follows the active theme's auto value. */
export function resetModeWindowTranslucency(mode: ThemeMode): void {
    if (windowTranslucency[mode] === undefined) return;
    const next: WindowTranslucencyOverrides = { ...windowTranslucency };
    delete next[mode];
    windowTranslucency = next;
    persistWindowTranslucency(windowTranslucency);
    apply();
}

/** Returns the Shiki syntax theme matching the currently active mode and color scheme preset. */
export function getActiveCodeHighlighterTheme(): CodeHighlighterTheme {
    const mode = getResolvedThemeMode();
    if (activePreview && activePreview.mode === mode) {
        return inferModeFromBase(activePreview.config.base) === 'dark' ? SHIKI_THEME_DARK : SHIKI_THEME_LIGHT;
    }

    return resolveCodeHighlighterTheme(snapshot, mode);
}

/** Subscribes React components to the active Shiki syntax theme. */
export function useCodeHighlighterTheme(): CodeHighlighterTheme {
    return useSyncExternalStore(onThemeChange, getActiveCodeHighlighterTheme, getActiveCodeHighlighterTheme);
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

/** Sets a live preview while editing a custom theme in Settings; pass `null` to clear and restore the active theme. */
export function setColorSchemePreview(preview: ColorSchemePreviewOverride | null): void {
    activePreview = preview;
    apply();
}

/** Selects a built-in preset or `'custom'` for one mode on this device. */
export function setModeThemeSelection(mode: ThemeMode, id: string): void {
    const valid = Boolean(findPreset(mode, id) || (id === CUSTOM_THEME_ID && customThemes[mode]));
    if (!valid) return;

    selection = { ...selection, [mode]: id };
    rebuildSnapshot();
    persistSelection(selection);
    apply();
}

/** Saves the single account-synced custom theme for a mode and optionally selects it on this device. */
export function saveCustomTheme(
    mode: ThemeMode,
    config: ColorSchemeConfig,
    options?: { select?: boolean }
): ColorSchemeConfig {
    const cleanConfig = sanitizeConfig(config, defaultModeConfig(mode));
    customThemes = { ...customThemes, [mode]: cleanConfig };

    if (options?.select !== false) {
        selection = { ...selection, [mode]: CUSTOM_THEME_ID };
        persistSelection(selection);
    }
    rebuildSnapshot();
    persistCustomThemes(customThemes, true);
    apply();

    return cleanConfig;
}

/** Resets a mode on this device back to Reforma default. */
export function resetModeColorScheme(mode: ThemeMode): void {
    setModeThemeSelection(mode, DEFAULT_PRESET_ID);
}

/** Parses a pasted theme string, saves it into that mode's custom slot synced to the account, and selects it. */
export function applyThemeString(raw: string): { mode: ThemeMode; config: ColorSchemeConfig } | null {
    const parsed = parseThemeString(raw);
    if (!parsed) return null;

    const config = saveCustomTheme(parsed.inferredMode, parsed.config, { select: true });

    return { mode: parsed.inferredMode, config };
}

function reloadFromStorage(): void {
    customThemes = readStoredCustomThemes();
    const { selection: storedSelection, migratedCustoms } = readStoredSelection(customThemes);
    if (hasSavedCustomThemes(migratedCustoms)) {
        customThemes = { ...migratedCustoms, ...customThemes };
        persistCustomThemes(customThemes, true);
        persistSelection(storedSelection);
    }
    selection = storedSelection;
    windowTranslucency = readStoredWindowTranslucency();
    rebuildSnapshot();
}

function handleStorage(event: StorageEvent): void {
    if (event.key === null) {
        theme = readStoredTheme();
        reloadFromStorage();
        apply();
    } else if (event.key === THEME_KEY) {
        theme = readStoredTheme();
        apply();
    } else if (
        event.key === COLOR_SCHEME_KEY ||
        event.key === CUSTOM_THEMES_KEY ||
        event.key === WINDOW_TRANSLUCENCY_KEY
    ) {
        reloadFromStorage();
        apply();
    }
}

followPreferences(
    [CUSTOM_THEMES_KEY],
    () => {
        reloadFromStorage();
        apply();
    },
    {
        isOffered: value => hasSavedCustomThemes(sanitizeCustomThemes(value)),
    }
);

/** Restores the remembered appearance and keeps `system` in step with the OS. */
export function initTheme(): void {
    theme = readStoredTheme();
    activePreview = null;
    reloadFromStorage();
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
