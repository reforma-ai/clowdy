import { THEMES, type Theme } from '@clowdy/constants';
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { useSyncExternalStore } from 'react';

import {
    type ActiveColorSchemeSelection,
    buildColorSchemeCss,
    type ColorSchemeConfig,
    type ColorSchemePreviewOverride,
    type ColorSchemeState,
    type CustomTheme,
    colorSchemeSignature,
    DEFAULT_PRESET_ID,
    defaultCustomThemeName,
    defaultModeConfig,
    defaultSelection,
    findCustomTheme,
    findPreset,
    MAX_CUSTOM_THEMES,
    nextUniqueThemeName,
    parseThemeString,
    sanitizeConfig,
    sanitizeCustomThemes,
    sanitizeSelection,
    type ThemeMode,
} from './colorScheme';
import { followPreferences, preferenceWritten } from './stores/followedPreferences';

const THEME_KEY = 'clowdy:theme';
/** Device-local active Light/Dark preset or custom theme IDs. */
const COLOR_SCHEME_KEY = 'clowdy:color-scheme';
/** Account-synced library of named custom themes available on every device of the person. */
const CUSTOM_THEMES_KEY = 'clowdy:custom-themes';
const COLOR_SCHEME_STYLE_ID = 'clowdy-color-scheme';
const COLOR_SCHEME_ATTR = 'data-color-scheme';

/** How the system bars of a phone should look to be one piece with the page. */
export interface SystemBarTheme {
    dark: boolean;
    /** The page's background, as a CSS color. */
    backgroundColor: string;
}

let theme: Theme = 'system';
let customThemes: CustomTheme[] = [];
let selection: ActiveColorSchemeSelection = defaultSelection();
let snapshot: ColorSchemeState = { selection, customThemes };
let activePreview: ColorSchemePreviewOverride | null = null;
let storageBound = false;
const systemBarListeners = new Set<(bars: SystemBarTheme) => void>();
const themeListeners = new Set<() => void>();

function rebuildSnapshot(): void {
    snapshot = { selection, customThemes };
}

function readStoredTheme(): Theme {
    try {
        const stored = localStorage.getItem(THEME_KEY);

        return THEMES.find(candidate => candidate === stored) ?? 'system';
    } catch {
        return 'system';
    }
}

function readStoredCustomThemes(): CustomTheme[] {
    try {
        const raw = localStorage.getItem(CUSTOM_THEMES_KEY);
        if (!raw) return [];

        return sanitizeCustomThemes(JSON.parse(raw));
    } catch {
        return [];
    }
}

