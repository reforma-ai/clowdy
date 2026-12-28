import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { FoldButton } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { remPixels } from '@clowdy/lib/css-units';
import { createContext, memo, use, useEffect, useImperativeHandle, useMemo, useRef } from 'react';

import { AgentChip } from '../../shared';
import { TaskAssigneeChip } from './AssigneeProperty';
import { TaskLabelChips } from './LabelChips';
import { StatusIcon } from './status';
import { ChecklistChip, RollUpChip } from './TaskChips';
import styles from './TaskList.module.css';
import { PriorityMark } from './taskPriority';
import { activeExecutors } from './taskView';

import type { Run, Task, TaskId, TaskStatus } from '@clowdy/protocol';
import type { CSSProperties, Ref } from 'react';
import type { TaskNotes } from './scopeView';
import type { TreeRow } from './taskTree';

/** The height of a row and the gap between rows, in px of the design (`remPixels`): the virtualized list places its rows by them, so the CSS draws the same. */
const ROW_HEIGHT = 30;
const ROW_GAP = 2;
/** The room above the first row and below the last. */
const LIST_PADDING = 8;

/**
 * From how many rows the list draws only those in view. A shorter list draws them all: it costs little, and every row stays in the DOM for the page's find and the
 * screen's focus. Crossing it (a search that narrows a long list) builds the list again once.
 */
export const VIRTUALIZE_FROM = 60;

/** A virtualized list goes back to drawing every row only below this, so a fold or a live change around `VIRTUALIZE_FROM` does not build the list again each time. */
const DRAW_ALL_BELOW = 40;

/** How many frames `reveal` waits for the list to draw a row it scrolled to. */
const REVEAL_FRAMES = 6;

/** What the screen asks of the list from outside: a row that is not drawn yet (the list draws only the rows in view). */
export interface TaskListHandle {
    /**
     * Scrolls the task's row into view when the list does not draw it, and resolves with its element once it is drawn. Resolves at once for a row that is drawn,
     * and with `null` for a task the list does not have. The focus is the caller's to move.
     */
    reveal: (taskId: TaskId) => Promise<HTMLElement | null>;
}

export interface TaskListProps {
    /** The rows of the tree, in the order they are drawn, with the folded ones' insides left out. */
    rows: readonly TreeRow[];
    statuses: readonly TaskStatus[];
    runsOfTask: ReadonlyMap<TaskId, readonly Run[]>;
    /** What a row says besides its name: the work inside the task and its checklist. */
    notesOf: (task: Task) => TaskNotes;
    /** A press on a row's roll-up chip: show the insides of that task. */
    onOpenScope: (taskId: TaskId) => void;
    /** A press on a row's chevron: fold the insides of the task, or open them. */
    onToggle: (taskId: TaskId) => void;
    /** The task the detail panel shows. The list scrolls to its row when it changes to one out of view. */
    openId: TaskId | null;
    /** The tasks the keyboard selected, for a bulk action. */
    selectedIds: ReadonlySet<TaskId>;
    /** Takes the list's `TaskListHandle`, for the keys that move the cursor to a row out of view. */
    revealRef?: Ref<TaskListHandle>;
}

/** What every row reads and the list's cache of rows does not hold: a change here draws the rows in view again, and only those. */
interface RowContext {
    statusOf: (statusId: string) => TaskStatus | undefined;
    runsOfTask: ReadonlyMap<TaskId, readonly Run[]>;
    notesOf: (task: Task) => TaskNotes;
    onOpenScope: (taskId: TaskId) => void;
    onToggle: (taskId: TaskId) => void;
    /** Some row of the list can fold, so every row keeps the room of a chevron and the titles of a level line up. */
    hasFolds: boolean;
}

const RowContext = createContext<RowContext | null>(null);

const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

/**
 * The tasks of the scope as a tree, one row each, with no column header: the task under its parent, indented, with a chevron to fold what is inside it, its status
 * icon, key and title, the chips of its checklist, the work inside it and its labels, and at the end its assignee and the agents working on it. The metadata at
 * the end gives way first when the list is narrow. Tasks of one parent run by workflow status and then number.
 *
 * Only the rows in view are drawn (and a few past each edge), so a list of thousands scrolls and filters as fast as one of ten. A row that is not drawn is not in
 * the DOM: `revealRef` scrolls one into view for the keys that jump far, and the open task's row is brought into view when it changes.
 *
 * The list only shows the selection: `selectedKeys` mirrors the cursor's, and its own selection changes are ignored, because the screen decides what a click,
 * `X` or Shift+arrow selects. Arrow keys and `J`/`K` are the screen's too; the keys it does not take (type-ahead, Space, `Tab`) are still the list's.
 */
