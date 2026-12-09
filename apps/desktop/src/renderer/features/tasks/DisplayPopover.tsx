import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Switch } from '@clowdy/components/Switch';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { Columns, List } from '@clowdy/icons/14';

import styles from './TasksHeader.module.css';

import type { TasksView } from '../../stores';

/** How the scope is drawn: board or list, and whether the board shows the tasks inside tasks too. */
export function DisplayPopover({
    view,
    onViewChange,
    showSubtasks,
    onSubtasksChange,
}: {
    view: TasksView;
    onViewChange: (view: TasksView) => void;
    showSubtasks: boolean;
    onSubtasksChange: (show: boolean) => void;
}) {
    return (
        <PopoverTrigger>
            <Button size="sm" variant="bordered" aria-label="Display" tooltip="Display">
                {/* The view on show, so the narrow header's icon tells it apart from the Filter beside it. */}
                {view === 'list' ? <List /> : <Columns />}
                <span className={styles.label}>Display</span>
            </Button>
            <Popover placement="bottom end" spacing="md" aria-label="Display tasks">
                <div className={styles.display}>
                    <ToggleButtonGroup
                        aria-label="View"
                        size="sm"
                        selectedKeys={[view]}
                        onSelectionChange={keys => {
                            if (keys.has('board')) onViewChange('board');
                            else if (keys.has('list')) onViewChange('list');
                        }}
                    >
                        <ToggleButtonGroupItem value="board">
                            <Columns />
                            Board
                        </ToggleButtonGroupItem>
                        <ToggleButtonGroupItem value="list">
                            <List />
                            List
                        </ToggleButtonGroupItem>
                    </ToggleButtonGroup>
                    <Switch
                        size="sm"
                        isSelected={showSubtasks}
                        onChange={onSubtasksChange}
                        isDisabled={view === 'list'}
                    >
                        Show sub-tasks
                    </Switch>
                    {view === 'list' && <span>The list always shows the task tree</span>}
                </div>
            </Popover>
        </PopoverTrigger>
    );
}
