import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Archive, More, Tag } from '@clowdy/icons/14';

import { useProjectState, useRootStore } from '../../stores';
import { openManageLabels } from './ManageLabelsDialog';

/** The section's less frequent places and tools: the archive page and the labels of the Space. */
export function TasksMoreMenu({ canArchive, onArchive }: { canArchive: boolean; onArchive: () => void }) {
    const root = useRootStore();
    const project = useProjectState();

    return (
        <MenuTrigger>
            <Button size="sm" variant="filling" iconOnly aria-label="More task actions" tooltip="More">
                <More />
            </Button>
            <Popover placement="bottom end" spacing="xs">
                <Menu aria-label="More task actions" size="sm">
                    {canArchive && (
                        <MenuItem id="archive" text="Archived tasks" icon={<Archive />} onAction={onArchive} />
                    )}
                    <MenuItem
                        id="labels"
                        text="Manage labels"
                        icon={<Tag />}
                        onAction={() => openManageLabels({ root, project })}
                    />
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}
