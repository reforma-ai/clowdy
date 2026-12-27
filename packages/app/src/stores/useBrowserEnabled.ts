import { reaction } from 'mobx';
import { useCallback, useSyncExternalStore } from 'react';

import { useRootStore } from './hooks';

/**
 * Whether the window has the built-in browser: it is on (Settings > Browser), and the screen is not a phone's. It follows the setting from any component, an observer or not, so a menu or a card that was drawn before the switch
 * changed shows the new state without being drawn again by something else.
 */
export function useBrowserEnabled(): boolean {
    const { ui } = useRootStore();
    const subscribe = useCallback(
        (notify: () => void) =>
            reaction(
                () => ui.hasPanelTab('browser'),
                () => notify()
            ),
        [ui]
    );

    return useSyncExternalStore(
        subscribe,
        () => ui.hasPanelTab('browser'),
        () => ui.hasPanelTab('browser')
    );
}
