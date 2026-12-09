import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';

import { useProjectState, useRootStore } from '../../stores';
import { openManageLabels } from './ManageLabelsDialog';

export function TasksMoreMenu({ canArchive, onArchive }: { canArchive: boolean; onArchive: () => void }) {
    const root = useRootStore();
    const project = useProjectState();
    return (
        <MenuTrigger>
            <Button size="sm" iconOnly aria-label="More task actions" tooltip="More task actions">
                …
            </Button>
            <Popover placement="bottom end" spacing="xs">
                <Menu
                    aria-label="Tasks actions"
                    size="sm"
                    onAction={key => {
                        if (key === 'archive') onArchive();
                        if (key === 'labels') openManageLabels({ root, project });
                    }}
                >
                    {canArchive && <MenuItem id="archive">Archived tasks</MenuItem>}
                    <MenuItem id="labels">Manage labels</MenuItem>
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}
