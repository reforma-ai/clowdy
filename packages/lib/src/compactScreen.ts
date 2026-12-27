import { useMediaQuery } from './hooks';

/**
 * A phone: a narrow screen, or a short touch one, which is a phone on its side. The desktop app's window is never this narrow.
 * The shell and the shared layout components (split views, dialogs, Settings) read it. A feature does not: it is laid out by them.
 */
export const COMPACT_SCREEN_QUERY = '(max-width: 767px), (pointer: coarse) and (max-height: 500px)';

/** Whether the screen is a phone's now, for code outside React. */
export function isCompactScreen(): boolean {
    return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(COMPACT_SCREEN_QUERY).matches
        : false;
}

/** Whether the screen is a phone's, followed as it is turned or resized. */
export function useCompactScreen(): boolean {
    return useMediaQuery(COMPACT_SCREEN_QUERY);
}
