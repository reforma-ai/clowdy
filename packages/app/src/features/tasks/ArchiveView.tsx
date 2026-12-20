import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { FoldButton, PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import { formatDateTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, Undo } from '@clowdy/icons/14';
import { type CSSProperties, useEffect, useRef, useState } from 'react';

import { useProjectState, useRootStore } from '../../stores';
import styles from './ArchiveView.module.css';
import { restoreTask } from './archiveActions';
import { type ArchiveBatch, archiveBatches, offersRestore } from './archiveBatches';
import { TaskLabelChips } from './LabelChips';
import { StatusPill } from './status';
import { TaskTree } from './taskTree';
import { ARCHIVE_PAGE_SIZE, useArchivedTasks } from './useArchivedTasks';

import type { Task, TaskId, TaskStatus } from '@clowdy/protocol';

export interface ArchiveViewProps {
    statuses: readonly TaskStatus[];
    query?: string;
    /** The task the detail panel shows. */
    openId: TaskId | null;
    /** A press on a task: show it in the panel, read only. */
    onOpen: (taskId: TaskId) => void;
    /** How many tasks a read brings. The daemon's page size; a test makes it small. */
    pageSize?: number;
}

/** A batch the focus leaves with a restore: the task restored, and the first task of the batch next to it, where the focus goes. */
interface Handoff {
    taskId: TaskId;
    nextId?: TaskId;
}

/** The row of an archived task under `scope`. */
const archivedRow = (scope: HTMLElement, taskId: TaskId) =>
    [...scope.querySelectorAll<HTMLElement>('[data-archived-task]')].find(row => row.dataset.archivedTask === taskId) ??
    null;

/**
 * The project's archive in place of the board or the list: its tasks grouped by local calendar day, newest first, each a tree as the list draws one
 * (folds included, kept for the visit), read only. **Restore** is on the top of a batch, the task whose parent was not archived with it, when that parent is on the board
 * (`offersRestore`), and brings back everything that went with it; the batch leaves the view when the daemon's event says so, and the focus that sat on its Restore goes to the
 * next batch (else the one before it, else the heading of the empty view), never to the page's body. A press on a task opens it in the panel. The pages come `pageSize` at a time,
 * with **Show more**.
 */
export function ArchiveView({ statuses, openId, onOpen, query = '', pageSize = ARCHIVE_PAGE_SIZE }: ArchiveViewProps) {
    const { state, loadMore, retry } = useArchivedTasks(pageSize);
    const root = useRootStore();
    const project = useProjectState();
    const [folded, setFolded] = useState<ReadonlySet<TaskId>>(() => new Set());
    const [restoring, setRestoring] = useState<TaskId | null>(null);
    // The frame of the batches (or of the empty view), where the focus is looked for, and the Restore whose batch the focus has to leave with.
    const frame = useRef<HTMLDivElement>(null);
    const handoff = useRef<Handoff | null>(null);

    // The press that restored a batch had the focus, and the batch has left now: the focus would fall to the page's body. It goes on to the neighbour, unless the person moved it.
    useEffect(() => {
        const pending = handoff.current;
        const scope = frame.current;

        if (!pending || !scope || archivedRow(scope, pending.taskId)) return;

        handoff.current = null;

        if (document.activeElement && document.activeElement !== document.body) return;

        const next =
            (pending.nextId === undefined ? null : archivedRow(scope, pending.nextId)) ??
            scope.querySelector<HTMLElement>('[data-archived-task], [data-archive-heading]');

        next?.focus();
    });

    if (state.status === 'loading') {
        return <PanelLoadingState label={m.desktop_workspace_loading_the_archive()} />;
    }

    if (state.status === 'failed') {
        return (
            <div className={styles.center}>
                <Alert color="danger" className={styles.alert}>
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription>{`The archive could not be loaded. ${state.message}`}</AlertDescription>
                    <AlertAction>
                        <Button size="sm" variant="bordered" onPress={retry}>
                            {m.common_retry()}
                        </Button>
                    </AlertAction>
                </Alert>
            </div>
        );
    }

    if (state.tasks.length === 0 && !state.hasMore) {
        return (
            <div ref={frame} className={styles.center}>
                <PanelEmptyState
                    title={
                        <span tabIndex={-1} className={styles.heading} data-archive-heading>
                            {m.desktop_archive_empty()}
                        </span>
                    }
                    description={m.desktop_workspace_finished_work_you_archive_shows_up_here_and_can_be_restored()}
                />
            </div>
        );
    }

    const search = query.trim().toLocaleLowerCase();
    const batches = archiveBatches(
        state.tasks.filter(task => !search || `${task.key} ${task.title}`.toLocaleLowerCase().includes(search))
    );
    const toggle = (taskId: TaskId) =>
        setFolded(current => {
            const next = new Set(current);

            if (!next.delete(taskId)) next.add(taskId);

            return next;
        });

    const restore = async (task: Task, pressed: Element) => {
        const section = pressed.closest('section');
        const neighbour = section?.nextElementSibling ?? section?.previousElementSibling;

        // Only a focus that is on the batch has to follow it out.
        handoff.current = section?.contains(document.activeElement)
            ? {
                  taskId: task.id,
                  nextId: neighbour?.querySelector<HTMLElement>('[data-archived-task]')?.dataset.archivedTask,
              }
            : null;
        setRestoring(task.id);

        if (!(await restoreTask(root, project, task))) {
            handoff.current = null;
            if (pressed instanceof HTMLElement) pressed.focus();
        }

        setRestoring(null);
    };

    const renderBatch = (batch: ArchiveBatch) => {
        const rows = new TaskTree(batch.tasks, statuses).rows(null, folded);
        const label = m.desktop_workspace_archive_date({
            date: formatDateTime(batch.archivedAt, { year: 'numeric', month: 'short', day: 'numeric' }),
        });

        return (
            <section key={batch.archivedAt} className={styles.batch} aria-label={label}>
                <header className={styles.head}>
                    <Text variant="heading-6">{label}</Text>
                    <span className={styles.count}>
                        {m.desktop_workspace_task_count({ count: batch.tasks.length })}
                    </span>
                </header>

                <GridList
                    aria-label={m.desktop_workspace_archived_tasks()}
                    className={styles.rows}
                    keyboardNavigationBehavior="tab"
                >
                    {rows.map(({ task, depth, hasChildren, collapsed }) => (
                        <GridListItem
                            id={task.id}
                            textValue={`${task.key} ${task.title}`}
                            onAction={() => onOpen(task.id)}
                            key={task.id}
                            className={styles.row}
                            data-archived-task={task.id}
                            data-open={task.id === openId || undefined}
                            data-depth={depth}
                            style={{ '--depth': depth } as CSSProperties}
                        >
                            <RowControls slot="startAffix" className={styles.fold}>
                                {hasChildren && (
                                    <FoldButton
                                        size="xxs"
                                        isExpanded={!collapsed}
                                        label={`${collapsed ? m.desktop_conversation_expand() : m.desktop_conversation_collapse()} ${task.key}`}
                                        onToggle={() => toggle(task.id)}
                                    />
                                )}
                            </RowControls>
                            <span slot="label" className={styles.open} data-archive-open title={task.title}>
                                <span className={styles.key}>{task.key}</span>
                                <span className={styles.title}>{task.title}</span>
                                <TaskLabelChips task={task} />
                                <span className={styles.status}>
                                    <StatusPill status={statuses.find(status => status.id === task.statusId)} />
                                </span>
                            </span>
                            <RowControls slot="endAffix" className={styles.action}>
                                {depth === 0 && offersRestore(task, id => project.tasks.has(id)) && (
                                    <Button
                                        size="xs"
                                        variant="bordered"
                                        className={styles.restore}
                                        aria-label={m.desktop_workspace_restore_task_key({ key: task.key })}
                                        isPending={restoring === task.id}
                                        onPress={event => void restore(task, event.target)}
                                    >
                                        <Undo />
                                        {m.desktop_restore()}
                                    </Button>
                                )}
                            </RowControls>
                        </GridListItem>
                    ))}
                </GridList>
            </section>
        );
    };

    return (
        <div className={styles.view}>
            <div ref={frame} className={styles.batches}>
                {batches.map(batch => renderBatch(batch))}
            </div>

            <footer className={styles.foot}>
                {state.hasMore && (
                    <Text color="secondary">
                        {state.isTotalKnown
                            ? m.desktop_workspace_archive_showing_total({
                                  count: state.tasks.length,
                                  total: state.total,
                              })
                            : m.desktop_workspace_archive_showing({ count: state.tasks.length })}
                    </Text>
                )}
                {search && <Text color="secondary">{m.desktop_workspace_search_matches_loaded_tasks()}</Text>}
                {batches.length === 0 && <Text color="secondary">{m.desktop_workspace_no_archived_tasks_match()}</Text>}
                {state.moreFailed !== undefined && (
                    <Text color="secondary" role="alert">
                        {m.desktop_workspace_archive_more_failed({ error: state.moreFailed })}
                    </Text>
                )}
                {state.hasMore && (
                    <Button size="sm" variant="bordered" isPending={state.isLoadingMore} onPress={loadMore}>
                        {m.common_show_more()}
                    </Button>
                )}
            </footer>
        </div>
    );
}
