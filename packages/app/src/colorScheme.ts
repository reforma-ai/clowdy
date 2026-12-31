import {
    clamp,
    compositeOver,
    contrastRatio,
    ensureContrast,
    hexToRgb,
    normalizeHex,
    oklchToHex,
    oklchToRgb,
    pickReadableForeground,
    rgbaString,
    rgbToHex,
    rgbToOklch,
} from './colorMath';

export type ThemeMode = 'light' | 'dark';

export interface ColorSchemeConfig {
    /** Base chrome/surface hex color (#rrggbb). */
    base: string;
    /** Primary accent hex color (#rrggbb). */
    accent: string;
    /** Relative contrast level (0..100, default 40). */
    contrast: number;
}

export interface ColorSchemePreset {
    id: string;
    config: ColorSchemeConfig;
}

/** A user-defined custom theme synced across the user's account. */
export interface CustomTheme {
    id: string;
    name: string;
    mode: ThemeMode;
    config: ColorSchemeConfig;
}

/** Per-device active theme ID for each mode (a built-in preset ID or a CustomTheme ID). */
export interface ActiveColorSchemeSelection {
    light: string;
    dark: string;
}

/** Combined runtime view of per-device active selection and account-synced custom themes. */
export interface ColorSchemeState {
    selection: ActiveColorSchemeSelection;
    customThemes: CustomTheme[];
}

export const DEFAULT_CONTRAST = 40;
export const DEFAULT_PRESET_ID = 'default';
export const MAX_CUSTOM_THEMES = 24;

export const LIGHT_PRESETS: readonly ColorSchemePreset[] = [
    { id: 'default', config: { base: '#f8f7f5', accent: '#d97348', contrast: 40 } },
    { id: 'high-contrast', config: { base: '#ffffff', accent: '#c95428', contrast: 85 } },
    { id: 'pure', config: { base: '#ffffff', accent: '#5e6ad2', contrast: 45 } },
    { id: 'nordic', config: { base: '#f4f6f9', accent: '#4f83f3', contrast: 45 } },
    { id: 'botanical', config: { base: '#f4f7f4', accent: '#3f8a5c', contrast: 42 } },
    { id: 'blossom', config: { base: '#faf5f6', accent: '#d44d7a', contrast: 42 } },
];

export const DARK_PRESETS: readonly ColorSchemePreset[] = [
    { id: 'default', config: { base: '#242526', accent: '#d97348', contrast: 40 } },
    { id: 'high-contrast', config: { base: '#111214', accent: '#f08b65', contrast: 85 } },
    { id: 'linear', config: { base: '#14151a', accent: '#6c79f2', contrast: 45 } },
    { id: 'midnight', config: { base: '#121824', accent: '#4f8cf5', contrast: 48 } },
    { id: 'evergreen', config: { base: '#141d18', accent: '#52b074', contrast: 45 } },
    { id: 'velvet', config: { base: '#1c1622', accent: '#a975f7', contrast: 46 } },
];

export function presetsForMode(mode: ThemeMode): readonly ColorSchemePreset[] {
    return mode === 'dark' ? DARK_PRESETS : LIGHT_PRESETS;
}

export function findPreset(mode: ThemeMode, id: string): ColorSchemePreset | undefined {
    return presetsForMode(mode).find(preset => preset.id === id);
}

export function defaultModeConfig(mode: ThemeMode): ColorSchemeConfig {
    return { ...presetsForMode(mode)[0].config };
}

export function defaultSelection(): ActiveColorSchemeSelection {
    return { light: DEFAULT_PRESET_ID, dark: DEFAULT_PRESET_ID };
}

export function isSameColorConfig(a: ColorSchemeConfig, b: ColorSchemeConfig): boolean {
    return a.base === b.base && a.accent === b.accent && a.contrast === b.contrast;
}

export function sanitizeConfig(raw: unknown, fallback: ColorSchemeConfig): ColorSchemeConfig {
    if (!raw || typeof raw !== 'object') return { ...fallback };
    const candidate = raw as Record<string, unknown>;
    const base = typeof candidate.base === 'string' ? (normalizeHex(candidate.base) ?? fallback.base) : fallback.base;
    const accent =
        typeof candidate.accent === 'string' ? (normalizeHex(candidate.accent) ?? fallback.accent) : fallback.accent;
    const contrast =
        typeof candidate.contrast === 'number' && Number.isFinite(candidate.contrast)
            ? Math.round(clamp(candidate.contrast, 0, 100))
            : fallback.contrast;

    return { base, accent, contrast };
}

export function defaultCustomThemeName(mode: ThemeMode): string {
    return mode === 'dark' ? 'Custom dark' : 'Custom light';
}

export function nextUniqueThemeName(
    baseName: string,
    existing: readonly CustomTheme[],
    mode: ThemeMode,
    excludeId?: string
): string {
    const trimmed = baseName.trim().slice(0, 48) || defaultCustomThemeName(mode);
    const taken = new Set(
        existing
            .filter(entry => entry.mode === mode && entry.id !== excludeId)
            .map(entry => entry.name.trim().toLowerCase())
    );
    if (!taken.has(trimmed.toLowerCase())) return trimmed;

    let index = 2;
    while (index < 1000) {
        const suffix = ` ${index}`;
        const candidate = `${trimmed.slice(0, 48 - suffix.length).trimEnd()}${suffix}`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
        index++;
    }

    return trimmed;
}

