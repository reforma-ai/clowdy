import { Button } from '@clowdy/components/Button';
import { SearchInput } from '@clowdy/components/Input';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Plus, Search } from '@clowdy/icons/14';
import { useState } from 'react';

import { CommandHotkey, commandHint } from '../../hotkeys';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { DisplayPopover } from './DisplayPopover';
import { FilterPopover } from './FilterPopover';
import { type TaskCrumb, TaskCrumbs } from './TaskCrumbs';
import styles from './TasksHeader.module.css';
import { TasksMoreMenu } from './TasksMoreMenu';

import type { TaskId, TaskStatus } from '@clowdy/protocol';
import type { ReactNode, Ref } from 'react';
import type { TasksView } from '../../stores';
import type { TaskFilter } from './taskView';

export interface TasksHeaderProps {
    /** The place of a scope: the tasks above it, the root first, and the task itself. Without it the screen is at the project's roots and the title says `Tasks`. */
    path?: { ancestors: readonly TaskCrumb[]; task: TaskCrumb };
    /** A press on a crumb: show the insides of that task, or the project's roots with `null`. */
    onOpenScope: (taskId: TaskId | null) => void;
    view: TasksView;
    onViewChange: (view: TasksView) => void;
    /** The board draws the tasks below the first level too; the list has every fold open. */
    showSubtasks: boolean;
    onSubtasksChange: (show: boolean) => void;
    /** Off when the list has no task with insides to fold. On when absent. */
    canShowSubtasks?: boolean;
    /** The button makes a sub-task of the task the screen is inside, and says so; without it, a task of the roots. */
    inTask: boolean;
    /** Why the button is off (the task is at the last level), or nothing while it works. */
    createHint?: string;
    onCreate: () => void;
    /** The New task window the button opens has a draft to take back: a dot on the button says so. */
    hasDraft?: boolean;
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
    /** Whether the changes are saved, beside the tools. */
    sync?: ReactNode;
}

export function TasksHeader(props: TasksHeaderProps) {
    const {
        path,
        onOpenScope,
        view,
        onViewChange,
        showSubtasks,
        onSubtasksChange,
        canShowSubtasks = true,
        inTask,
        createHint,
        onCreate,
        hasDraft = false,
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
        sync,
    } = props;
    const [searching, setSearching] = useState(false);
    return (
        // A narrow header folds the search into its button, but never while a query narrows the list: the query stays in sight.
        <header className={styles.header} data-searching={searching || filter.query !== '' || undefined}>
            <div className={styles.titles}>
                {isArchive || path ? (
                    <TaskCrumbs
                        path={path}
                        isArchive={isArchive}
                        onOpenScope={onOpenScope}
                        onArchiveChange={onArchiveChange}
                    />
                ) : (
                    <Text variant="heading-5">{m.desktop_workspace_tasks()}</Text>
                )}
            </div>
            <div className={styles.toolbar}>
                {sync}
                {!isArchive && (
                    <DisplayPopover {...{ view, onViewChange, showSubtasks, onSubtasksChange, canShowSubtasks }} />
                )}
                <Button
                    className={styles.searchButton}
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_workspace_search_tasks()}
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
                    aria-label={m.desktop_workspace_search_tasks()}
                    placeholder={m.desktop_workspace_search_tasks_prompt()}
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
                        aria-label={
                            hasDraft
                                ? m.desktop_workspace_saved_task_draft({
                                      label: inTask
                                          ? m.desktop_workspace_new_sub_task()
                                          : m.desktop_workspace_new_task(),
                                  })
                                : inTask
                                  ? m.desktop_workspace_new_sub_task()
                                  : m.desktop_workspace_new_task()
                        }
                        tooltip={
                            hasDraft
                                ? m.desktop_workspace_saved_task_draft({
                                      label: inTask
                                          ? m.desktop_workspace_new_sub_task()
                                          : m.desktop_workspace_new_task(),
                                  })
                                : inTask
                                  ? m.desktop_workspace_new_sub_task()
                                  : m.desktop_workspace_new_task()
                        }
                        className={styles.create}
                        isDisabled={createHint !== undefined}
                        disabledReason={createHint}
                        onPress={onCreate}
                    >
                        <Plus />
                        <span className={styles.label}>
                            {inTask ? m.desktop_workspace_new_sub_task() : m.desktop_workspace_task()}
                        </span>
                        {hasDraft && <span aria-hidden className={styles.draftDot} data-draft-dot="" />}
                    </Button>
                )}
            </div>
            {canClose && <ClosePanelButton />}
        </header>
    );
}
