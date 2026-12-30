import { THEMES, type Theme } from '@clowdy/constants';
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';

const THEME_KEY = 'clowdy:theme';

/** How the system bars of a phone should look to be one piece with the page. */
export interface SystemBarTheme {
    dark: boolean;
    /** The page's background, as a CSS color. */
    backgroundColor: string;
}

let theme: Theme = 'system';
const systemBarListeners = new Set<(bars: SystemBarTheme) => void>();

function readStoredTheme(): Theme {
    try {
        const stored = localStorage.getItem(THEME_KEY);

        return THEMES.find(candidate => candidate === stored) ?? 'system';
    } catch {
        return 'system';
    }
}

/** A phone paints its own bars, over and under an installed web app, in `theme-color`: the page's background, so they look like one piece with it. */
function paintSystemBars(): void {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');

    if (!meta && systemBarListeners.size === 0) return;

    const bars = getSystemBarTheme();
    if (meta) meta.content = bars.backgroundColor;
    for (const listener of [...systemBarListeners]) listener(bars);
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

/** `.dark` on `<html>` switches the design tokens; `system` follows the OS appearance. */
function apply(): void {
    const dark = theme === 'dark' || (theme === 'system' && matchMedia('(prefers-color-scheme: dark)').matches);

    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    paintSystemBars();
}

export function getTheme(): Theme {
    return theme;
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

/** Restores the remembered appearance and keeps `system` in step with the OS. */
export function initTheme(): void {
    theme = readStoredTheme();
    apply();
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', apply);
    // The background of a phone is not the one of a wide screen, and a tablet window can become either.
    matchMedia(COMPACT_SCREEN_QUERY).addEventListener('change', paintSystemBars);
    void window.desktop?.setThemeSource(theme);
}
