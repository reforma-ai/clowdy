import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { Plus } from '@clowdy/icons/14';

export interface ScopeEmptyProps {
    /** The screen is inside a task, and not at the project's roots. */
    isScope: boolean;
    /** There is something to show and the search or filters hide all of it. */
    isHidden: boolean;
    /** The filters narrow the view, so there is something to clear. */
    isFiltering: boolean;
    /** The task the screen is inside can hold tasks: it is not at the last level the daemon allows. */
    canHaveChildren: boolean;
    /** Opens the dialog for a task inside the scope. */
    onCreateSubtask: () => void;
    onClearFilters: () => void;
}

/** What the screen says in place of the board or the list when it has nothing to draw: an empty project, an empty task, or a filter that hides everything. */
export function ScopeEmpty({
    isScope,
    isHidden,
    isFiltering,
    canHaveChildren,
    onCreateSubtask,
    onClearFilters,
}: ScopeEmptyProps) {
    if (isHidden) {
        return (
            <PanelEmptyState
                title={m.desktop_workspace_no_tasks_match()}
                description={m.desktop_workspace_try_a_different_search_or_clear_the_filters()}
                action={
                    isFiltering && (
                        <Button variant="bordered" size="sm" onPress={onClearFilters}>
                            {m.desktop_task_clear_filters()}
                        </Button>
                    )
                }
            />
        );
    }

    if (!isScope) {
        return (
            <PanelEmptyState
                title={m.desktop_workspace_no_tasks_yet()}
                description={m.desktop_workspace_create_one_or_ask_the_orchestrator_in_a_chat_to_plan_the_work()}
            />
        );
    }

    return (
        <PanelEmptyState
            title={m.desktop_workspace_no_sub_tasks_yet()}
            description={
                canHaveChildren
                    ? 'Split this task into smaller ones'
                    : 'This task is at the last level, so it cannot hold tasks'
            }
            action={
                canHaveChildren && (
                    <Button variant="bordered" size="sm" onPress={onCreateSubtask}>
                        <Plus />
                        {m.desktop_workspace_new_sub_task()}
                    </Button>
                )
            }
        />
    );
}