export function sanitizeCustomThemes(raw: unknown): CustomTheme[] {
    if (!Array.isArray(raw)) return [];

    const seen = new Set<string>();
    const result: CustomTheme[] = [];

    for (const item of raw) {
        if (result.length >= MAX_CUSTOM_THEMES) break;
        if (!item || typeof item !== 'object') continue;
        const entry = item as Record<string, unknown>;
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        if (!id || id === DEFAULT_PRESET_ID || seen.has(id)) continue;
        const mode: ThemeMode = entry.mode === 'dark' ? 'dark' : entry.mode === 'light' ? 'light' : 'light';
        if (findPreset(mode, id)) continue;
        const name =
            typeof entry.name === 'string' && entry.name.trim()
                ? entry.name.trim().slice(0, 48)
                : defaultCustomThemeName(mode);
        const config = sanitizeConfig(entry.config, defaultModeConfig(mode));
        seen.add(id);
        result.push({ id, name, mode, config });
    }

    return result;
}

export function sanitizeSelection(
    raw: unknown,
    customThemes: readonly CustomTheme[]
): { selection: ActiveColorSchemeSelection; migratedCustoms: CustomTheme[] } {
    const defaults = defaultSelection();
    if (!raw || typeof raw !== 'object') return { selection: defaults, migratedCustoms: [] };
    const candidate = raw as Record<string, unknown>;
    const migratedCustoms: CustomTheme[] = [];

    const parseSlot = (mode: ThemeMode, value: unknown): string => {
        if (typeof value === 'string') {
            if (findPreset(mode, value)) return value;
            if (customThemes.some(theme => theme.id === value && theme.mode === mode)) return value;

            return DEFAULT_PRESET_ID;
        }
        // Migrate legacy v1 per-mode `{ preset, custom }` entries seamlessly.
        if (value && typeof value === 'object') {
            const legacy = value as Record<string, unknown>;
            const preset = typeof legacy.preset === 'string' ? legacy.preset : DEFAULT_PRESET_ID;
            if (preset !== 'custom' && findPreset(mode, preset)) {
                return preset;
            }
            if (preset === 'custom') {
                const config = sanitizeConfig(legacy.custom, defaultModeConfig(mode));
                const id = `custom-migrated-${mode}`;
                if (!customThemes.some(theme => theme.id === id)) {
                    migratedCustoms.push({ id, name: defaultCustomThemeName(mode), mode, config });
                }

                return id;
            }
        }

        return DEFAULT_PRESET_ID;
    };

    return {
        selection: {
            light: parseSlot('light', candidate.light),
            dark: parseSlot('dark', candidate.dark),
        },
        migratedCustoms,
    };
}

export function findCustomTheme(
    customThemes: readonly CustomTheme[],
    id: string,
    mode?: ThemeMode
): CustomTheme | undefined {
    return customThemes.find(theme => theme.id === id && (mode === undefined || theme.mode === mode));
}

export function customThemesForMode(customThemes: readonly CustomTheme[], mode: ThemeMode): CustomTheme[] {
    return customThemes.filter(theme => theme.mode === mode);
}

/** Returns the active theme ID for a mode, falling back to `default` if a synced custom theme was deleted. */
export function resolveActiveId(state: ColorSchemeState, mode: ThemeMode): string {
    const chosen = state.selection[mode];
    if (findPreset(mode, chosen)) return chosen;
    if (findCustomTheme(state.customThemes, chosen, mode)) return chosen;

    return DEFAULT_PRESET_ID;
}

/** Returns the active Base/Accent/Contrast/Sidebar values for a mode. */
export function resolveModeConfig(state: ColorSchemeState, mode: ThemeMode): ColorSchemeConfig {
    const activeId = resolveActiveId(state, mode);
    const custom = findCustomTheme(state.customThemes, activeId, mode);
    if (custom) return custom.config;

    return findPreset(mode, activeId)?.config ?? defaultModeConfig(mode);
}

/** Formats a mode's scheme into a compact Linear-style shareable string. */
export function formatThemeString(config: ColorSchemeConfig): string {
    const base = (normalizeHex(config.base) ?? '#f8f7f5').toUpperCase();
    const accent = (normalizeHex(config.accent) ?? '#d97348').toUpperCase();
    const contrast = Math.round(clamp(config.contrast, 0, 100));

    return `${base},${accent},${contrast}`;
}

export interface ParsedThemeString {
    config: ColorSchemeConfig;
    inferredMode: ThemeMode;
    name?: string;
}

/**
 * Parses a pasted theme string:
 * - Clowdy / Linear 3-part: `#F8F7F5,#D97348,40` (or 2-part `#F8F7F5,#D97348`, or 6-part strings where trailing sidebar values are ignored)
 * - Legacy Linear 6-hex string (e.g. from linear.style): `#bg,#text,#sidebar,#sidebarText,#accent,#accentText`
 * - JSON object: `{ "base": "#...", "accent": "#...", "contrast": 40 }`
 */
