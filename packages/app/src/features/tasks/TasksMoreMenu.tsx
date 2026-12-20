import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Archive, More, Tag } from '@clowdy/icons/14';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { activeRunTaskIdsOf, archiveCompletedTasks } from './archiveActions';
import { archivableCompletedTasks } from './archiveRules';
import { openManageLabels } from './ManageLabelsDialog';

function TasksMoreMenuItems({ canArchive, onArchive }: { canArchive: boolean; onArchive: () => void }) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const boardReady = !project.source || (project.source.loaded && project.source.unavailable === undefined);
    const hasArchivableCompleted =
        canArchive &&
        boardReady &&
        archivableCompletedTasks(project.taskList, project.statuses, activeRunTaskIdsOf(project)).totalCount > 0;

    return (
        <Menu aria-label={m.desktop_workspace_more_task_actions()} size="sm">
            {canArchive && (
                <MenuItem
                    id="archive"
                    text={m.desktop_workspace_archived_tasks()}
                    icon={<Archive />}
                    onAction={onArchive}
                />
            )}
            {hasArchivableCompleted && (
                <MenuItem
                    id="archive-completed"
                    text={m.desktop_workspace_archive_completed_tasks()}
                    icon={<Archive />}
                    onAction={() =>
                        archiveCompletedTasks({
                            root,
                            project,
                            ui,
                            confirm: openConfirmModal,
                        })
                    }
                />
            )}
            <MenuItem
                id="labels"
                text={m.desktop_workspace_manage_labels()}
                icon={<Tag />}
                onAction={() => openManageLabels({ root, project })}
            />
        </Menu>
    );
}

/** The section's less frequent places and tools: the archive page, bulk completed-task archiving, and the labels of the Space. */
export function TasksMoreMenu({ canArchive, onArchive }: { canArchive: boolean; onArchive: () => void }) {
    return (
        <MenuTrigger>
            <Button
                size="sm"
                variant="filling"
                iconOnly
                aria-label={m.desktop_workspace_more_task_actions()}
                tooltip={m.desktop_workspace_more()}
            >
                <More />
            </Button>
            <Popover placement="bottom end" spacing="xs">
                <TasksMoreMenuItems canArchive={canArchive} onArchive={onArchive} />
            </Popover>
        </MenuTrigger>
    );
}
