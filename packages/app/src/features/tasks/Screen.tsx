import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useCommands, useHotkeyScope } from '../../hotkeys';
import { ListCursor } from '../../hotkeys/listCursor';
import { undoStack } from '../../hotkeys/undo';
import { useRunLabel } from '../../shared';
import { PickerPopover, type PickerRequest } from '../../shared/PickerPopover';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { stableTaskKey } from '../backends/backendOutbox';
import { openChat } from '../chats/archiveChat';
import { noMachineReason } from '../spaceFolders/SpaceFolders';
import { ArchivedPanel } from './ArchivedPanel';
import { ArchiveView } from './ArchiveView';
import { archiveTasks } from './archiveActions';
import { Board } from './Board';
import { openCreateTask } from './CreateTaskDialog';
import { copyWithToast, startTask } from './commands';
import { DetailPanel } from './DetailPanel';
import { OpeningTask } from './OpeningTask';
import { ScopeEmpty } from './ScopeEmpty';
import { ScopeHeader } from './ScopeHeader';
import styles from './Screen.module.css';
import { TaskCrumbs } from './TaskCrumbs';
import { TaskDrawer } from './TaskDrawer';
import { TaskList, type TaskListHandle } from './TaskList';
import { TasksHeader } from './TasksHeader';
import { TasksSyncStatus } from './TasksSyncStatus';
import { TasksUnavailable } from './TasksUnavailable';
import { focusZoneOf, TASK_CONTROL, TASKS_SCOPE, taskCommands } from './taskCommands';
import { DEPTH_LIMIT_HINT } from './taskTree';
import { sendWithUndo } from './taskUndo';
import { NO_FILTER, newestDocPath, runsByTask, startBlockedReason } from './taskView';
import { useArchiveMenu } from './useArchiveMenu';
import { useTaskById } from './useTaskReadings';
import { useTasksScope } from './useTasksScope';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { Task, TaskId } from '@clowdy/protocol';
import type { FocusEvent, KeyboardEvent, MouseEvent, PointerEvent, ReactNode } from 'react';

/** The card or row the target is in or is. */
const itemAt = (target: EventTarget | null) =>
    target instanceof Element ? target.closest<HTMLElement>('[data-task-id]') : null;

const taskIdOf = (target: EventTarget | null): TaskId | null => itemAt(target)?.dataset.taskId ?? null;

/** The agent chips on a card or row do their own thing when pressed; a press there is not a press on the task. */
const isTaskControl = (target: EventTarget | null) =>
    target instanceof Element && target.closest(TASK_CONTROL) !== null;

const itemOf = (region: Element | null, taskId: TaskId) =>
    region?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"]`) ?? null;