function readStoredSelection(themes: CustomTheme[]): {
    selection: ActiveColorSchemeSelection;
    migratedCustoms: CustomTheme[];
} {
    try {
        const raw = localStorage.getItem(COLOR_SCHEME_KEY);
        if (!raw) return { selection: defaultSelection(), migratedCustoms: [] };

        return sanitizeSelection(JSON.parse(raw), themes);
    } catch {
        return { selection: defaultSelection(), migratedCustoms: [] };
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

function persistCustomThemes(next: CustomTheme[], notifyAccount = true): void {
    try {
        localStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(next));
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
    target.documentElement.className = document.documentElement.className;
    target.documentElement.style.colorScheme = document.documentElement.style.colorScheme;
    applyColorSchemeToDocument(target, snapshot, activePreview);
}

/** `.dark` on `<html>` switches the design tokens; `system` follows the OS appearance. */
function apply(): void {
    const naturalDark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);
    const dark = activePreview?.forceMode ? activePreview.mode === 'dark' : naturalDark;

    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    applyColorSchemeToDocument(document, snapshot, activePreview);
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

/** Selects a built-in preset or saved custom theme ID for one mode on this device. */
export function setModeThemeSelection(mode: ThemeMode, id: string): void {
    const valid = Boolean(findPreset(mode, id) || findCustomTheme(customThemes, id, mode));
    if (!valid) return;

    selection = { ...selection, [mode]: id };
    rebuildSnapshot();
    persistSelection(selection);
    apply();
}

function createThemeId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `custom-${crypto.randomUUID().slice(0, 8)}`;
    }

    return `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function canAddCustomTheme(state: ColorSchemeState = snapshot): boolean {
    return state.customThemes.length < MAX_CUSTOM_THEMES;
}

/**
 * Saves (creates or updates) a custom theme in the account-synced library and optionally selects it for its mode on this device.
 * Returns `null` when creating a new theme would exceed `MAX_CUSTOM_THEMES`, so existing themes are never silently dropped.
 */
export function saveCustomTheme(
    input: { id?: string; name: string; mode: ThemeMode; config: ColorSchemeConfig },
    options?: { select?: boolean }
): CustomTheme | null {
    const cleanName = input.name.trim().slice(0, 48) || defaultCustomThemeName(input.mode);
    const cleanConfig = sanitizeConfig(input.config, defaultModeConfig(input.mode));
    const existing = input.id ? findCustomTheme(customThemes, input.id) : undefined;
    if (!existing && customThemes.length >= MAX_CUSTOM_THEMES) {
        return null;
    }

    const saved: CustomTheme = existing
        ? { id: existing.id, name: cleanName, mode: input.mode, config: cleanConfig }
        : {
              id: input.id && !findPreset(input.mode, input.id) ? input.id : createThemeId(),
              name: cleanName,
              mode: input.mode,
              config: cleanConfig,
          };

    const nextThemes = existing
        ? customThemes.map(entry => (entry.id === existing.id ? saved : entry))
        : [...customThemes, saved];

    customThemes = nextThemes;
    if (existing && existing.mode !== saved.mode && selection[existing.mode] === existing.id) {
        selection = { ...selection, [existing.mode]: DEFAULT_PRESET_ID };
    }
    if (options?.select !== false) {
        selection = { ...selection, [saved.mode]: saved.id };
        persistSelection(selection);
    } else if (existing && existing.mode !== saved.mode) {
        persistSelection(selection);
    }
    rebuildSnapshot();
    persistCustomThemes(customThemes, true);
    apply();

    return saved;
}

/** Deletes a saved custom theme from the account-synced library, falling back to Reforma default if active on this device. */
export function deleteCustomTheme(id: string): void {
    const nextThemes = customThemes.filter(entry => entry.id !== id);
    if (nextThemes.length === customThemes.length) return;

    customThemes = nextThemes;
    let selectionChanged = false;
    const nextSelection = { ...selection };
    if (nextSelection.light === id) {
        nextSelection.light = DEFAULT_PRESET_ID;
        selectionChanged = true;
    }
    if (nextSelection.dark === id) {
        nextSelection.dark = DEFAULT_PRESET_ID;
        selectionChanged = true;
    }
    if (selectionChanged) {
        selection = nextSelection;
        persistSelection(selection);
    }

    rebuildSnapshot();
    persistCustomThemes(customThemes, true);
    apply();
}

/** Resets a mode on this device back to Reforma default. */
export function resetModeColorScheme(mode: ThemeMode): void {
    setModeThemeSelection(mode, DEFAULT_PRESET_ID);
}

/** Parses a pasted theme string, saves it as a custom theme synced to the account, and selects it for its mode. */
export function applyThemeString(
    raw: string,
    options?: { targetId?: string; name?: string; defaultName?: (mode: ThemeMode) => string }
): { mode: ThemeMode; theme: CustomTheme } | null {
    const parsed = parseThemeString(raw);
    if (!parsed) return null;

    const existing = options?.targetId
        ? findCustomTheme(customThemes, options.targetId, parsed.inferredMode)
        : undefined;
    const baseName =
        options?.name ??
        existing?.name ??
        parsed.name ??
        options?.defaultName?.(parsed.inferredMode) ??
        defaultCustomThemeName(parsed.inferredMode);
    const resolvedName = existing ? baseName : nextUniqueThemeName(baseName, customThemes, parsed.inferredMode);
    const saved = saveCustomTheme(
        {
            id: existing?.id,
            name: resolvedName,
            mode: parsed.inferredMode,
            config: parsed.config,
        },
        { select: true }
    );
    if (!saved) return null;

    return { mode: parsed.inferredMode, theme: saved };
}

function reloadFromStorage(): void {
    customThemes = readStoredCustomThemes();
    const { selection: storedSelection, migratedCustoms } = readStoredSelection(customThemes);
    if (migratedCustoms.length > 0) {
        const room = Math.max(0, MAX_CUSTOM_THEMES - customThemes.length);
        const added = migratedCustoms.slice(0, room);
        if (added.length > 0) {
            customThemes = [...customThemes, ...added];
            persistCustomThemes(customThemes, true);
        }
        // Reconcile selection against the merged library in case the cap prevented adding a migrated entry.
        const reconciled: ActiveColorSchemeSelection = {
            light:
                findPreset('light', storedSelection.light) ||
                findCustomTheme(customThemes, storedSelection.light, 'light')
                    ? storedSelection.light
                    : DEFAULT_PRESET_ID,
            dark:
                findPreset('dark', storedSelection.dark) || findCustomTheme(customThemes, storedSelection.dark, 'dark')
                    ? storedSelection.dark
                    : DEFAULT_PRESET_ID,
        };
        persistSelection(reconciled);
        selection = reconciled;
        rebuildSnapshot();
        return;
    }
    selection = storedSelection;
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
    } else if (event.key === COLOR_SCHEME_KEY || event.key === CUSTOM_THEMES_KEY) {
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
        isOffered: value => Array.isArray(value) && value.length > 0,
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
