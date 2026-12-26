import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { useRootStore } from '../../stores';
import { SpaceFoldersEditor } from '../settings/projects/SpaceFoldersEditor';
import styles from './SpaceSetup.module.css';

import type { BackendScope } from '@clowdy/protocol';
import type { ProjectState } from '../../stores/ProjectState';
import type { ProjectUi } from '../../stores/UiStore';

/** Names the Space whose setup is open in `UiStore.spaceSetup`: its project gets another id once the first folder is connected. */
export function spaceSetupKey({ backendId, spaceId }: BackendScope): string {
    return JSON.stringify([backendId, spaceId]);
}

/**
 * What a Space of the account shows on a computer that has none of its folders: the same folder editor as the Space's settings, on the screen where the chat will be. It stays
 * while the user connects the folders one by one, and gives way to the chat once all are connected or the user goes on without the rest.
 */
export const SpaceSetup = observer(function SpaceSetup({
    space,
    project,
    ui,
    error,
}: {
    space: BackendScope;
    project: ProjectState;
    ui: ProjectUi;
    /** Why the device could not be prepared. */
    error?: string;
}) {
    const root = useRootStore();
    const key = spaceSetupKey(space);
    const started = !project.backendOnly && project.project.folders.length > 0;
    const finish = () => root.ui.setSpaceSetup(null);

    useEffect(() => root.ui.setSpaceSetup(key), [root, key]);

    // New chat, from the sidebar or its hotkey, goes on to the chat as the button here does, and like it waits for the folder in progress: leaving would cancel its clone.
    const busy = useRef(false);
    const opened = useRef({ ui, version: ui.navigationVersion });
    const { navigationVersion } = ui;
    useEffect(() => {
        if (opened.current.ui !== ui) opened.current = { ui, version: navigationVersion };
        else if (started && !busy.current && opened.current.version !== navigationVersion) root.ui.setSpaceSetup(null);
    }, [root, ui, navigationVersion, started]);

    return (
        <div className={styles.scroll}>
            <section className={styles.setup} aria-labelledby="space-setup-title">
                <Box gap="xs">
                    <Text as="h1" id="space-setup-title" variant="heading-3" wrap="anywhere">
                        {m.desktop_space_setup_title({ name: project.project.name })}
                    </Text>
                    <Text color="secondary">{m.desktop_space_setup_description()}</Text>
                    {error && (
                        <Text role="alert" color="danger" wrap="anywhere">
                            {error}
                        </Text>
                    )}
                </Box>
                <SpaceFoldersEditor
                    key={key}
                    root={root}
                    project={project.project}
                    frame={(_device, content) => <Box gap="md">{content}</Box>}
                    onComplete={finish}
                    onBusyChange={isBusy => {
                        busy.current = isBusy;
                    }}
                    action={
                        started
                            ? isBusy => (
                                  <Button color="primary" isDisabled={isBusy} onPress={finish}>
                                      {m.desktop_space_setup_continue()}
                                  </Button>
                              )
                            : undefined
                    }
                />
            </section>
        </div>
    );
});
