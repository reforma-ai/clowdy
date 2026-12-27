import { useEffect } from 'react';

import { openQuickSearch, quickSearchCommands } from '../features/quickSearch';
import { hotkeys, installDispatcher, useCommands } from '../hotkeys';
import { useRootStore } from '../stores';
import { shellCommands } from './shellCommands';
import { spaceSwitch } from './spaceSwitch';

/** What the window does whichever shell it has: the app's keys and commands, and the fade between spaces. The shell calls it once. */
export function useShellServices(): void {
    const root = useRootStore();

    useEffect(() => installDispatcher(hotkeys), []);
    useEffect(() => {
        root.setSpaceSwitch(spaceSwitch);
        return () => root.setSpaceSwitch(undefined);
    }, [root]);
    useCommands('app', shellCommands(root));
    useCommands(
        'app',
        quickSearchCommands({
            available: () => root.showsProjectScreen && root.hasActivePlace,
            open: tab => openQuickSearch(root, tab),
        })
    );
}