/** The card's title button or the row itself holds the DOM focus, so a screen reader and the keys that are not ours follow the cursor. */
function focusItem(region: Element | null, taskId: TaskId, { scroll }: { scroll: boolean }) {
    const item = itemOf(region, taskId);
    const focusable = item?.hasAttribute('tabindex') ? item : item?.querySelector<HTMLElement>('button');

    focusable?.focus({ preventScroll: true });

    if (scroll) item?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

/** Nothing has focus: the page does. */
const isFocusLost = () => !document.activeElement || document.activeElement === document.body;

/** A picker that is open, and the element it opened beside. */
interface OpenPicker {
    request: PickerRequest;
    anchor: Element | null;
}

/**
 * Tasks: the project's internal task list. It shows a scope, the tasks inside a task or the project's roots, as a board of one level, a board of every level, or a
 * tree list, or the project's archive in place of it, with a detail panel for the open task (read only for an archived one). `useTasksScope` holds what the scope and its
 * view are; this component wires the keys, the focus and the pieces.
 */
export function Screen({ inPanel = false }: { inPanel?: boolean } = {}) {
    const root = useRootStore();
    const labelOf = useRunLabel();
    const project = useProjectState();
    const ui = useProjectUi();
    const [filter, setFilter] = useState(NO_FILTER);
    const [cursor] = useState(() => new ListCursor());
    const [picker, setPicker] = useState<OpenPicker | null>(null);
    const [isFilterOpen, setFilterOpen] = useState(false);
    const screen = useRef<HTMLDivElement>(null);
    const [isTaskPage, setTaskPage] = useState(false);
    // A task can move between the drawer and an inline pane while a local editor in it has a draft.
    const [detailHost] = useState(() => document.createElement('div'));
    const closingDrawerDetail = useRef<ReactNode>(null);
    const placeDetail = useCallback(
        (slot: HTMLDivElement | null) => {
            if (slot) slot.append(detailHost);
        },
        [detailHost]
    );
    useLayoutEffect(() => {
        if (!screen.current || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(([entry]) => setTaskPage(entry.contentRect.width < 720));
        observer.observe(screen.current);
        return () => observer.disconnect();
    }, []);
    const region = useRef<HTMLDivElement>(null);
    const titleField = useRef<HTMLTextAreaElement>(null);
    const searchField = useRef<HTMLInputElement>(null);
    // The list and long board columns draw only the items in view: an item the cursor jumps to out of view is drawn first, then focused.
    const list = useRef<TaskListHandle>(null);
    // The card or row that last had focus, to notice when it has left the page.
    const focusedItem = useRef<Element | null>(null);
    // The filter popover was opened with `F`, and the keyboard goes back to the list when it closes.
    const filterFromKey = useRef(false);
    // The title is being edited after `Shift+R`, and the key that ends the edit hands the keyboard back to the list.
    const renaming = useRef(false);

    const { source } = project;
    // The agents on a task of a backend Space are its claims: the runs of this computer are not its.
    const runsOfTask = source ? project.claimRunsByTask : runsByTask(project.runTaskLinks.values(), project.runs);
    const {
        isArchive,
        isFiltering: isContentFiltered,
        scope,
        ancestors,
        tree,
        view,
        content,
        notesOf,
        open,
        setView,
        showSubtasks,
        setShowSubtasks,
        hasNoSubtasks,
        commandDeps,
        nav,
    } = useTasksScope({ cursor, filter });

    // The panel's task is the board's, or an archived one (read from the daemon when the window does not know it, a task that is archived or deleted meanwhile follows the events).
    const isOnlyHere =
        !source &&
        !root.transport.hasLocalTasks &&
        !!root.backends?.available &&
        root.backends.workerStatus === 'ready' &&
        !root.backends.linkOf(project.id);
    const unavailable = isOnlyHere ? m.desktop_space_only_here_tasks() : source?.unavailable;
    const waiting = !!source && !source.loaded && !unavailable;
    const selected = ui.taskId ? project.tasks.get(ui.taskId) : undefined;
    const { reading: opened, retry: retryOpened } = useTaskById(selected ? null : ui.taskId);
    const hasDetail = ui.taskId !== null && (selected !== undefined || opened.status !== 'missing');

    const move = (taskId: string, statusId: string) => {
        if (project.tasks.get(taskId)?.statusId !== statusId)
            void sendWithUndo(root, project, [{ type: 'task.update', taskId, statusId }]);
    };

    // Loads the board if initial hydration was deferred, and follows the Space's revision while its tasks are on show.
    useEffect(() => {
        if (!source) return;
        void source.ensureLoaded();
        return source.watch();
    }, [source]);

    // The cursor follows the open task, also one that has not reached the project yet (the daemon's event can come after the dialog that made it closed).
    useEffect(() => {
        if (ui.taskId !== null) cursor.setCursor(ui.taskId);
    }, [cursor, ui.taskId, selected?.id]);

    const reveal = (taskId: TaskId, options: { scroll: boolean }) => {
        if (itemOf(region.current, taskId) || !list.current) {
            focusItem(region.current, taskId, options);

            return;
        }

        // Only while the cursor is still there: a key pressed meanwhile moved it on.
        void list.current.reveal(taskId).then(item => {
            if (item && cursor.cursorId === taskId) focusItem(region.current, taskId, options);
        });
    };

    // A press on a chevron focuses the button, which keeps its own keys: the row takes the keyboard back, so J, K and the arrows go on working.
    const toggleFold = (taskId: TaskId) => {
        ui.toggleTaskCollapsed(taskId);
        cursor.setCursor(taskId);
        reveal(taskId, { scroll: false });
    };

    const focusZone = () => focusZoneOf(document.activeElement, region.current);

    const revealCursor = () => {
        if (cursor.cursorId !== null) reveal(cursor.cursorId, { scroll: true });
    };

    /**
     * The card or row that had focus is gone (a card rebuilt in another column when its status changes, the row of a deleted task) and focus fell to the page.
     * The cursor follows the task, or its neighbour when the task is gone, so it is where focus goes next.
     */
    const refocusIfRemoved = () => {
        const item = focusedItem.current;

        if (!item || item.isConnected || !isFocusLost()) return;

        // The focus event of the new item records it, so the old one is dropped first.
        focusedItem.current = null;
        revealCursor();

        // The list builds its rows a render after the board's cards are gone, so the item may not be there yet: the view switch below asks again.
        if (isFocusLost()) focusedItem.current = item;
    };

    // After the cursor has its new grid and the board its new cards.
    useLayoutEffect(refocusIfRemoved);

    // The dialog hands focus back to what had it, which is gone when the daemon's event came in while it was open. That happens after `onClose`.
    const confirm = (options: OpenConfirmModalOptions) =>
        openConfirmModal(options, { onClose: () => setTimeout(refocusIfRemoved) });
    const archive = (targets: readonly Task[]) => archiveTasks({ root, project, ui: nav, confirm }, targets);
    const taskMenu = useArchiveMenu({ project, tree, cursor, archive });

    // The other view, or another scope, has drawn its items a frame after the switch.
    useEffect(() => {
        const frame = requestAnimationFrame(() => {
            refocusIfRemoved();

            // Still gone after a frame: the item is not coming back, and a later blur is not the view's doing.
            if (focusedItem.current?.isConnected === false) focusedItem.current = null;
        });

        return () => cancelAnimationFrame(frame);
    }, [content.mode, scope?.id]);

    /** Something that held the keyboard (a dialog, the title field, the filter popover) is gone and it fell to the page: the cursor takes it, so the next key works on the list. */
    const refocusIfLost = () => {
        if (isFocusLost()) revealCursor();
    };

    // A press passes its event to the handler, so the parent is a parameter of its own function.
    const createIn = (parentId?: TaskId) => {
        if (waiting || unavailable) return;
        openCreateTask({ root, project, ui, parentId }, { onClose: () => setTimeout(refocusIfLost) });
    };
    // "+ Task" and `C` make a task where the screen is: a sub-task of the task it is inside, a task of the roots at the roots.
    const createTask = () => createIn(scope?.id);
    const isFull = scope !== undefined && !tree.canHaveChildren(scope);

    // Shown after React Aria hands focus back to the Filter button, and only if it is still there: a click on another control moved it on purpose.
    const leaveFilter = () =>
        setTimeout(() => {
            if (isFocusLost() || document.activeElement?.closest('[data-filter-trigger]')) revealCursor();
        });

    const onFilterOpenChange = (isOpen: boolean) => {
        setFilterOpen(isOpen);

        if (!isOpen && filterFromKey.current) {
            filterFromKey.current = false;
            leaveFilter();
        }
    };

    const exitSearch = () => {
        if (cursor.cursorId === null) searchField.current?.blur();
        else revealCursor();
    };

    // The panel's Close, its Delete and the header's crumb take the sheet away with the focus in it, and the focus would fall to the page: it goes back to the
    // cursor, or in the archive to the row of the task that was open. Esc has put it there already.
    const shownTask = useRef<TaskId | null>(null);
    useEffect(() => {
        const closed = shownTask.current;

        shownTask.current = hasDetail ? ui.taskId : null;

        if (closed === null || hasDetail) return;

        setTimeout(() => {
            if (!isFocusLost()) return;

            if (isArchive)
                screen.current?.querySelector<HTMLElement>(`[data-archived-task="${CSS.escape(closed)}"]`)?.focus();
            else revealCursor();
        });
    });

    useHotkeyScope(TASKS_SCOPE);
    useCommands(
        TASKS_SCOPE,
        taskCommands({
            cursor,
            ...commandDeps,
            ui: nav,
            hasTask: taskId => project.tasks.has(taskId),
            focusZone,
            isCursorFocused: () => cursor.cursorId !== null && taskIdOf(document.activeElement) === cursor.cursorId,
            revealCursor,
            // Read from the stores when asked, so a key hint that asks whether Start is available follows the runs.
            tasks: () => project.taskList,
            statuses: () => project.statuses,
            startBlocked: taskId => {
                if (source && !source.supports('start'))
                    return source.whyNot('start') ?? m.desktop_workspace_chat_creation_is_unavailable();
                if (source && project.backendOnly) {
                    const choices = root.spaceMachineChoices(project.id);
                    const directoryLoaded = Boolean(
                        source.target &&
                            root.backends?.directories?.has(
                                source.target.connectionId ??
                                    root.backends.connectionOfBackend?.(source.target.backendId)?.id ??
                                    ''
                            )
                    );
                    if (
                        (directoryLoaded || choices.length > 0) &&
                        !choices.some(c => c.online && c.status !== 'revoked')
                    ) {
                        return noMachineReason(root, project.id);
                    }
                }
                return startBlockedReason(runsByTask(project.runTaskLinks.values(), project.runs).get(taskId), labelOf);
            },
            supports: capability => !waiting && !unavailable && (source?.supports(capability) ?? true),
            send: inputs => sendWithUndo(root, project, inputs),
            // Only this project's changes: the stack is the window's, an entry belongs to the project it was made in.
            undo: { canUndo: () => undoStack.canUndo(project.id), undoLatest: () => undoStack.undoLatest(project.id) },
            start: taskId => startTask(project, ui, taskId, root),
            openPicker: request =>
                setPicker({
                    request,
                    anchor:
                        (cursor.cursorId === null ? null : itemOf(region.current, cursor.cursorId)) ??
                        screen.current?.querySelector('aside') ??
                        null,
                }),
            confirm,
            archive,
            focusTitle: () => {
                // The panel for the task is drawn by the time of the next frame.
                requestAnimationFrame(() => {
                    renaming.current = titleField.current !== null;
                    titleField.current?.focus({ preventScroll: true });
                    titleField.current?.select();
                });
            },
            create: createTask,
            openFilter: () => {
                filterFromKey.current = true;
                setFilterOpen(true);
            },
            focusSearch: () => {
                searchField.current?.focus();
                searchField.current?.select();
            },
            openChat: chatId => void openChat(root, project, ui, chatId),
            chatsOf: taskId => project.chatsOfTask(taskId),
            docPathOf: async taskId =>
                source
                    ? null
                    : newestDocPath(
                          (await root.transportFor({ projectId: project.id }).getTaskDetail?.(taskId))?.artifacts ?? []
                      ),
            copy: copyWithToast,
            notify: (message, tone = 'info') =>
                void (tone === 'error' ? toast.error({ message }) : toast.info({ message })),
        })
    );

    // The filter popover belongs to the scope and goes with it: it must not be open again when the scope comes back.
    const showArchive = (show: boolean) => {
        if (show) setFilterOpen(false);

        ui.setTasksArchive(show);
    };

    // A card dropped on the Archive target: that card, as a drop on a column moves that card.
    const archiveDropped = (taskId: TaskId) => {
        const task = project.tasks.get(taskId);

        if (task) archive([task]);
    };

    // Enter saves a title and Esc drops the edit, and both leave the field. The capture runs before the field's own handler blurs it.
    const onKeyDownCapture = (event: KeyboardEvent) => {
        if (
            renaming.current &&
            event.target === titleField.current &&
            (event.key === 'Enter' || event.key === 'Escape')
        )
            setTimeout(refocusIfLost);
    };

    // The edit is over however it ended, so a later click into the title is not a rename from the keyboard.
    const onBlur = (event: FocusEvent) => {
        if (event.target === titleField.current) renaming.current = false;
    };

    // A click opens the task, Cmd/Ctrl toggles it in the selection, Shift selects the range from the anchor. One place for board and list.
    const onClickCapture = (event: MouseEvent) => {
        const taskId = taskIdOf(event.target);

        if (taskId === null) {
            nav.openTask(null);
            return;
        }
        if (isTaskControl(event.target)) return;

        if (event.shiftKey) {
            cursor.extendTo(taskId);
        } else if (event.metaKey || event.ctrlKey) {
            cursor.toggle(taskId);
        } else {
            cursor.anchorAt(taskId);
            nav.openTask(taskId);
        }
    };

    // A right-click, or the menu key on a card or row, opens its menu: the controls of a card (the agent chips) keep the click they would have.
    const onContextMenu = (event: MouseEvent) => {
        const taskId = taskIdOf(event.target);

        if (taskId !== null && !isTaskControl(event.target) && source?.supports('archive') !== false)
            taskMenu.open(event, taskId);
    };

    // Only real movement moves the cursor: a resting pointer under a list that scrolls to the keyboard cursor must not take it back.
    const onPointerMove = (event: PointerEvent) => {
        const taskId = taskIdOf(event.target);

        if ((event.movementX === 0 && event.movementY === 0) || taskId === null || taskId === cursor.cursorId) return;

        cursor.setCursor(taskId);

        // Focus follows the cursor only where it is free to: never out of a search field or the panel.
        if (focusZone() === 'list') reveal(taskId, { scroll: false });
    };

    // Focus that arrives by Tab, a click or the table's type-ahead puts the cursor there too.
    const onFocus = (event: FocusEvent) => {
        const item = itemAt(event.target);

        if (!item?.dataset.taskId) return;

        focusedItem.current = item;
        cursor.setCursor(item.dataset.taskId);
    };

    // The sheet covers the header, so the path to the open task is drawn in the sheet's head; the header keeps the path of the scope.
    const crumbsOf = (task?: Pick<Task, 'id' | 'key' | 'parentId'>) => (
        <TaskCrumbs
            path={scope && { ancestors, task: scope }}
            isArchive={isArchive}
            taskKey={task?.key}
            taskAncestors={!isArchive && task ? tree.ancestorsOf(task) : undefined}
            onOpenTask={id => nav.openTask(id)}
            onOpenScope={open}
            onArchiveChange={showArchive}
            onCloseTask={() => nav.openTask(null)}
        />
    );

    const showsDetail = !waiting && !unavailable && hasDetail;
    const inlineTaskOnMobile = root.ui.compact && !isTaskPage;
    const detail = (
        <>
            {!waiting && !unavailable && selected && (
                <DetailPanel
                    key={stableTaskKey(selected.id)}
                    task={selected}
                    crumbs={crumbsOf(selected)}
                    taskRuns={runsOfTask.get(selected.id) ?? []}
                    titleRef={titleField}
                    // Not for the task the screen is inside already: its sub-tasks are what is drawn.
                    onOpenSubtasks={
                        selected.id !== scope?.id && tree.childrenOf(selected.id).length > 0
                            ? () => open(selected.id)
                            : undefined
                    }
                    tree={tree}
                />
            )}

            {!waiting && !unavailable && opened.status === 'ready' && opened.task.archivedAt !== undefined && (
                <ArchivedPanel key={opened.task.id} task={opened.task} crumbs={crumbsOf(opened.task)} />
            )}

            {!waiting && !unavailable && (opened.status === 'loading' || opened.status === 'failed') && (
                <OpeningTask
                    reading={opened}
                    onRetry={retryOpened}
                    onClose={() => nav.openTask(null)}
                    crumbs={crumbsOf()}
                />
            )}
        </>
    );
    const drawsTaskDrawer = root.ui.compact && isTaskPage;
    if (drawsTaskDrawer && showsDetail) closingDrawerDetail.current = detail;
    const visibleDetail =
        drawsTaskDrawer && !showsDetail && detailHost.isConnected ? closingDrawerDetail.current : detail;

    return (
        <div
            ref={screen}
            className={styles.screen}
            data-inline-task={inlineTaskOnMobile || undefined}
            data-task-open={hasDetail || undefined}
            onKeyDownCapture={onKeyDownCapture}
            onBlur={onBlur}
        >
            {/* A narrow sheet covers the section: what is under it is out of the keyboard's way. */}
            <div className={styles.main} inert={isTaskPage && hasDetail}>
                <TasksHeader
                    path={scope && { ancestors, task: scope }}
                    onOpenScope={open}
                    view={view}
                    onViewChange={setView}
                    showSubtasks={showSubtasks}
                    onSubtasksChange={setShowSubtasks}
                    canShowSubtasks={!hasNoSubtasks}
                    inTask={scope !== undefined}
                    createHint={
                        isFull
                            ? DEPTH_LIMIT_HINT
                            : (unavailable ?? (waiting ? m.desktop_workspace_loading_tasks() : undefined))
                    }
                    onCreate={createTask}
                    hasDraft={ui.taskDraft.matches(scope?.id ?? null)}
                    filter={filter}
                    onFilterChange={setFilter}
                    statuses={project.statuses}
                    searchRef={searchField}
                    onSearchExit={exitSearch}
                    isFilterOpen={isFilterOpen}
                    onFilterOpenChange={onFilterOpenChange}
                    isArchive={isArchive}
                    onArchiveChange={showArchive}
                    canArchive={source?.supports('archive') ?? true}
                    canClose={inPanel}
                    sync={source && <TasksSyncStatus source={source} />}
                />

                <div className={styles.canvas}>
                    {(waiting || unavailable !== undefined) && (
                        <TasksUnavailable
                            reason={unavailable ?? m.desktop_workspace_loading_tasks_action()}
                            action={
                                isOnlyHere
                                    ? {
                                          label: m.desktop_space_settings_open(),
                                          onPress: () => root.ui.openProjectSettings(project.id),
                                      }
                                    : !waiting && source?.authIssue
                                      ? {
                                            label:
                                                source.authIssue === 'signed_out'
                                                    ? m.desktop_connections_sign_in()
                                                    : m.desktop_machines(),
                                            onPress: () => root.ui.openSettings('machines'),
                                        }
                                      : undefined
                            }
                        />
                    )}

                    {/* Keyed by the project: the screen stays mounted when the person switches between two projects that both show their archive, and the list of one must not stand under the other. */}
                    {!waiting && !unavailable && isArchive && (
                        <ArchiveView
                            key={project.id}
                            query={filter.query}
                            statuses={project.statuses}
                            openId={ui.taskId}
                            onOpen={id => nav.openTask(id)}
                        />
                    )}

                    {!waiting && !unavailable && !isArchive && scope && (
                        <ScopeHeader
                            task={scope}
                            status={project.statuses.find(status => status.id === scope.statusId)}
                            rollUp={tree.rollUp(scope)}
                            canHaveChildren={!isFull}
                            onCreate={() => createIn(scope.id)}
                            onDetails={() => nav.openTask(scope.id)}
                        />
                    )}

                    {!waiting &&
                        !unavailable &&
                        !isArchive &&
                        (content.tasks.length === 0 ? (
                            <ScopeEmpty
                                isScope={scope !== undefined}
                                isHidden={content.total > 0}
                                isFiltering={isContentFiltered}
                                canHaveChildren={!isFull}
                                onCreateSubtask={() => scope && createIn(scope.id)}
                                onClearFilters={() => setFilter(NO_FILTER)}
                            />
                        ) : (
                            <div
                                ref={region}
                                className={styles.region}
                                onClickCapture={onClickCapture}
                                onContextMenu={onContextMenu}
                                onPointerMove={onPointerMove}
                                onFocus={onFocus}
                            >
                                {content.mode === 'tree' ? (
                                    <TaskList
                                        rows={content.rows}
                                        statuses={project.statuses}
                                        runsOfTask={runsOfTask}
                                        notesOf={notesOf}
                                        onOpenScope={open}
                                        onToggle={toggleFold}
                                        openId={selected?.id ?? null}
                                        selectedIds={cursor.selected}
                                        revealRef={list}
                                    />
                                ) : (
                                    <Board
                                        columns={content.columns}
                                        runsOfTask={runsOfTask}
                                        notesOf={notesOf}
                                        onOpenScope={open}
                                        openId={selected?.id ?? null}
                                        selectedIds={cursor.selected}
                                        onMove={move}
                                        onArchive={source?.supports('archive') === false ? undefined : archiveDropped}
                                        revealRef={list}
                                    />
                                )}
                            </div>
                        ))}
                </div>
            </div>

            {drawsTaskDrawer ? (
                <TaskDrawer
                    label={selected ? m.desktop_task_named({ key: selected.key }) : m.desktop_workspace_task()}
                    // The tools slide away with the task still open in them.
                    open={showsDetail && (!inPanel || (ui.sidePanelOpen && ui.sidePanelTab === 'tasks'))}
                    onClose={() => nav.openTask(null)}
                >
                    <div ref={placeDetail} className={styles.detailSlot} />
                </TaskDrawer>
            ) : (
                <div className={styles.detail} hidden={!showsDetail}>
                    <div ref={placeDetail} className={styles.detailSlot} />
                </div>
            )}
            {createPortal(visibleDetail, detailHost)}

            {!waiting && !unavailable && picker && (
                <PickerPopover anchor={picker.anchor} {...picker.request} onClose={() => setPicker(null)} />
            )}

            {!waiting && !unavailable && taskMenu.menu}
        </div>
    );
}