export function parseThemeString(raw: string): ParsedThemeString | null {
    const text = raw.trim();
    if (!text) return null;

    if (text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text) as Record<string, unknown>;
            const base = typeof parsed.base === 'string' ? normalizeHex(parsed.base) : null;
            const accent = typeof parsed.accent === 'string' ? normalizeHex(parsed.accent) : null;
            if (!base || !accent) return null;
            const contrast =
                typeof parsed.contrast === 'number' && Number.isFinite(parsed.contrast)
                    ? Math.round(clamp(parsed.contrast, 0, 100))
                    : DEFAULT_CONTRAST;
            const name =
                typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim().slice(0, 48) : undefined;

            return {
                config: { base, accent, contrast },
                inferredMode: inferModeFromBase(base),
                ...(name && { name }),
            };
        } catch {
            return null;
        }
    }

    const parts = text
        .split(/[\s,;/]+/)
        .map(part => part.trim())
        .filter(Boolean);

    if (parts.length < 2) return null;

    const hexes = parts.map(normalizeHex);
    // Legacy Linear 6-hex format: `#bg,#text,#sidebar,#sidebarText,#accent,#accentText`.
    if (parts.length >= 5 && hexes[0] && hexes[1] && hexes[2] && hexes[3] && hexes[4]) {
        const base = hexes[0];
        const accent = hexes[4];

        return {
            config: { base, accent, contrast: 45 },
            inferredMode: inferModeFromBase(base),
        };
    }

    const base = hexes[0];
    const accent = hexes[1];
    if (!base || !accent) return null;

    let contrast = DEFAULT_CONTRAST;
    if (parts[2] !== undefined) {
        const parsedNumber = Number(parts[2].replace(/%$/, ''));
        if (!Number.isFinite(parsedNumber)) return null;
        contrast = Math.round(clamp(parsedNumber, 0, 100));
    }

    return {
        config: { base, accent, contrast },
        inferredMode: inferModeFromBase(base),
    };
}

export function inferModeFromBase(baseHex: string): ThemeMode {
    const { l } = rgbToOklch(hexToRgb(baseHex));

    return l >= 0.55 ? 'light' : 'dark';
}

const ALPHA_STEPS = [
    ['a5', 0.05],
    ['a8', 0.08],
    ['a10', 0.1],
    ['a15', 0.15],
    ['a20', 0.2],
    ['a30', 0.3],
    ['a40', 0.4],
    ['a50', 0.5],
    ['a60', 0.6],
    ['a70', 0.7],
    ['a80', 0.8],
    ['a90', 0.9],
] as const;

