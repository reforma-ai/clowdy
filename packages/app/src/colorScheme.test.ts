import { describe, expect, it } from 'vitest';

import { compositeOver, contrastRatio, hexToRgb } from './colorMath';
import {
    buildColorSchemeCss,
    type ColorSchemeState,
    colorSchemeSignature,
    defaultModeConfig,
    defaultSelection,
    formatThemeString,
    generateModeTokens,
    nextUniqueThemeName,
    parseThemeString,
    sanitizeCustomThemes,
    sanitizeSelection,
} from './colorScheme';

function defaultState(): ColorSchemeState {
    return { selection: defaultSelection(), customThemes: [] };
}

describe('colorScheme', () => {
    it('emits no CSS or signature when both modes use the Reforma default preset', () => {
        const state = defaultState();
        expect(buildColorSchemeCss(state)).toBe('');
        expect(colorSchemeSignature(state)).toBeNull();
    });

    it('emits only the customized mode block inside @layer tokens and restores Reforma primitives on nested default previews', () => {
        const state = defaultState();
        state.selection.dark = 'linear';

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
        state.selection.light = 'nordic';

        const css = buildColorSchemeCss(state);
        expect(css).toContain(":root[data-color-scheme]:not(.dark), [data-color-scheme] [data-theme='light']");
        expect(css).not.toContain('.dark[data-color-scheme]');
        expect(css).toContain("[data-color-scheme] [data-theme='dark']");
        expect(css).toContain('--color-secondary-900: #242526;');
        expect(css).toContain('--color-primary-500: #d97348;');
    });

    it('emits scoped sidebar tokens and chrome background when separate sidebar colors are configured', () => {
        const state: ColorSchemeState = {
            selection: { light: 'custom-reforma', dark: 'default' },
            customThemes: [
                {
                    id: 'custom-reforma',
                    name: 'Reforma warm',
                    mode: 'light',
                    config: {
                        base: '#f7f7f4',
                        accent: '#d87347',
                        contrast: 25,
                        sidebar: { base: '#efece7', accent: '#d87347', contrast: 30 },
                    },
                },
            ],
        };

        const css = buildColorSchemeCss(state);
        expect(css).toContain('--color-background: #efece7;');
        expect(css).toContain(':root[data-color-scheme]:not(.dark) [data-sidebar-drawer]');
        expect(css).toContain(':root[data-color-scheme]:not(.dark) [data-settings-sidebar]');
        expect(colorSchemeSignature(state)).toBe('l:#F7F7F4,#D87347,25,#EFECE7,#D87347,30|d:default');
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

    it('formats and parses 3-part, 6-part sidebar, 2-part, legacy Linear, and JSON theme strings', () => {
        const formatted = formatThemeString({ base: '#14151a', accent: '#6c79f2', contrast: 45 });
        expect(formatted).toBe('#14151A,#6C79F2,45');
        expect(parseThemeString(formatted)).toEqual({
            config: { base: '#14151a', accent: '#6c79f2', contrast: 45 },
            inferredMode: 'dark',
        });

        const withSidebar = formatThemeString({
            base: '#f7f7f4',
            accent: '#d87347',
            contrast: 25,
            sidebar: { base: '#efece7', accent: '#d87347', contrast: 30 },
        });
        expect(withSidebar).toBe('#F7F7F4,#D87347,25,#EFECE7,#D87347,30');
        expect(parseThemeString(withSidebar)).toEqual({
            config: {
                base: '#f7f7f4',
                accent: '#d87347',
                contrast: 25,
                sidebar: { base: '#efece7', accent: '#d87347', contrast: 30 },
            },
            inferredMode: 'light',
        });

        expect(parseThemeString('#f8f7f5, #5e6ad2')).toEqual({
            config: { base: '#f8f7f5', accent: '#5e6ad2', contrast: 40 },
            inferredMode: 'light',
        });

        // Legacy Linear 6-hex string (linear.style Ash theme) extracts distinct sidebar color at index 2.
        expect(parseThemeString('#FFFFFF,#44494D,#EDEEF3,#44494D,#475BA1,#FFFFFF')).toEqual({
            config: {
                base: '#ffffff',
                accent: '#475ba1',
                contrast: 45,
                sidebar: { base: '#edeef3', accent: '#475ba1', contrast: 45 },
            },
            inferredMode: 'light',
        });

        expect(parseThemeString('{"name":"Velvet","base":"#1c1622","accent":"#a975f7","contrast":72}')).toEqual({
            name: 'Velvet',
            config: { base: '#1c1622', accent: '#a975f7', contrast: 72 },
            inferredMode: 'dark',
        });

        expect(parseThemeString('')).toBeNull();
        expect(parseThemeString('not a theme')).toBeNull();
        expect(parseThemeString('#ffffff,#000000,notanumber')).toBeNull();
    });

    it('sanitizes custom themes and migrates legacy v1 stored selection safely', () => {
        const customs = sanitizeCustomThemes([
            {
                id: 'default',
                name: 'Ignored',
                mode: 'light',
                config: { base: '#ffffff', accent: '#000', contrast: 50 },
            },
            {
                id: 'my-theme',
                name: '  Reforma Soft  ',
                mode: 'light',
                config: { base: 'invalid', accent: '#123', contrast: 999 },
            },
            {
                id: 'my-theme',
                name: 'Duplicate',
                mode: 'light',
                config: { base: '#fff', accent: '#000', contrast: 50 },
            },
        ]);
        expect(customs).toEqual([
            {
                id: 'my-theme',
                name: 'Reforma Soft',
                mode: 'light',
                config: { base: '#f8f7f5', accent: '#112233', contrast: 100 },
            },
        ]);

        const legacy = sanitizeSelection(
            {
                light: { preset: 'nordic', custom: { base: '#f8f7f5', accent: '#d97348', contrast: 40 } },
                dark: { preset: 'custom', custom: { base: '#14151a', accent: '#6c79f2', contrast: 55 } },
            },
            customs
        );
        expect(legacy.selection).toEqual({ light: 'nordic', dark: 'custom-migrated-dark' });
        expect(legacy.migratedCustoms).toEqual([
            {
                id: 'custom-migrated-dark',
                name: 'Custom dark',
                mode: 'dark',
                config: { base: '#14151a', accent: '#6c79f2', contrast: 55 },
            },
        ]);

        const namedCustoms = [
            { id: 'c1', name: 'Custom light', mode: 'light' as const, config: defaultModeConfig('light') },
            { id: 'c2', name: 'Custom light 2', mode: 'light' as const, config: defaultModeConfig('light') },
            { id: 'c3', name: 'Custom dark', mode: 'dark' as const, config: defaultModeConfig('dark') },
        ];
        expect(nextUniqueThemeName('Custom light', namedCustoms, 'light')).toBe('Custom light 3');
        expect(nextUniqueThemeName('Custom dark', namedCustoms, 'dark')).toBe('Custom dark 2');
        expect(nextUniqueThemeName('Custom light', namedCustoms, 'dark')).toBe('Custom light');
    });
});