export function TaskList({
    rows,
    statuses,
    runsOfTask,
    notesOf,
    onOpenScope,
    onToggle,
    openId,
    selectedIds,
    revealRef,
}: TaskListProps) {
    const list = useRef<HTMLDivElement>(null);
    const items = useStableRows(rows);
    const hasFolds = rows.some(row => row.hasChildren);
    const virtual = useRef(false);

    virtual.current = virtual.current ? rows.length >= DRAW_ALL_BELOW : rows.length >= VIRTUALIZE_FROM;
    const statusById = useMemo(() => new Map(statuses.map(status => [status.id, status])), [statuses]);
    const runs = useStableRuns(runsOfTask);
    // The screen's handlers are new functions every render; the rows take ones that hold, so a render of the screen does not draw every row again.
    const handlers = useRef({ onOpenScope, onToggle });

    handlers.current = { onOpenScope, onToggle };

    const context = useMemo<RowContext>(
        () => ({
            statusOf: id => statusById.get(id),
            runsOfTask: runs,
            notesOf,
            onOpenScope: taskId => handlers.current.onOpenScope(taskId),
            onToggle: taskId => handlers.current.onToggle(taskId),
            hasFolds,
        }),
        [statusById, runs, notesOf, hasFolds]
    );
    // The rows the reveal reads, as of the last render.
    const drawn = useRef(rows);

    drawn.current = rows;

    const rowElement = (taskId: TaskId) =>
        list.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"]`) ?? null;

    /** Scrolls the list so the row is in view, by where the layout puts it: every row is one height. */
    const scrollTo = (index: number) => {
        const element = list.current;

        if (!element) return;

        const rowHeight = remPixels(ROW_HEIGHT);
        const top = remPixels(LIST_PADDING + index * (ROW_HEIGHT + ROW_GAP));

        if (top < element.scrollTop) element.scrollTop = index === 0 ? 0 : top;
        else if (top + rowHeight > element.scrollTop + element.clientHeight)
            element.scrollTop = top + rowHeight - element.clientHeight;
    };

    useImperativeHandle(
        revealRef,
        () => ({
            reveal: async taskId => {
                const index = drawn.current.findIndex(row => row.task.id === taskId);

                if (index < 0) return null;

                if (rowElement(taskId)) return rowElement(taskId);

                scrollTo(index);

                for (let frame = 0; frame < REVEAL_FRAMES && !rowElement(taskId); frame++) await nextFrame();

                return rowElement(taskId);
            },
        }),
        []
    );

    // The open task changed from elsewhere (a dependency link, a chip in Chats) to a row out of view: the list shows it, as the board shows every card.
    useEffect(() => {
        if (openId === null) return;

        // A row past the edge of the view can be drawn already: the list draws a few beyond it.
        const element = rowElement(openId);

        if (element) {
            element.scrollIntoView({ block: 'nearest' });

            return;
        }

        const index = drawn.current.findIndex(row => row.task.id === openId);

        if (index >= 0) scrollTo(index);
    }, [openId]);

    return (
        <div className={styles.list}>
            <RowContext value={context}>
                <GridList
                    ref={list}
                    aria-label={m.desktop_workspace_tasks()}
                    className={styles.grid}
                    items={items}
                    // The cache of a row holds while its item is the same object; the open task is the one thing outside the item that changes the row itself.
                    dependencies={[openId]}
                    selectionMode="multiple"
                    selectedKeys={selectedIds}
                    virtualized={
                        virtual.current && {
                            rowSize: remPixels(ROW_HEIGHT),
                            gap: remPixels(ROW_GAP),
                            padding: remPixels(LIST_PADDING),
                        }
                    }
                >
                    {row => <TaskRow id={row.task.id} row={row} isOpen={row.task.id === openId} />}
                </GridList>
            </RowContext>
        </div>
    );
}

/** The same agents on the same tasks, in the same states. */
function sameRuns(a: ReadonlyMap<TaskId, readonly Run[]>, b: ReadonlyMap<TaskId, readonly Run[]>): boolean {
    if (a.size !== b.size) return false;

    for (const [taskId, runs] of a) {
        const other = b.get(taskId);

        if (
            !other ||
            other.length !== runs.length ||
            runs.some((run, index) => run.id !== other[index].id || run.status !== other[index].status)
        )
            return false;
    }

    return true;
}

/** The runs by task as the map it was while they read the same: the screen builds the map again on every render, and the rows would all draw again with it. */
function useStableRuns(runsOfTask: ReadonlyMap<TaskId, readonly Run[]>): ReadonlyMap<TaskId, readonly Run[]> {
    const last = useRef(runsOfTask);

    if (last.current !== runsOfTask && !sameRuns(last.current, runsOfTask)) last.current = runsOfTask;

    return last.current;
}

