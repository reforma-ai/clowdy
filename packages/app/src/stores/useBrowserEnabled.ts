import { reaction } from 'mobx';
import { useCallback, useSyncExternalStore } from 'react';

import { useRootStore } from './hooks';

/**
 * Whether the built-in browser is on (Settings > Browser). It follows the setting from any component, an observer or not, so a menu or a card that was drawn before the switch
 * changed shows the new state without being drawn again by something else.
 */
export function useBrowserEnabled(): boolean {
    const { browserSettings } = useRootStore();
    const subscribe = useCallback(
        (notify: () => void) =>
            reaction(
                () => browserSettings.enabled,
                () => notify()
            ),
        [browserSettings]
    );

    return useSyncExternalStore(
        subscribe,
        () => browserSettings.enabled,
        () => browserSettings.enabled
    );
}