/** Generates primitive and semantic CSS token overrides for one mode in OKLCH. */
export function generateModeTokens(config: ColorSchemeConfig, mode: ThemeMode): Record<string, string> {
    const baseHex = normalizeHex(config.base) ?? defaultModeConfig(mode).base;
    const accentHex = normalizeHex(config.accent) ?? defaultModeConfig(mode).accent;
    const contrast = clamp(config.contrast, 0, 100);
    const t = contrast / 100;
    const spread = 0.55 + t * 1.15;

    const baseRgb = hexToRgb(baseHex);
    const baseLch = rgbToOklch(baseRgb);
    const accentRgb = hexToRgb(accentHex);
    const accentLch = rgbToOklch(accentRgb);

    const h = baseLch.h;
    const tokens: Record<string, string> = {};

    const accentLight = oklchToHex({
        l: clamp(accentLch.l + 0.065, 0.15, 0.96),
        c: accentLch.c * 0.96,
        h: accentLch.h,
    });
    const primaryScale: Record<string, string> = {
        '50': oklchToHex({ l: 0.965, c: Math.min(accentLch.c * 0.22, 0.03), h: accentLch.h }),
        '100': oklchToHex({ l: 0.92, c: Math.min(accentLch.c * 0.38, 0.06), h: accentLch.h }),
        '200': oklchToHex({ l: 0.84, c: Math.min(accentLch.c * 0.65, 0.11), h: accentLch.h }),
        '300': oklchToHex({ l: 0.76, c: Math.min(accentLch.c * 0.85, 0.15), h: accentLch.h }),
        '400': accentLight,
        '500': accentHex,
        '600': oklchToHex({ l: clamp(accentLch.l - 0.09, 0.12, 0.88), c: accentLch.c * 0.96, h: accentLch.h }),
        '700': oklchToHex({ l: clamp(accentLch.l - 0.19, 0.1, 0.75), c: accentLch.c * 0.88, h: accentLch.h }),
        '800': oklchToHex({ l: clamp(accentLch.l - 0.3, 0.08, 0.6), c: accentLch.c * 0.72, h: accentLch.h }),
        '900': oklchToHex({ l: clamp(accentLch.l - 0.42, 0.06, 0.45), c: accentLch.c * 0.55, h: accentLch.h }),
        '950': oklchToHex({ l: clamp(accentLch.l - 0.5, 0.04, 0.35), c: accentLch.c * 0.4, h: accentLch.h }),
    };

    for (const [step, value] of Object.entries(primaryScale)) {
        tokens[`--color-primary-${step}`] = value;
    }
    for (const [name, alpha] of ALPHA_STEPS) {
        tokens[`--color-primary-${name}`] = rgbaString(accentRgb, alpha);
    }

    const primaryContent = pickReadableForeground(accentHex);

    // Keep the user's chosen background color faithful (no silent desaturation or lightness crush),
    // and choose light vs dark text polarity from the actual surface so any picked color stays readable.
    const surface = baseHex;
    const surfaceL = baseLch.l;
    const surfaceC = baseLch.c;
    const isLightSurface =
        contrastRatio(baseRgb, { r: 20, g: 20, b: 20 }) > contrastRatio(baseRgb, { r: 255, g: 255, b: 255 });

    if (isLightSurface) {
        const floatL = Math.min(1, surfaceL + 0.03 * spread);
        const surfaceFloat = oklchToHex({
            l: floatL,
            c: surfaceC * (surfaceL > 0.9 ? 0.35 : 0.85),
            h,
        });
        const background = oklchToHex({
            l: clamp(surfaceL - 0.036 * spread, 0.08, Math.max(0.08, surfaceL - 0.014)),
            c: surfaceC,
            h,
        });

        const sec50 = oklchToHex({ l: Math.min(0.998, surfaceL + 0.014), c: surfaceC * 0.6, h });
        const sec100 = background;
        const sec200 = oklchToHex({
            l: clamp(surfaceL - 0.052 * spread, 0.06, Math.max(0.06, surfaceL - 0.02)),
            c: surfaceC * 0.96,
            h,
        });
        const sec300 = oklchToHex({
            l: clamp(surfaceL - 0.105 * spread, 0.05, Math.max(0.05, surfaceL - 0.04)),
            c: surfaceC * 0.92,
            h,
        });
        const sec400 = oklchToHex({
            l: clamp(surfaceL - 0.16 * spread, 0.04, Math.max(0.04, surfaceL - 0.065)),
            c: surfaceC * 0.85,
            h,
        });
        const sec500 = oklchToHex({
            l: clamp(surfaceL - 0.25 * spread, 0.32, Math.max(0.32, surfaceL - 0.12)),
            c: Math.min(surfaceC * 0.6, 0.08),
            h,
        });
        const sec600 = oklchToHex({ l: clamp(0.62 - t * 0.1, 0.42, 0.64), c: Math.min(surfaceC * 0.45, 0.05), h });
        const sec700 = oklchToHex({ l: clamp(0.49 - t * 0.1, 0.32, 0.52), c: Math.min(surfaceC * 0.38, 0.04), h });
        const sec800 = oklchToHex({ l: clamp(0.36 - t * 0.08, 0.22, 0.38), c: Math.min(surfaceC * 0.32, 0.03), h });
        const vividLight = surfaceL < 0.78;
        const sec900 = vividLight
            ? '#141414'
            : oklchToHex({ l: clamp(0.28 - t * 0.1, 0.16, 0.3), c: Math.min(surfaceC * 0.25, 0.016), h });
        const sec950 = vividLight
            ? '#0c0c0c'
            : oklchToHex({ l: clamp(0.24 - t * 0.12, 0.11, 0.25), c: Math.min(surfaceC * 0.2, 0.014), h });

        const tintRgb = oklchToRgb({ l: 0.22, c: Math.min(surfaceC * 0.6, 0.06), h });
        const alphaScale = 0.65 + t * 0.95;

        tokens['--color-light'] = surface;
        tokens['--color-light-50'] = surface;
        tokens['--color-light-100'] = background;
        tokens['--color-light-200'] = sec200;
        tokens['--color-light-300'] = sec300;
        tokens['--color-light-400'] = sec400;
        tokens['--color-light-500'] = sec500;
        tokens['--color-light-600'] = sec600;
        tokens['--color-light-700'] = sec700;
        tokens['--color-light-800'] = sec800;
        tokens['--color-light-900'] = sec900;
        tokens['--color-light-950'] = sec950;

        tokens['--color-secondary-50'] = sec50;
        tokens['--color-secondary-100'] = sec100;
        tokens['--color-secondary-200'] = sec200;
        tokens['--color-secondary-300'] = sec300;
        tokens['--color-secondary-400'] = sec400;
        tokens['--color-secondary-500'] = sec500;
        tokens['--color-secondary-600'] = sec600;
        tokens['--color-secondary-700'] = sec700;
        tokens['--color-secondary-800'] = sec800;
        tokens['--color-secondary-900'] = sec900;
        tokens['--color-secondary-950'] = sec950;

        for (const [name, alpha] of ALPHA_STEPS) {
            tokens[`--color-dark-${name}`] = rgbaString(tintRgb, Math.min(0.95, alpha * alphaScale));
        }
        tokens['--color-dark'] = oklchToHex({ l: 0.22, c: Math.min(surfaceC * 0.6, 0.06), h });
        tokens['--color-dark-a100'] = tokens['--color-dark'];

        const mutedTextAlpha = vividLight ? clamp(0.68 + t * 0.24, 0.68, 0.92) : clamp(0.46 + t * 0.34, 0.46, 0.8);
        const inkRgb = hexToRgb(sec950);

        tokens['--color-surface'] = surface;
        tokens['--color-surface-float'] = surfaceFloat;
        tokens['--color-surface-border'] = sec200;
        tokens['--color-background'] = background;
        tokens['--color-secondary'] = sec200;
        tokens['--color-secondary-light'] = sec100;
        tokens['--color-secondary-lighten'] = sec50;
        tokens['--color-secondary-border'] = sec300;
        tokens['--color-secondary-border-hover'] = sec400;
        tokens['--color-secondary-content'] = sec900;
        tokens['--color-secondary-muted'] = rgbaString(tintRgb, Math.min(0.28, 0.095 * alphaScale));
        tokens['--color-secondary-muted-light'] = rgbaString(tintRgb, Math.min(0.16, 0.05 * alphaScale));
        tokens['--color-secondary-muted-border'] = rgbaString(tintRgb, Math.min(0.32, 0.1 * alphaScale));
        tokens['--color-secondary-muted-border-hover'] = rgbaString(tintRgb, Math.min(0.4, 0.16 * alphaScale));
        tokens['--color-secondary-muted-content'] = sec900;
        tokens['--color-secondary-muted-text'] = rgbaString(inkRgb, mutedTextAlpha);
        tokens['--color-text'] = sec950;
        tokens['--color-contrast'] = sec950;
        tokens['--color-contrast-light'] = sec900;
        tokens['--color-contrast-content'] = surface;
        tokens['--color-modal-background'] = surfaceFloat;
        tokens['--color-modal-border'] = tokens['--color-secondary-muted-border'];
        tokens['--color-tooltip'] = sec950;
        tokens['--color-tooltip-foreground'] = surface;
        tokens['--color-chat-composer'] = surfaceFloat;
        tokens['--color-chat-composer-header'] = tokens['--color-primary-a8'];
        tokens['--color-chat-message'] = tokens['--color-primary-a15'];
        tokens['--color-chat-message-content'] = sec950;
        tokens['--color-chat-overlay'] = rgbaString(baseRgb, 0.25);

        const mutedLightBgHex = rgbToHex(compositeOver(accentRgb, 0.08, baseRgb));
        let mutedStrongAlpha = 0.2;
        let mutedStrongBgHex = rgbToHex(compositeOver(accentRgb, mutedStrongAlpha, baseRgb));
        const readablePrimaryText = ensureContrast(accentLch, surface, 4.5, true);
        let readableMutedContent = ensureContrast(accentLch, mutedStrongBgHex, 4.5, true);
        const meetsLightMuted = (fgHex: string, strongHex: string) =>
            contrastRatio(hexToRgb(fgHex), hexToRgb(mutedLightBgHex)) >= 4.5 &&
            contrastRatio(hexToRgb(fgHex), hexToRgb(strongHex)) >= 4.5;

        if (!meetsLightMuted(readableMutedContent, mutedStrongBgHex)) {
            readableMutedContent = pickReadableForeground(mutedLightBgHex);
            while (!meetsLightMuted(readableMutedContent, mutedStrongBgHex) && mutedStrongAlpha > 0.08) {
                mutedStrongAlpha = Math.max(0.08, Math.round((mutedStrongAlpha - 0.02) * 100) / 100);
                mutedStrongBgHex = rgbToHex(compositeOver(accentRgb, mutedStrongAlpha, baseRgb));
            }
        }

        tokens['--color-primary'] = accentHex;
        tokens['--color-primary-light'] = accentLight;
        tokens['--color-primary-border'] = primaryScale['300'];
        tokens['--color-primary-border-hover'] = accentLight;
        tokens['--color-primary-content'] = primaryContent;
        tokens['--color-primary-text'] = readablePrimaryText;
        tokens['--color-primary-muted'] = rgbaString(accentRgb, mutedStrongAlpha);
        tokens['--color-primary-muted-light'] = tokens['--color-primary-a8'];
        tokens['--color-primary-muted-border'] = rgbaString(accentRgb, Math.min(0.45, 0.2 * alphaScale));
        tokens['--color-primary-muted-border-hover'] = rgbaString(accentRgb, Math.min(0.6, 0.3 * alphaScale));
        tokens['--color-primary-muted-content'] = readableMutedContent;
        tokens['--color-primary-muted-text'] = rgbaString(hexToRgb(readablePrimaryText), 0.72);
        tokens['--color-focus-ring'] = tokens['--color-primary-muted-border'];
    } else {
        const nearBlack = surfaceL < 0.14;
        const vividDark = surfaceL > 0.35;
        const liftedDarkL = Math.max(surfaceL, 0.14);
        const background = nearBlack
            ? oklchToHex({ l: clamp(liftedDarkL + 0.025 * spread, 0.15, 0.22), c: surfaceC * 0.9, h })
            : oklchToHex({ l: clamp(surfaceL - 0.048 * spread, 0.04, surfaceL - 0.016), c: surfaceC, h });
        const surfaceFloat = nearBlack
            ? oklchToHex({ l: clamp(liftedDarkL + 0.045 * spread, 0.17, 0.26), c: surfaceC * 0.92, h })
            : oklchToHex({ l: clamp(surfaceL - 0.038 * spread, 0.06, surfaceL - 0.012), c: surfaceC, h });

        const sec950 = background;
        const sec900 = surface;
        // On vivid mid-dark surfaces (e.g. #006DFF), step secondary plates slightly darker so white text keeps high contrast.
        const sec800 = vividDark
            ? oklchToHex({ l: clamp(surfaceL - 0.065 * spread, 0.18, surfaceL - 0.03), c: surfaceC, h })
            : oklchToHex({ l: clamp(liftedDarkL + 0.072 * spread, liftedDarkL + 0.03, 0.52), c: surfaceC * 0.92, h });
        const sec700 = vividDark
            ? oklchToHex({ l: clamp(surfaceL + 0.12 * spread, surfaceL + 0.06, 0.82), c: surfaceC * 0.82, h })
            : oklchToHex({ l: clamp(liftedDarkL + 0.148 * spread, liftedDarkL + 0.07, 0.62), c: surfaceC * 0.82, h });
        const sec600 = vividDark
            ? oklchToHex({ l: clamp(surfaceL + 0.2 * spread, surfaceL + 0.12, 0.88), c: surfaceC * 0.68, h })
            : oklchToHex({ l: clamp(liftedDarkL + 0.23 * spread, liftedDarkL + 0.12, 0.72), c: surfaceC * 0.65, h });
        const sec500 = oklchToHex({
            l: clamp(surfaceL + 0.34 * spread, Math.min(0.86, surfaceL + 0.2), 0.88),
            c: Math.min(surfaceC * 0.45, 0.08),
            h,
        });
        const sec400 = oklchToHex({ l: clamp(0.76 + t * 0.06, 0.74, 0.84), c: Math.min(surfaceC * 0.3, 0.04), h });
        const sec300 = oklchToHex({ l: clamp(0.84 + t * 0.06, 0.82, 0.92), c: Math.min(surfaceC * 0.25, 0.03), h });
        const sec200 = vividDark
            ? '#ffffff'
            : oklchToHex({ l: clamp(0.9 + t * 0.06, 0.88, 0.97), c: Math.min(surfaceC * 0.2, 0.02), h });
        const sec100 = vividDark
            ? '#ffffff'
            : oklchToHex({ l: clamp(0.93 + t * 0.05, 0.92, 0.985), c: Math.min(surfaceC * 0.16, 0.015), h });
        const sec50 = vividDark
            ? '#ffffff'
            : oklchToHex({ l: clamp(0.96 + t * 0.035, 0.95, 0.995), c: Math.min(surfaceC * 0.12, 0.012), h });

        const lightHex = vividDark
            ? '#ffffff'
            : oklchToHex({
                  l: clamp(0.94 + t * 0.05, 0.93, 0.99),
                  c: Math.min(surfaceC * 0.2, 0.012),
                  h,
              });
        const lightTintRgb = hexToRgb(lightHex);
        const alphaScale = 0.65 + t * 1.1;

        tokens['--color-light'] = lightHex;
        tokens['--color-light-50'] = lightHex;
        for (const [name, alpha] of ALPHA_STEPS) {
            tokens[`--color-light-${name}`] = rgbaString(lightTintRgb, Math.min(0.95, alpha * alphaScale));
        }
        tokens['--color-light-a100'] = lightHex;

        tokens['--color-secondary-50'] = sec50;
        tokens['--color-secondary-100'] = sec100;
        tokens['--color-secondary-200'] = sec200;
        tokens['--color-secondary-300'] = sec300;
        tokens['--color-secondary-400'] = sec400;
        tokens['--color-secondary-500'] = sec500;
        tokens['--color-secondary-600'] = sec600;
        tokens['--color-secondary-700'] = sec700;
        tokens['--color-secondary-800'] = sec800;
        tokens['--color-secondary-900'] = sec900;
        tokens['--color-secondary-950'] = sec950;

        const mutedTextAlpha = vividDark ? clamp(0.76 + t * 0.2, 0.76, 0.96) : clamp(0.52 + t * 0.32, 0.52, 0.84);

        tokens['--color-surface'] = surface;
        tokens['--color-surface-float'] = surfaceFloat;
        tokens['--color-surface-border'] = rgbaString(lightTintRgb, Math.min(0.32, 0.1 * alphaScale));
        tokens['--color-background'] = background;
        tokens['--color-secondary'] = sec800;
        tokens['--color-secondary-light'] = sec800;
        tokens['--color-secondary-lighten'] = sec700;
        tokens['--color-secondary-border'] = vividDark
            ? rgbaString(lightTintRgb, Math.min(0.45, 0.26 * alphaScale))
            : sec700;
        tokens['--color-secondary-border-hover'] = vividDark
            ? rgbaString(lightTintRgb, Math.min(0.62, 0.38 * alphaScale))
            : sec600;
        tokens['--color-secondary-content'] = sec200;
        tokens['--color-secondary-muted'] = rgbaString(lightTintRgb, Math.min(0.34, 0.16 * alphaScale));
        tokens['--color-secondary-muted-light'] = rgbaString(lightTintRgb, Math.min(0.22, 0.09 * alphaScale));
        tokens['--color-secondary-muted-border'] = rgbaString(lightTintRgb, Math.min(0.38, 0.18 * alphaScale));
        tokens['--color-secondary-muted-border-hover'] = rgbaString(lightTintRgb, Math.min(0.48, 0.28 * alphaScale));
        tokens['--color-secondary-muted-content'] = sec200;
        tokens['--color-secondary-muted-text'] = rgbaString(lightTintRgb, mutedTextAlpha);
        tokens['--color-text'] = lightHex;
        tokens['--color-contrast'] = sec300;
        tokens['--color-contrast-light'] = sec400;
        tokens['--color-contrast-content'] = '#141414';
        tokens['--color-modal-background'] = surfaceFloat;
        tokens['--color-modal-border'] = tokens['--color-secondary-muted-border'];
        tokens['--color-tooltip'] = sec100;
        tokens['--color-tooltip-foreground'] = '#141414';
        tokens['--color-chat-composer'] = surfaceFloat;
        tokens['--color-chat-composer-header'] = sec800;
        tokens['--color-chat-message'] = sec800;
        tokens['--color-chat-message-content'] = lightHex;
        tokens['--color-chat-overlay'] = 'rgba(0, 0, 0, 0.2)';

        const mutedLightBgHex = rgbToHex(compositeOver(accentRgb, 0.2, baseRgb));
        let mutedStrongAlpha = 0.4;
        let mutedStrongBgHex = rgbToHex(compositeOver(accentRgb, mutedStrongAlpha, baseRgb));
        const readablePrimaryText = ensureContrast(
            { l: Math.max(accentLch.l, 0.72), c: accentLch.c * 0.9, h: accentLch.h },
            surface,
            4.5,
            false
        );
        const whiteRgb = { r: 255, g: 255, b: 255 };
        const blackRgb = { r: 0, g: 0, b: 0 };
        const minWhite = Math.min(
            contrastRatio(whiteRgb, hexToRgb(mutedLightBgHex)),
            contrastRatio(whiteRgb, hexToRgb(mutedStrongBgHex))
        );
        const minBlack = Math.min(
            contrastRatio(blackRgb, hexToRgb(mutedLightBgHex)),
            contrastRatio(blackRgb, hexToRgb(mutedStrongBgHex))
        );
        const readableMutedContent = minWhite >= minBlack ? '#ffffff' : '#000000';
        const fgRgb = readableMutedContent === '#ffffff' ? whiteRgb : blackRgb;

        while (
            (contrastRatio(fgRgb, hexToRgb(mutedStrongBgHex)) < 4.5 ||
                contrastRatio(fgRgb, hexToRgb(mutedLightBgHex)) < 4.5) &&
            mutedStrongAlpha > 0.2
        ) {
            mutedStrongAlpha = Math.max(0.2, Math.round((mutedStrongAlpha - 0.02) * 100) / 100);
            mutedStrongBgHex = rgbToHex(compositeOver(accentRgb, mutedStrongAlpha, baseRgb));
        }

        tokens['--color-primary'] = accentHex;
        tokens['--color-primary-light'] = accentLight;
        tokens['--color-primary-border'] = primaryScale['300'];
        tokens['--color-primary-border-hover'] = accentLight;
        tokens['--color-primary-content'] = primaryContent;
        tokens['--color-primary-text'] = readablePrimaryText;
        tokens['--color-primary-muted'] = rgbaString(accentRgb, mutedStrongAlpha);
        tokens['--color-primary-muted-light'] = tokens['--color-primary-a20'];
        tokens['--color-primary-muted-border'] = rgbaString(accentRgb, Math.min(0.75, 0.55 * alphaScale));
        tokens['--color-primary-muted-border-hover'] = rgbaString(accentRgb, Math.min(0.85, 0.68 * alphaScale));
        tokens['--color-primary-muted-content'] = readableMutedContent;
        tokens['--color-primary-muted-text'] = readablePrimaryText;
        tokens['--color-focus-ring'] = tokens['--color-primary-muted-border'];
    }

    return tokens;
}