/**
 * The rows with each one that reads as before (the same task, depth and fold) kept as the object it was. The list keeps what it built for a row while the row is
 * the same object, so a key typed in the search builds only the rows that changed, not the thousand that did not.
 */
function useStableRows(rows: readonly TreeRow[]): readonly TreeRow[] {
    const previous = useRef(new Map<TaskId, TreeRow>());
    const last = useRef<readonly TreeRow[]>([]);

    return useMemo(() => {
        const known = previous.current;
        const next = new Map<TaskId, TreeRow>();
        const stable = rows.map(row => {
            const old = known.get(row.task.id);
            const kept =
                old &&
                old.task === row.task &&
                old.depth === row.depth &&
                old.hasChildren === row.hasChildren &&
                old.collapsed === row.collapsed
                    ? old
                    : row;

            next.set(row.task.id, kept);

            return kept;
        });

        previous.current = next;

        // The same rows in the same order (a search that still matches what it matched) are the same list, and the list has nothing to build.
        if (stable.length === last.current.length && stable.every((row, index) => row === last.current[index]))
            return last.current;

        last.current = stable;

        return stable;
    }, [rows]);
}

/** One row of the tree. The screen reads its clicks and keys from `data-task-id`. `id` is the task's: the list keys its rows by the id on the element. */
function TaskRow({ row, isOpen }: { id: TaskId; row: TreeRow; isOpen: boolean }) {
    const { task, depth } = row;

    return (
        <GridListItem
            id={task.id}
            className={styles.row}
            textValue={`${task.key} ${task.title}`}
            scrollActive={false}
            data-task-id={task.id}
            data-open={isOpen || undefined}
            data-depth={depth}
            style={{ '--depth': depth } as CSSProperties}
        >
            <TaskRowContent row={row} />
        </GridListItem>
    );
}

/** The inside of a row: drawn only for the rows in view, and again when what the rows read changes. */
const TaskRowContent = memo(function TaskRowContent({ row }: { row: TreeRow }) {
    const context = use(RowContext);

    if (!context) return null;

    const { task, depth, hasChildren, collapsed } = row;
    const { statusOf, runsOfTask, notesOf, onOpenScope, onToggle, hasFolds } = context;
    const { rollUp, checklist } = notesOf(task);
    const status = statusOf(task.statusId);
    const executors = activeExecutors(runsOfTask.get(task.id));

    return (
        <span className={styles.line}>
            {/* A row carries no level (React Aria passes no `aria-level` through), so a screen reader is told it here, as the first words of the row. */}
            <span className={styles.level} data-level="">
                {m.desktop_task_level({ level: depth + 1 })}
            </span>
            {/* A row with nothing inside leaves the room, so the titles of one level line up, and a press there is a press on the row. The keys fold from the keyboard, so the button is for the pointer. */}
            {hasFolds && (
                <span className={styles.fold} data-fold="">
                    {/* A press on a control of the row belongs to the control: left to bubble, it would also select the row and undo what the control did. */}
                    {hasChildren && (
                        <RowControls data-task-control="">
                            <FoldButton
                                size="xxs"
                                excludeFromTabOrder
                                isExpanded={!collapsed}
                                label={`${collapsed ? m.desktop_conversation_expand() : m.desktop_conversation_collapse()} ${task.key}`}
                                onToggle={() => onToggle(task.id)}
                            />
                        </RowControls>
                    )}
                </span>
            )}
            <span
                className={styles.status}
                role="img"
                aria-label={m.desktop_task_status_value({ status: status?.name ?? m.desktop_conversation_unknown() })}
                title={status?.name ?? m.desktop_workspace_unknown_status_text()}
                data-status-id={task.statusId}
            >
                {status && <StatusIcon category={status.category} />}
            </span>
            <PriorityMark priority={task.priority} />
            <span className={styles.key}>{task.key}</span>
            <span className={styles.title} data-task-title="">
                {task.title}
            </span>
            {(checklist || rollUp) && (
                <span className={styles.progress}>
                    {checklist && <ChecklistChip checklist={checklist} />}
                    {rollUp && <RollUpChip rollUp={rollUp} taskKey={task.key} onPress={() => onOpenScope(task.id)} />}
                </span>
            )}
            <TaskLabelChips task={task} className={styles.labels} />
            <span className={styles.spacer} />
            <span className={styles.assignee}>
                <TaskAssigneeChip task={task} />
            </span>
            {executors.length > 0 && (
                <RowControls className={styles.agents} data-task-control="">
                    {executors.map(run => (
                        <AgentChip key={run.id} run={run} />
                    ))}
                </RowControls>
            )}
        </span>
    );
});
