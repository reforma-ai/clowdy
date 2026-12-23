import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Folder, WorktreeFolder } from '@clowdy/icons/14';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { treeLayout } from '../files/treeLayout';
import { openQuickSearch } from '../quickSearch/openQuickSearch';
import { isPlaceReady, placePath } from '../sidePanel/currentPlace';
import { openNewChatIn } from './openNewChat';
import styles from './Screen.module.css';

import type { CheckoutSelection } from '../sidePanel/currentPlace';

export function CheckoutOverview({ checkout, missing }: { checkout: CheckoutSelection; missing: boolean }) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const folder = project.project.folders.find(candidate => candidate.id === checkout.folder.id);
    const unavailable = missing || !folder;
    const description = unavailable
        ? m.desktop_conversation_this_folder_no_longer_exists()
        : !isPlaceReady(checkout)
          ? m.desktop_conversation_worktree_not_prepared_yet()
          : m.desktop_conversation_checkout_panel_hint();

    return (
        <PanelEmptyState
            className={styles.empty}
            icon={checkout.workspace ? <WorktreeFolder aria-hidden="true" /> : <Folder aria-hidden="true" />}
            title={
                <span role="heading" aria-level={2}>
                    {checkout.title}
                </span>
            }
            description={
                <span className={styles.checkoutDetails}>
                    <Text as="code" variant="code" select="text" wrap="anywhere">
                        {placePath({ ...checkout, folder: folder ?? checkout.folder })}
                    </Text>
                    <span>{description}</span>
                </span>
            }
            action={
                folder &&
                !unavailable &&
                isPlaceReady(checkout) && (
                    <Box direction="row" gap="xs" justify="center" wrap>
                        <Button
                            onPress={() => openNewChatIn(project, ui, folder, checkout.workspace, checkout.daemonId)}
                        >
                            {m.desktop_conversation_new_chat()}
                        </Button>
                        <Button
                            variant="bordered"
                            onPress={() => {
                                ui.setSidePanelPlace(null);
                                if (!treeLayout.open) treeLayout.toggle();
                                ui.openSidePanelTab('files');
                            }}
                        >
                            {m.desktop_connections_open_in_files()}
                        </Button>
                        <Button variant="bordered" onPress={() => openQuickSearch(root)}>
                            {m.desktop_workspace_search()}
                        </Button>
                    </Box>
                )
            }
        />
    );
}