function serializeBlock(selector: string, tokens: Record<string, string>, extraCss?: string): string {
    const declarations = Object.entries(tokens)
        .map(([name, value]) => `    ${name}: ${value};`)
        .join('\n');
    const tail = extraCss ? `\n${extraCss}` : '';

    return `${selector} {\n${declarations}${tail}\n}`;
}

/** Exact Warm Workshop primitives from `primitives-color.css`, restored on nested default-mode `[data-theme]` previews so root custom primitives never leak across modes. */
const WARM_WORKSHOP_PRIMITIVES: Record<string, string> = {
    '--color-light': '#f8f7f5',
    '--color-light-50': '#f8f7f5',
    '--color-light-100': '#ece9e5',
    '--color-light-200': '#d9d4ce',
    '--color-light-300': '#b8b1a8',
    '--color-light-400': '#938b82',
    '--color-light-500': '#6f675f',
    '--color-light-600': '#524b45',
    '--color-light-700': '#3b3530',
    '--color-light-800': '#2a2521',
    '--color-light-900': '#1f1a16',
    '--color-light-950': '#14110e',
    '--color-light-a5': 'rgba(248, 247, 245, 0.05)',
    '--color-light-a8': 'rgba(248, 247, 245, 0.08)',
    '--color-light-a10': 'rgba(248, 247, 245, 0.1)',
    '--color-light-a15': 'rgba(248, 247, 245, 0.1)',
    '--color-light-a20': 'rgba(248, 247, 245, 0.2)',
    '--color-light-a30': 'rgba(248, 247, 245, 0.3)',
    '--color-light-a40': 'rgba(248, 247, 245, 0.4)',
    '--color-light-a50': 'rgba(248, 247, 245, 0.5)',
    '--color-light-a60': 'rgba(248, 247, 245, 0.6)',
    '--color-light-a70': 'rgba(248, 247, 245, 0.7)',
    '--color-light-a80': 'rgba(248, 247, 245, 0.8)',
    '--color-light-a90': 'rgba(248, 247, 245, 0.9)',
    '--color-light-a100': '#f8f7f5',
    '--color-dark': '#62401d',
    '--color-dark-a5': 'rgba(98, 64, 29, 0.05)',
    '--color-dark-a8': 'rgba(98, 64, 29, 0.08)',
    '--color-dark-a10': 'rgba(98, 64, 29, 0.1)',
    '--color-dark-a15': 'rgba(98, 64, 29, 0.1)',
    '--color-dark-a20': 'rgba(98, 64, 29, 0.2)',
    '--color-dark-a30': 'rgba(98, 64, 29, 0.3)',
    '--color-dark-a40': 'rgba(98, 64, 29, 0.4)',
    '--color-dark-a50': 'rgba(98, 64, 29, 0.5)',
    '--color-dark-a60': 'rgba(98, 64, 29, 0.6)',
    '--color-dark-a70': 'rgba(98, 64, 29, 0.7)',
    '--color-dark-a80': 'rgba(98, 64, 29, 0.8)',
    '--color-dark-a90': 'rgba(98, 64, 29, 0.9)',
    '--color-dark-a100': '#62401d',
    '--color-primary-50': '#fcf2f0',
    '--color-primary-100': '#f9e3df',
    '--color-primary-200': '#f4c8bd',
    '--color-primary-300': '#f0ab97',
    '--color-primary-400': '#ed8c6a',
    '--color-primary-500': '#d97348',
    '--color-primary-600': '#ae5b38',
    '--color-primary-700': '#844328',
    '--color-primary-800': '#5b2d19',
    '--color-primary-900': '#35170b',
    '--color-primary-950': '#230d05',
    '--color-primary-a5': 'rgba(217, 115, 72, 0.05)',
    '--color-primary-a8': 'rgba(217, 115, 72, 0.08)',
    '--color-primary-a10': 'rgba(217, 115, 72, 0.1)',
    '--color-primary-a15': 'rgba(217, 115, 72, 0.1)',
    '--color-primary-a20': 'rgba(217, 115, 72, 0.2)',
    '--color-primary-a30': 'rgba(217, 115, 72, 0.3)',
    '--color-primary-a40': 'rgba(217, 115, 72, 0.4)',
    '--color-primary-a50': 'rgba(217, 115, 72, 0.5)',
    '--color-primary-a60': 'rgba(217, 115, 72, 0.6)',
    '--color-primary-a70': 'rgba(217, 115, 72, 0.7)',
    '--color-primary-a80': 'rgba(217, 115, 72, 0.8)',
    '--color-primary-a90': 'rgba(217, 115, 72, 0.9)',
    '--color-secondary-50': '#faf9f8',
    '--color-secondary-100': '#f0ece8',
    '--color-secondary-200': '#e9e7df',
    '--color-secondary-300': '#ded8cd',
    '--color-secondary-400': '#cfcbbe',
    '--color-secondary-500': '#babdc5',
    '--color-secondary-600': '#838995',
    '--color-secondary-700': '#585c65',
    '--color-secondary-800': '#393a3c',
    '--color-secondary-900': '#242526',
    '--color-secondary-950': '#1b1c1d',
};

