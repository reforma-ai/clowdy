import { autorun } from 'mobx';
import { useEffect } from 'react';

import { waitingRunsOf } from '../features/automations/runNotifications';
import { openQuickSearch, quickSearchCommands } from '../features/quickSearch';
import { hotkeys, installDispatcher, useCommands } from '../hotkeys';
import { interceptExternalLinks } from '../platform/externalLinkClicks';
import { useRootStore } from '../stores';
import { connectBrowserBack } from './browserBack';
import { openAddProject } from './projectDialogs';
import { projectKeysMayRun } from './projectSwitch';
import { shellCommands } from './shellCommands';
import { spaceSwitch } from './spaceSwitch';

const APP_NAME = 'Clowdy';

/** What the window does whichever shell it has: the app's keys and commands, the fade between spaces, Back of the browser, links out of a native shell, and the title with the name of the open one. The shell calls it once. */
export function useShellServices(): void {
    const root = useRootStore();

    useEffect(() => installDispatcher(hotkeys), []);
    useEffect(() => interceptExternalLinks(), []);
    useEffect(() => waitingRunsOf(root)?.watch(), [root, root.backends]);
    useEffect(
        () =>
            window.desktop?.onAppCommand?.(command => {
                if (
                    command === 'addSpace' &&
                    root.phase === 'ready' &&
                    !root.isWebInitialLoading &&
                    projectKeysMayRun(root.ui.settingsOpen)
                )
                    openAddProject(root);
            }),
        [root]
    );
    useEffect(() => (root.isWebPage ? connectBrowserBack(root.history) : undefined), [root]);
    useEffect(() => {
        root.setSpaceSwitch(spaceSwitch);
        return () => root.setSpaceSwitch(undefined);
    }, [root]);
    useEffect(() => {
        const stop = autorun(() => {
            const space = root.selectedProject?.project?.name;

            document.title = space ? `${space} - ${APP_NAME}` : APP_NAME;
        });

        return () => {
            stop();
            // The pages without a shell, such as the web sign-in.
            document.title = APP_NAME;
        };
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
