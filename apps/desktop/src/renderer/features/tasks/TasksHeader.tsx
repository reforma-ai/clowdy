import { Breadcrumb } from '@clowdy/components/Breadcrumb';
import { Button } from '@clowdy/components/Button';
import { SearchInput } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import { Plus, Search } from '@clowdy/icons/14';
import { runInAction } from 'mobx';
import { useState } from 'react';

import { CommandHotkey, commandHint } from '../../hotkeys';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { DisplayPopover } from './DisplayPopover';
import { FilterPopover } from './FilterPopover';
import styles from './TasksHeader.module.css';
import { TasksMoreMenu } from './TasksMoreMenu';

import type { Task, TaskId, TaskStatus } from '@clowdy/protocol';
import type { Ref } from 'react';
import type { TasksView } from '../../stores';
import type { TaskFilter } from './taskView';

export type TaskCrumb = Pick<Task, 'id' | 'key'>;

export interface TasksHeaderProps {
    /** The place of a scope: the tasks above it, the root first, and the task itself. Without it the screen is at the project's roots and the title says `Tasks`. */
    path?: { ancestors: readonly TaskCrumb[]; task: TaskCrumb };
    /** A press on a crumb: show the insides of that task, or the project's roots with `null`. */
    onOpenScope: (taskId: TaskId | null) => void;
    view: TasksView;
    onViewChange: (view: TasksView) => void;
    /** The board draws the tasks below the first level too. Only the board has the choice: the list is always a tree. */
    showSubtasks: boolean;
    onSubtasksChange: (show: boolean) => void;
    /** The button makes a sub-task of the task the screen is inside, and says so; without it, a task of the roots. */
    inTask: boolean;
    /** Why the button is off (the task is at the last level), or nothing while it works. */
    createHint?: string;
    onCreate: () => void;
    filter: TaskFilter;
    onFilterChange: (filter: TaskFilter) => void;
    statuses: readonly TaskStatus[];
    /** The search field, for the key that puts the keyboard in it. */
    searchRef: Ref<HTMLInputElement | null>;
    /** The person is done searching (Enter, or Esc with nothing left to clear) and the keyboard goes back to the list. */
    onSearchExit: () => void;
    isFilterOpen: boolean;
    onFilterOpenChange: (isOpen: boolean) => void;
    /** The screen shows the project's archive in place of the scope. The scope's path, the view, the search and the filter and the new-task button are for the scope, so they leave. */
    isArchive: boolean;
    onArchiveChange: (isArchive: boolean) => void;
    /** The project has an archive to show: a Space whose backend cannot archive has none. On when absent. */
    canArchive?: boolean;
    canClose?: boolean;
}

export function TasksHeader(props: TasksHeaderProps & { task?: Task; onCloseTask?: () => void }) {
    const {
        path,
        onOpenScope,
        view,
        onViewChange,
        showSubtasks,
        onSubtasksChange,
        inTask,
        createHint,
        onCreate,
        filter,
        onFilterChange,
        statuses,
        searchRef,
        onSearchExit,
        isFilterOpen,
        onFilterOpenChange,
        isArchive,
        onArchiveChange,
        canArchive = true,
        canClose = true,
        task,
        onCloseTask,
    } = props;
    const [searching, setSearching] = useState(false);
    return (
        // A narrow header folds the search into its button, but never while a query narrows the list: the query stays in sight.
        <header className={styles.header} data-searching={searching || filter.query !== '' || undefined}>
            <div className={styles.titles}>
                {isArchive || path || task ? (
                    <Breadcrumb aria-label="Task path">
                        <Breadcrumb.Link
                            key="tasks"
                            onPress={() => {
                                runInAction(() => {
                                    onArchiveChange(false);
                                    onOpenScope(null);
                                });
                            }}
                        >
                            Tasks
                        </Breadcrumb.Link>
                        {!isArchive &&
                            path?.ancestors.map(crumb => (
                                <Breadcrumb.Link key={crumb.id} onPress={() => onOpenScope(crumb.id)}>
                                    {crumb.key}
                                </Breadcrumb.Link>
                            ))}
                        {!isArchive &&
                            path &&
                            (task ? (
                                <Breadcrumb.Link onPress={onCloseTask}>{path.task.key}</Breadcrumb.Link>
                            ) : (
                                <Breadcrumb.Page key={path.task.id}>{path.task.key}</Breadcrumb.Page>
                            ))}
                        {isArchive &&
                            (task ? (
                                <Breadcrumb.Link key="archive" onPress={onCloseTask}>
                                    Archive
                                </Breadcrumb.Link>
                            ) : (
                                <Breadcrumb.Page key="archive">Archive</Breadcrumb.Page>
                            ))}
                        {task && <Breadcrumb.Page>{task.key}</Breadcrumb.Page>}
                    </Breadcrumb>
                ) : (
                    <Text variant="heading-5">Tasks</Text>
                )}
            </div>
            <div className={styles.toolbar}>
                {!isArchive && <DisplayPopover {...{ view, onViewChange, showSubtasks, onSubtasksChange }} />}
                <Button
                    className={styles.searchButton}
                    size="sm"
                    iconOnly
                    aria-label="Search tasks"
                    onPress={() => {
                        setSearching(!searching);
                        requestAnimationFrame(() => {
                            if (searchRef && typeof searchRef !== 'function') searchRef.current?.focus();
                        });
                    }}
                >
                    <Search />
                </Button>
                <SearchInput
                    className={styles.search}
                    size="sm"
                    aria-label="Search tasks"
                    placeholder="Search tasks…"
                    value={filter.query}
                    onChange={(query: string) => onFilterChange({ ...filter, query })}
                    inputRef={searchRef}
                    onKeyDown={event => {
                        if (event.key === 'Enter' || (event.key === 'Escape' && !event.defaultPrevented)) {
                            event.preventDefault();
                            setSearching(false);
                            onSearchExit();
                        }
                    }}
                >
                    {filter.query === '' && commandHint('tasks.search') && (
                        <span slot="suffix">
                            <CommandHotkey id="tasks.search" size="xs" />
                        </span>
                    )}
                </SearchInput>
                {!isArchive && (
                    <FilterPopover
                        filter={filter}
                        onChange={onFilterChange}
                        statuses={statuses}
                        isOpen={isFilterOpen}
                        onOpenChange={onFilterOpenChange}
                        labelClassName={styles.label}
                    />
                )}
                <TasksMoreMenu canArchive={canArchive && !isArchive} onArchive={() => onArchiveChange(true)} />
                {!isArchive && (
                    <Button
                        color="primary"
                        size="sm"
                        aria-label={inTask ? 'New sub-task' : 'New task'}
                        tooltip={inTask ? 'New sub-task' : 'New task'}
                        isDisabled={createHint !== undefined}
                        disabledReason={createHint}
                        onPress={onCreate}
                    >
                        <Plus />
                        <span className={styles.label}>{inTask ? 'New sub-task' : 'Task'}</span>
                    </Button>
                )}
            </div>
            {canClose && <ClosePanelButton />}
        </header>
    );
}
