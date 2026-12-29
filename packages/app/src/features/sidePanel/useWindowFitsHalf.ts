import { autorun, runInAction } from 'mobx';
import { useLayoutEffect } from 'react';

import { useRootStore } from '../../stores';
import { spaceSwitcher } from '../agents/spaceSwitcherPreference';
import {
    COMPACT_HALF_MIN_WINDOW_WIDTH,
    COMPACT_SIDE_RAIL_WIDTH,
    HALF_MIN_WINDOW_WIDTH,
    SIDE_RAIL_WIDTH,
} from './panelWidth';
import { railLabels } from './railLabelsPreference';

/**
 * Tells the window state whether the window is wide enough for the side panel with a list beside a view (Files, Docs, Changes) beside the chat, and follows the window as it is resized
 * (`UiStore.windowFitsHalf`; `HALF_MIN_WINDOW_WIDTH`). It runs before the first paint, so a narrow window never shows the panel beside the chat for a frame.
 * The shell calls it once.
 */
export function useWindowFitsHalf(): void {
    const root = useRootStore();

    useLayoutEffect(() => {
        if (typeof window.matchMedia !== 'function') return;

        const wide = window.matchMedia(`(min-width: ${HALF_MIN_WINDOW_WIDTH}px)`);
        const compact = window.matchMedia(`(min-width: ${COMPACT_HALF_MIN_WINDOW_WIDTH}px)`);
        const wideWithRail = window.matchMedia(`(min-width: ${HALF_MIN_WINDOW_WIDTH + SIDE_RAIL_WIDTH}px)`);
        const compactWithRail = window.matchMedia(
            `(min-width: ${COMPACT_HALF_MIN_WINDOW_WIDTH + COMPACT_SIDE_RAIL_WIDTH}px)`
        );
        const sync = () => {
            const query =
                spaceSwitcher.mode === 'rail'
                    ? railLabels.shown
                        ? wideWithRail
                        : compactWithRail
                    : railLabels.shown
                      ? wide
                      : compact;

            runInAction(() => root.ui.setWindowFitsHalf(query.matches));
        };

        const stop = autorun(sync);
        wide.addEventListener('change', sync);
        compact.addEventListener('change', sync);
        wideWithRail.addEventListener('change', sync);
        compactWithRail.addEventListener('change', sync);

        return () => {
            stop();
            wide.removeEventListener('change', sync);
            compact.removeEventListener('change', sync);
            wideWithRail.removeEventListener('change', sync);
            compactWithRail.removeEventListener('change', sync);
        };
    }, [root]);
}
