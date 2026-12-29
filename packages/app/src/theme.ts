import { THEMES, type Theme } from '@clowdy/constants';
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';

const THEME_KEY = 'clowdy:theme';

let theme: Theme = 'system';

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

    if (meta) meta.content = getComputedStyle(document.body).backgroundColor;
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
