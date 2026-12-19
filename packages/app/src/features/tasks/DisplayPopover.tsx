import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Switch } from '@clowdy/components/Switch';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
import { Columns, List } from '@clowdy/icons/14';

import styles from './TasksHeader.module.css';

import type { TasksView } from '../../stores';

/** How the scope is drawn: board or list, and whether the tasks inside tasks show: on the board as cards of their own, in the list as the insides of the first level. */
export function DisplayPopover({
    view,
    onViewChange,
    showSubtasks,
    onSubtasksChange,
    canShowSubtasks,
}: {
    view: TasksView;
    onViewChange: (view: TasksView) => void;
    showSubtasks: boolean;
    onSubtasksChange: (show: boolean) => void;
    canShowSubtasks: boolean;
}) {
    return (
        <PopoverTrigger>
            <Button
                size="sm"
                variant="bordered"
                aria-label={m.desktop_workspace_display()}
                tooltip={m.desktop_workspace_display()}
            >
                {/* The view on show, so the narrow header's icon tells it apart from the Filter beside it. */}
                {view === 'list' ? <List /> : <Columns />}
                <span className={styles.label}>{m.desktop_workspace_display()}</span>
            </Button>
            <Popover placement="bottom end" spacing="md" aria-label={m.desktop_workspace_display_tasks()}>
                <div className={styles.display}>
                    <ToggleButtonGroup
                        aria-label={m.common_view()}
                        size="sm"
                        selectedKeys={[view]}
                        onSelectionChange={keys => {
                            if (keys.has('board')) onViewChange('board');
                            else if (keys.has('list')) onViewChange('list');
                        }}
                    >
                        <ToggleButtonGroupItem value="board">
                            <Columns />
                            {m.desktop_task_board()}
                        </ToggleButtonGroupItem>
                        <ToggleButtonGroupItem value="list">
                            <List />
                            {m.desktop_task_list()}
                        </ToggleButtonGroupItem>
                    </ToggleButtonGroup>
                    <Switch
                        size="sm"
                        isSelected={showSubtasks}
                        onChange={onSubtasksChange}
                        isDisabled={!canShowSubtasks}
                    >
                        {m.desktop_task_show_subtasks()}
                    </Switch>
                </div>
            </Popover>
        </PopoverTrigger>
    );
}
