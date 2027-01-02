import { describe, expect, it } from 'vitest';

import { compositeOver, contrastRatio, hexToRgb } from './colorMath';
import {
    buildColorSchemeCss,
    type ColorSchemeState,
    colorSchemeSignature,
    computeAutoTranslucency,
    DARK_PRESETS,
    defaultSelection,
    formatThemeString,
    generateModeTokens,
    LIGHT_PRESETS,
    parseThemeString,
    resolveCodeHighlighterTheme,
    resolveWindowTranslucency,
    sanitizeCustomThemes,
    sanitizeSelection,
} from './colorScheme';

function defaultState(): ColorSchemeState {
    return { selection: defaultSelection(), customThemes: {} };
}

describe('colorScheme', () => {
    it('emits no CSS or signature when both modes use the Reforma default preset', () => {
        const state = defaultState();
        expect(buildColorSchemeCss(state)).toBe('');
        expect(colorSchemeSignature(state)).toBeNull();
    });

    it('emits only the customized mode block inside @layer tokens and restores Reforma primitives on nested default previews', () => {
        const state = defaultState();
        state.customThemes.dark = { base: '#14151a', accent: '#6c79f2', contrast: 45 };
        state.selection.dark = 'custom';

        const css = buildColorSchemeCss(state);
        expect(css).toContain('@layer tokens');
        expect(css).toContain(".dark[data-color-scheme], [data-color-scheme] [data-theme='dark']");
        expect(css).not.toContain(':root[data-color-scheme]:not(.dark)');
        expect(css).toContain("[data-color-scheme] [data-theme='light']");
        expect(css).toContain('--color-primary: #6c79f2;');
        expect(colorSchemeSignature(state)).toBe('l:default|d:#14151A,#6C79F2,45');
    });

    it('scopes custom light overrides with :not(.dark) and restores Reforma primitives on nested default dark previews', () => {
        const state = defaultState();
        state.customThemes.light = { base: '#f4f6f9', accent: '#4f83f3', contrast: 45 };
        state.selection.light = 'custom';

        const css = buildColorSchemeCss(state);
        expect(css).toContain(":root[data-color-scheme]:not(.dark), [data-color-scheme] [data-theme='light']");
        expect(css).not.toContain('.dark[data-color-scheme]');
        expect(css).toContain("[data-color-scheme] [data-theme='dark']");
        expect(css).toContain('--color-secondary-900: #242526;');
        expect(css).toContain('--color-primary-500: #d97348;');
    });

    it('generates accessible primary text, button foreground, and muted content even for extreme accents', () => {
        const lightTokens = generateModeTokens({ base: '#ffffff', accent: '#f5dc42', contrast: 45 }, 'light');
        expect(lightTokens['--color-primary-content']).toBe('#141414');
        expect(
            contrastRatio(hexToRgb(lightTokens['--color-primary-text']), hexToRgb(lightTokens['--color-surface']))
        ).toBeGreaterThanOrEqual(4.5);

        const blossomTokens = generateModeTokens({ base: '#faf5f6', accent: '#d44d7a', contrast: 42 }, 'light');
        expect(blossomTokens['--color-primary-content']).toBe('#ffffff');

        const darkTokens = generateModeTokens({ base: '#14151a', accent: '#2d29f5', contrast: 45 }, 'dark');
        expect(darkTokens['--color-primary-content']).toBe('#ffffff');
        expect(
            contrastRatio(hexToRgb(darkTokens['--color-primary-text']), hexToRgb(darkTokens['--color-surface']))
        ).toBeGreaterThanOrEqual(4.5);

        // Extreme case: white accent on dark surface at contrast 0 (both 20% and stronger muted fills must hit >= 4.5:1).
        const whiteOnDark = generateModeTokens({ base: '#242526', accent: '#ffffff', contrast: 0 }, 'dark');
        expect(whiteOnDark['--color-primary-content']).toBe('#141414');
        expect(whiteOnDark['--color-primary-muted-content']).toBe('#ffffff');
        const surfaceRgb = hexToRgb(whiteOnDark['--color-surface']);
        const mutedAlphaMatch = /rgba\(\d+,\s*\d+,\s*\d+,\s*([\d.]+)\)/.exec(whiteOnDark['--color-primary-muted']);
        expect(mutedAlphaMatch).not.toBeNull();
        const mutedAlpha = Number(mutedAlphaMatch![1]);
        const composited20 = compositeOver(hexToRgb('#ffffff'), 0.2, surfaceRgb);
        const compositedStrong = compositeOver(hexToRgb('#ffffff'), mutedAlpha, surfaceRgb);
        expect(
            contrastRatio(hexToRgb(whiteOnDark['--color-primary-muted-content']), composited20)
        ).toBeGreaterThanOrEqual(4.5);
        expect(
            contrastRatio(hexToRgb(whiteOnDark['--color-primary-muted-content']), compositedStrong)
        ).toBeGreaterThanOrEqual(4.5);

        // Extreme case: black accent on white light surface.
        const blackOnWhite = generateModeTokens({ base: '#ffffff', accent: '#000000', contrast: 50 }, 'light');
        const compositedLight20 = compositeOver(hexToRgb('#000000'), 0.2, hexToRgb(blackOnWhite['--color-surface']));
        expect(
            contrastRatio(hexToRgb(blackOnWhite['--color-primary-muted-content']), compositedLight20)
        ).toBeGreaterThanOrEqual(4.5);

        // Vivid saturated backgrounds stay faithful to the picked hex while keeping text and secondary plates readable.
        const electricBlue = generateModeTokens({ base: '#006dff', accent: '#d97348', contrast: 54 }, 'dark');
        expect(electricBlue['--color-surface']).toBe('#006dff');
        expect(electricBlue['--color-text']).toBe('#ffffff');
        expect(
            contrastRatio(hexToRgb(electricBlue['--color-text']), hexToRgb(electricBlue['--color-surface']))
        ).toBeGreaterThanOrEqual(4.5);
        expect(electricBlue['--color-background']).not.toBe('#006dff');

        // Pure OLED black stays pure black while stepping elevated layers slightly lighter for separation.
        const oledBlack = generateModeTokens({ base: '#000000', accent: '#d97348', contrast: 50 }, 'dark');
        expect(oledBlack['--color-surface']).toBe('#000000');
        expect(oledBlack['--color-background']).not.toBe('#000000');
        expect(oledBlack['--color-surface-float']).not.toBe('#000000');
    });

    it('increases surface and text separation when contrast rises', () => {
        const low = generateModeTokens({ base: '#f8f7f5', accent: '#d97348', contrast: 10 }, 'light');
        const high = generateModeTokens({ base: '#f8f7f5', accent: '#d97348', contrast: 90 }, 'light');

        const lowTextRatio = contrastRatio(hexToRgb(low['--color-text']), hexToRgb(low['--color-surface']));
        const highTextRatio = contrastRatio(hexToRgb(high['--color-text']), hexToRgb(high['--color-surface']));
        expect(highTextRatio).toBeGreaterThan(lowTextRatio);

        const lowBorderRatio = contrastRatio(
            hexToRgb(low['--color-secondary-border']),
            hexToRgb(low['--color-surface'])
        );
        const highBorderRatio = contrastRatio(
            hexToRgb(high['--color-secondary-border']),
            hexToRgb(high['--color-surface'])
        );
        expect(highBorderRatio).toBeGreaterThan(lowBorderRatio);
    });

    it('formats and parses 4-part, 3-part, 2-part, 6-part, legacy Linear, and JSON theme strings', () => {
        const formatted = formatThemeString({ base: '#14151a', accent: '#6c79f2', contrast: 45 });
        expect(formatted).toBe('#14151A,#6C79F2,45');
        expect(parseThemeString(formatted)).toEqual({
            config: { base: '#14151a', accent: '#6c79f2', contrast: 45 },
            inferredMode: 'dark',
        });

        const withTranslucency = formatThemeString({
            base: '#14151a',
            accent: '#6c79f2',
            contrast: 45,
            translucency: 20,
        });
        expect(withTranslucency).toBe('#14151A,#6C79F2,45,20');
        expect(parseThemeString(withTranslucency)).toEqual({
            config: { base: '#14151a', accent: '#6c79f2', contrast: 45, translucency: 20 },
            inferredMode: 'dark',
        });
        expect(parseThemeString('#14151A,#6C79F2,45,20%')).toEqual({
            config: { base: '#14151a', accent: '#6c79f2', contrast: 45, translucency: 20 },
            inferredMode: 'dark',
        });

        // Trailing sidebar values from older 6-part strings are accepted and ignored cleanly.
        expect(parseThemeString('#F7F7F4,#D87347,25,#EFECE7,#D87347,30')).toEqual({
            config: { base: '#f7f7f4', accent: '#d87347', contrast: 25 },
            inferredMode: 'light',
        });

        expect(parseThemeString('#f8f7f5, #5e6ad2')).toEqual({
            config: { base: '#f8f7f5', accent: '#5e6ad2', contrast: 40 },
            inferredMode: 'light',
        });

        // Legacy Linear 6-hex string (linear.style Ash theme) extracts base and accent.
        expect(parseThemeString('#FFFFFF,#44494D,#EDEEF3,#44494D,#475BA1,#FFFFFF')).toEqual({
            config: { base: '#ffffff', accent: '#475ba1', contrast: 45 },
            inferredMode: 'light',
        });

        expect(
            parseThemeString('{"name":"Velvet","base":"#1c1622","accent":"#a975f7","contrast":72,"translucency":15}')
        ).toEqual({
            name: 'Velvet',
            config: { base: '#1c1622', accent: '#a975f7', contrast: 72, translucency: 15 },
            inferredMode: 'dark',
        });

        expect(parseThemeString('')).toBeNull();
        expect(parseThemeString('not a theme')).toBeNull();
        expect(parseThemeString('#ffffff,#000000,notanumber')).toBeNull();
        expect(parseThemeString('#ffffff,#000000,40,notanumber')).toBeNull();
    });

    it('sanitizes custom themes and migrates legacy array and v1 stored formats safely', () => {
        const fromLegacyArray = sanitizeCustomThemes([
            {
                id: 'custom-1',
                name: 'Old',
                mode: 'light',
                config: { base: 'invalid', accent: '#123', contrast: 999, translucency: 150 },
            },
            {
                id: 'custom-2',
                name: 'Dark',
                mode: 'dark',
                config: { base: '#121824', accent: '#4f8cf5', contrast: 55, translucency: 'bad' },
            },
        ]);
        expect(fromLegacyArray).toEqual({
            light: { base: '#f8f7f5', accent: '#112233', contrast: 100, translucency: 100 },
            dark: { base: '#121824', accent: '#4f8cf5', contrast: 55 },
        });

        const migratedId = sanitizeSelection({ light: 'custom-1', dark: 'default' }, fromLegacyArray);
        expect(migratedId.selection).toEqual({ light: 'custom', dark: 'default' });

        const legacy = sanitizeSelection(
            {
                light: { preset: 'default', custom: { base: '#f8f7f5', accent: '#d97348', contrast: 40 } },
                dark: { preset: 'custom', custom: { base: '#14151a', accent: '#6c79f2', contrast: 55 } },
            },
            {}
        );
        expect(legacy.selection).toEqual({ light: 'default', dark: 'custom' });
        expect(legacy.migratedCustoms).toEqual({
            dark: { base: '#14151a', accent: '#6c79f2', contrast: 55 },
        });
    });

    it('provides curated light and dark VS Code presets with accessible UI contrast and matching code themes', () => {
        for (const preset of LIGHT_PRESETS) {
            const tokens = generateModeTokens(preset.config, 'light');
            expect(
                contrastRatio(hexToRgb(tokens['--color-text']), hexToRgb(tokens['--color-surface'])),
                `light text contrast for ${preset.id}`
            ).toBeGreaterThanOrEqual(4.5);
            expect(
                contrastRatio(hexToRgb(tokens['--color-primary-text']), hexToRgb(tokens['--color-surface'])),
                `light primary text contrast for ${preset.id}`
            ).toBeGreaterThanOrEqual(4.5);
            expect(preset.shikiTheme).toBeDefined();
        }

        for (const preset of DARK_PRESETS) {
            const tokens = generateModeTokens(preset.config, 'dark');
            expect(
                contrastRatio(hexToRgb(tokens['--color-text']), hexToRgb(tokens['--color-surface'])),
                `dark text contrast for ${preset.id}`
            ).toBeGreaterThanOrEqual(4.5);
            expect(
                contrastRatio(hexToRgb(tokens['--color-primary-text']), hexToRgb(tokens['--color-surface'])),
                `dark primary text contrast for ${preset.id}`
            ).toBeGreaterThanOrEqual(4.5);
            expect(preset.shikiTheme).toBeDefined();
        }

        const state = defaultState();
        state.selection.dark = 'monokai';
        state.selection.light = 'tokyo-night';
        expect(resolveCodeHighlighterTheme(state, 'dark')).toBe('monokai');
        expect(resolveCodeHighlighterTheme(state, 'light')).toEqual(
            expect.objectContaining({ name: 'tokyo-night-light', type: 'light' })
        );

        const css = buildColorSchemeCss(state);
        expect(css).toContain('--color-code-keyword: #f92672;');
        expect(css).toContain('--color-code-keyword: #5a4a78;');

        state.selection.dark = 'cobalt2';
        expect(resolveCodeHighlighterTheme(state, 'dark')).toEqual(
            expect.objectContaining({ name: 'cobalt2', type: 'dark' })
        );

        expect(DARK_PRESETS.find(preset => preset.id === 'synthwave-84')).toBeUndefined();
        expect(
            resolveWindowTranslucency({ ...state, selection: { light: 'default', dark: 'everforest' } }, 'dark')
        ).toBe(50);
        expect(
            resolveWindowTranslucency({ ...state, selection: { light: 'default', dark: 'catppuccin' } }, 'dark')
        ).toBe(18);
        expect(resolveWindowTranslucency({ ...state, selection: { light: 'default', dark: 'cobalt2' } }, 'dark')).toBe(
            14
        );
        expect(
            resolveWindowTranslucency({ ...state, selection: { light: 'default', dark: 'solarized' } }, 'dark')
        ).toBe(14);
        expect(
            resolveWindowTranslucency(
                {
                    selection: { light: 'default', dark: 'custom' },
                    customThemes: { dark: { base: '#242526', accent: '#d97348', contrast: 40, translucency: 12 } },
                },
                'dark'
            )
        ).toBe(12);
        // Unchanged preset preview preserves the preset's tuned translucency (e.g. Everforest 50%).
        const everforest = DARK_PRESETS.find(preset => preset.id === 'everforest')!;
        expect(
            resolveWindowTranslucency({ ...state, selection: { light: 'default', dark: 'everforest' } }, 'dark', {
                mode: 'dark',
                config: everforest.config,
                forceMode: true,
            })
        ).toBe(50);
        // Preview carrying an explicit translucency clamps and uses it immediately.
        expect(
            resolveWindowTranslucency({ ...state, selection: { light: 'default', dark: 'everforest' } }, 'dark', {
                mode: 'dark',
                config: { ...everforest.config, translucency: 120 },
                forceMode: true,
            })
        ).toBe(100);
        expect(computeAutoTranslucency('#242526', 'dark')).toBe(50);
        expect(computeAutoTranslucency('#002b36', 'dark')).toBeLessThanOrEqual(20);
        expect(computeAutoTranslucency('#000000', 'dark')).toBeLessThanOrEqual(20);
    });
});