export interface ColorSchemePreviewOverride {
    mode: ThemeMode;
    config: ColorSchemeConfig;
    /** Temporarily force the root `.dark` class to match `mode` while editing the inactive mode. */
    forceMode?: boolean;
}

/**
 * Produces a scoped `@layer tokens` stylesheet for active non-default modes (and any live edit preview).
 * Specificity `(0,2,0)` via `[data-color-scheme]` deterministically overrides `theme.css`'s `(0,1,0)`
 * while preserving `ThemePreview`'s dual `[data-theme='light']` / `[data-theme='dark']` subtrees.
 */
export function buildColorSchemeCss(state: ColorSchemeState, preview?: ColorSchemePreviewOverride | null): string {
    const lightPreview = preview?.mode === 'light' ? preview.config : null;
    const darkPreview = preview?.mode === 'dark' ? preview.config : null;
    const lightCustom = lightPreview !== null || resolveActiveId(state, 'light') !== DEFAULT_PRESET_ID;
    const darkCustom = darkPreview !== null || resolveActiveId(state, 'dark') !== DEFAULT_PRESET_ID;
    if (!lightCustom && !darkCustom) return '';

    const blocks: string[] = [];

    if (lightCustom) {
        const config = lightPreview ?? resolveModeConfig(state, 'light');
        const lightTokens = generateModeTokens(config, 'light');
        blocks.push(
            serializeBlock(":root[data-color-scheme]:not(.dark), [data-color-scheme] [data-theme='light']", lightTokens)
        );
    } else {
        blocks.push(serializeBlock("[data-color-scheme] [data-theme='light']", WARM_WORKSHOP_PRIMITIVES));
    }

    if (darkCustom) {
        const config = darkPreview ?? resolveModeConfig(state, 'dark');
        const darkTokens = generateModeTokens(config, 'dark');
        blocks.push(serializeBlock(".dark[data-color-scheme], [data-color-scheme] [data-theme='dark']", darkTokens));
    } else {
        blocks.push(serializeBlock("[data-color-scheme] [data-theme='dark']", WARM_WORKSHOP_PRIMITIVES));
    }

    return `@layer tokens {\n${blocks.join('\n\n')}\n}`;
}

/** Returns a compact signature attribute value when any mode is customized or previewed, or `null` when both are Reforma default. */
export function colorSchemeSignature(
    state: ColorSchemeState,
    preview?: ColorSchemePreviewOverride | null
): string | null {
    const lightPreview = preview?.mode === 'light' ? preview.config : null;
    const darkPreview = preview?.mode === 'dark' ? preview.config : null;
    const lightCustom = lightPreview !== null || resolveActiveId(state, 'light') !== DEFAULT_PRESET_ID;
    const darkCustom = darkPreview !== null || resolveActiveId(state, 'dark') !== DEFAULT_PRESET_ID;

    if (!lightCustom && !darkCustom) return null;

    const l = lightCustom ? formatThemeString(lightPreview ?? resolveModeConfig(state, 'light')) : 'default';
    const d = darkCustom ? formatThemeString(darkPreview ?? resolveModeConfig(state, 'dark')) : 'default';

    return `l:${l}|d:${d}`;
}
