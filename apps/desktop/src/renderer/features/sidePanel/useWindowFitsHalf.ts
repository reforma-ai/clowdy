import { autorun } from 'mobx';
import { useLayoutEffect } from 'react';

import { useRootStore } from '../../stores';
import { COMPACT_HALF_MIN_WINDOW_WIDTH, HALF_MIN_WINDOW_WIDTH } from './panelWidth';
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
        const sync = () => root.ui.setWindowFitsHalf((railLabels.shown ? wide : compact).matches);

        const stop = autorun(sync);
        wide.addEventListener('change', sync);
        compact.addEventListener('change', sync);

        return () => {
            stop();
            wide.removeEventListener('change', sync);
            compact.removeEventListener('change', sync);
        };
    }, [root]);
}
