import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { ScreenLoader } from '../../shared/ScreenLoader';
import { useRootStore } from '../../stores';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { isMemberOnly } from '../settings/projects/SpaceFoldersEditor';
import { spacePlacementsOf } from './spacePlacement';

import type { BackendScope } from '@clowdy/protocol';
import type { ProjectState } from '../../stores';

/** Where the chat goes, while the open Space has no folder on this computer: its folders are being placed, or why they cannot be and what the user can do. */
export const SpacePlacementState = observer(function SpacePlacementState({
    space,
    project,
}: {
    space: BackendScope;
    project: ProjectState;
}) {
    const root = useRootStore();
    const placements = spacePlacementsOf(root);
    const placement = placements.of(space);
    const { obstacle, unreadable } = placements;
    const failure = unreadable ?? (placement?.status === 'failed' ? placement.error : undefined);

    if (!failure && !obstacle) return <ScreenLoader label={m.desktop_space_folders_placing()} />;

    const isEmpty = obstacle === 'empty';
    const canOnlyAsk = isEmpty && isMemberOnly(root, space);
    const hint = canOnlyAsk ? m.desktop_space_folders_empty_member_hint() : m.desktop_space_folders_empty_hint();

    return (
        <PanelEmptyState
            title={
                obstacle === 'unpaired'
                    ? m.desktop_space_folders_unpaired()
                    : isEmpty
                      ? m.desktop_space_folders_empty()
                      : m.desktop_space_folders_place_failed()
            }
            description={isEmpty ? hint : obstacle ? undefined : failure}
            action={
                canOnlyAsk ? undefined : (
                    <Box direction="row" justify="center" gap="sm" wrap>
                        {!obstacle && (
                            <Button variant="bordered" onPress={placements.retry}>
                                {m.common_retry()}
                            </Button>
                        )}
                        <Button
                            variant="bordered"
                            onPress={() => openSpaceFoldersDialog({ root, project: project.project })}
                        >
                            {isEmpty
                                ? m.desktop_settings_folder_add_folders()
                                : m.desktop_settings_edit_space_folders_action()}
                        </Button>
                    </Box>
                )
            }
        />
    );
});
