import { PanelEmptyRow } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import {
    type DragEvent,
    type Ref,
    useCallback,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';

import { ArchiveDropTarget } from './ArchiveDropTarget';
import styles from './Board.module.css';
import { StatusPill } from './status';
import { TaskCard } from './TaskCard';
import { DRAG_TYPE, useEndStuckDrag } from './taskDrag';
import { activeExecutors } from './taskView';

import type { Run, Task, TaskId, TaskStatus } from '@clowdy/protocol';
import type { TaskNotes } from './scopeView';
import type { TaskListHandle } from './TaskList';

/**
 * From how many cards a column draws only those near the viewport. Shorter columns draw every card in the DOM.
 */
export const VIRTUALIZE_FROM = 60;

/** A virtualized column goes back to drawing every card only below this, avoiding mode thrash around `VIRTUALIZE_FROM`. */
const DRAW_ALL_BELOW = 40;

/** Estimated card height in px before `ResizeObserver` measures the mounted card (matches `TaskCard` `5.5rem`). */
const DEFAULT_CARD_HEIGHT = 88;
const CARD_GAP = 8;
const CARD_PADDING = 8;
const OVERSCAN = 8;
const FALLBACK_VIEWPORT_HEIGHT = 800;
const REVEAL_FRAMES = 6;
const HEIGHT_EPSILON = 0.5;

const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
const accepts = (event: DragEvent) => event.dataTransfer.types.includes(DRAG_TYPE);

interface ColumnHandle {
    scrollToIndex: (index: number) => void;
}

export interface BoardColumn {
    status: TaskStatus;
    tasks: Task[];
}

export interface BoardProps {
    columns: BoardColumn[];
    runsOfTask: ReadonlyMap<TaskId, readonly Run[]>;
    /** What a card says besides its name: the work inside the task, its checklist, the task it is inside. */
    notesOf: (task: Task) => TaskNotes;
    /** A press on a card's roll-up chip: show the insides of that task. */
    onOpenScope: (taskId: TaskId) => void;
    /** The task the detail panel shows. */
    openId: TaskId | null;
    /** The tasks the keyboard selected, for a bulk action. */
    selectedIds: ReadonlySet<TaskId>;
    /** A card was dropped on a column. Called also when the card is already there. */
    onMove: (taskId: TaskId, statusId: string) => void;
    /** A card was dropped on the Archive target, which is there only while a card is dragged. */
    onArchive?: (taskId: TaskId) => void;
    /** Takes the board's `TaskListHandle`, for keyboard navigation jumping to a card outside a virtualized column's window. */
    revealRef?: Ref<TaskListHandle>;
}

/** Computes the `[start, end)` slice of cards to mount for a virtualized column's current scroll position and viewport. */
function visibleRange(
    offsets: Float64Array,
    heights: Float64Array,
    scrollTop: number,
    viewportHeight: number,
    paddingTop: number
): { start: number; end: number } {
    const count = offsets.length;

    if (count === 0) return { start: 0, end: 0 };

    const totalHeight = offsets[count - 1] + heights[count - 1];
    const maxScroll = Math.max(0, totalHeight + paddingTop * 2 - viewportHeight);
    const clampedScroll = Math.max(0, Math.min(scrollTop, maxScroll));
    const viewTop = Math.max(0, clampedScroll - paddingTop);
    const viewBottom = viewTop + viewportHeight;

    let lo = 0;
    let hi = count - 1;

    while (lo < hi) {
        const mid = (lo + hi) >>> 1;

        if (offsets[mid] + heights[mid] <= viewTop) lo = mid + 1;
        else hi = mid;
    }

    const firstVisible = lo;

    lo = firstVisible;
    hi = count - 1;

    while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;

        if (offsets[mid] < viewBottom) lo = mid;
        else hi = mid - 1;
    }

    const lastVisible = lo;

    return {
        start: Math.max(0, firstVisible - OVERSCAN),
        end: Math.min(count, lastVisible + 1 + OVERSCAN),
    };
}

interface BoardColumnViewProps {
    status: TaskStatus;
    tasks: Task[];
    runsOfTask: ReadonlyMap<TaskId, readonly Run[]>;
    notesOf: (task: Task) => TaskNotes;
    onOpenScope: (taskId: TaskId) => void;
    openId: TaskId | null;
    selectedIds: ReadonlySet<TaskId>;
    dragging: TaskId | null;
    isDropTarget: boolean;
    onDragOver: (event: DragEvent<HTMLElement>, statusId: string) => void;
    onDragLeave: (event: DragEvent<HTMLElement>) => void;
    onDrop: (event: DragEvent<HTMLElement>, statusId: string) => void;
    onCardDragStart: (event: DragEvent<HTMLElement>, taskId: TaskId) => void;
    onCardDragEnd: () => void;
    registerColumn: (statusId: string, handle: ColumnHandle | null) => void;
}

function BoardColumnView({
    status,
    tasks,
    runsOfTask,
    notesOf,
    onOpenScope,
    openId,
    selectedIds,
    dragging,
    isDropTarget,
    onDragOver,
    onDragLeave,
    onDrop,
    onCardDragStart,
    onCardDragEnd,
    registerColumn,
}: BoardColumnViewProps) {
    const virtualRef = useRef(false);

    virtualRef.current = virtualRef.current ? tasks.length >= DRAW_ALL_BELOW : tasks.length >= VIRTUALIZE_FROM;

    const virtual = virtualRef.current;
    const cardsRef = useRef<HTMLDivElement>(null);
    const spaceRef = useRef<HTMLDivElement>(null);
    const heightsRef = useRef(new Map<TaskId, number>());
    const gapRef = useRef(CARD_GAP);
    const paddingTopRef = useRef(CARD_PADDING);
    const itemObserverRef = useRef<ResizeObserver | null>(null);
    const observedNodesRef = useRef(new Set<HTMLElement>());
    const [measureTick, setMeasureTick] = useState(0);
    const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT_HEIGHT);
    const [scrollTop, setScrollTop] = useState(0);

    const recordHeight = useCallback((element: HTMLElement, measured: number): boolean => {
        const taskId = element.dataset.virtualTaskId;

        if (!taskId || !(measured > 0)) return false;

        const previous = heightsRef.current.get(taskId) ?? DEFAULT_CARD_HEIGHT;

        heightsRef.current.set(taskId, measured);

        return Math.abs(previous - measured) >= HEIGHT_EPSILON;
    }, []);

    const layout = useMemo(() => {
        if (!virtual) return null;

        const count = tasks.length;
        const offsets = new Float64Array(count);
        const heights = new Float64Array(count);
        const measured = heightsRef.current;
        const gap = gapRef.current;
        let y = 0;

        for (let i = 0; i < count; i++) {
            const height = measured.get(tasks[i].id) ?? DEFAULT_CARD_HEIGHT;

            offsets[i] = y;
            heights[i] = height;
            y += height + gap;
        }

        return { offsets, heights, totalHeight: count === 0 ? 0 : y - gap };
    }, [virtual, tasks, measureTick]);

    const layoutRef = useRef(layout);

    layoutRef.current = layout;

    const range = useMemo(() => {
        if (!virtual || !layout) return { start: 0, end: tasks.length };

        return visibleRange(layout.offsets, layout.heights, scrollTop, viewportHeight, paddingTopRef.current);
    }, [virtual, layout, tasks.length, scrollTop, viewportHeight]);

    const rangeRef = useRef(range);

    rangeRef.current = range;

    useLayoutEffect(() => {
        const element = cardsRef.current;

        if (!virtual || !element || !layout) return;

        const maxScroll = Math.max(0, layout.totalHeight + paddingTopRef.current * 2 - viewportHeight);

        if (scrollTop > maxScroll) {
            const clamped = Math.min(element.scrollTop, maxScroll);

            if (element.scrollTop > maxScroll) element.scrollTop = clamped;

            setScrollTop(clamped);
        }
    }, [virtual, layout, viewportHeight, scrollTop]);

    // Track the column viewport size and CSS spacing tokens while virtualized.
    useLayoutEffect(() => {
        const element = cardsRef.current;

        if (!virtual || !element) {
            setScrollTop(0);

            return;
        }

        const style = getComputedStyle(element);
        const parsedGap = Number.parseFloat(style.rowGap);
        const parsedPadding = Number.parseFloat(style.paddingTop);
        let spacingChanged = false;

        if (Number.isFinite(parsedGap) && parsedGap > 0 && Math.abs(gapRef.current - parsedGap) >= HEIGHT_EPSILON) {
            gapRef.current = parsedGap;
            spacingChanged = true;
        }

        if (Number.isFinite(parsedPadding) && parsedPadding >= 0) paddingTopRef.current = parsedPadding;

        if (spacingChanged) setMeasureTick(tick => tick + 1);

        setScrollTop(element.scrollTop);

        const updateViewport = () => {
            const nextHeight = element.clientHeight || FALLBACK_VIEWPORT_HEIGHT;

            setViewportHeight(prev => (Math.abs(prev - nextHeight) >= 1 ? nextHeight : prev));
        };

        updateViewport();

        if (typeof ResizeObserver === 'undefined') return;

        const observer = new ResizeObserver(updateViewport);

        observer.observe(element);

        return () => observer.disconnect();
    }, [virtual]);

    // Single shared ResizeObserver per column for mounted virtualized cards.
    useLayoutEffect(() => {
        if (!virtual || typeof ResizeObserver === 'undefined') return;

        const observer = new ResizeObserver(entries => {
            let changed = false;

            for (const entry of entries) {
                const target = entry.target;

                if (!(target instanceof HTMLElement)) continue;

                const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;

                if (recordHeight(target, height)) changed = true;
            }

            if (changed) setMeasureTick(tick => tick + 1);
        });

        itemObserverRef.current = observer;

        return () => {
            observer.disconnect();
            itemObserverRef.current = null;
            observedNodesRef.current.clear();
        };
    }, [virtual, recordHeight]);

    // Synchronously measure newly mounted cards before paint and sync them with the column's ResizeObserver.
    useLayoutEffect(() => {
        const space = spaceRef.current;

        if (!virtual || !space) return;

        let changed = false;
        const currentNodes = new Set<HTMLElement>();

        for (const child of space.children) {
            if (!(child instanceof HTMLElement) || !child.dataset.virtualTaskId) continue;

            currentNodes.add(child);

            const height = child.getBoundingClientRect().height;

            if (recordHeight(child, height)) changed = true;
        }

        const observer = itemObserverRef.current;

        if (observer) {
            for (const node of observedNodesRef.current) {
                if (!currentNodes.has(node)) {
                    observer.unobserve(node);
                    observedNodesRef.current.delete(node);
                }
            }

            for (const node of currentNodes) {
                if (!observedNodesRef.current.has(node)) {
                    observer.observe(node);
                    observedNodesRef.current.add(node);
                }
            }
        }

        if (changed) setMeasureTick(tick => tick + 1);
    });

    // Drop height entries for tasks no longer in this column once the cache grows well past the column's size.
    useEffect(() => {
        const map = heightsRef.current;

        if (map.size <= tasks.length * 2 + 128) return;

        const active = new Set(tasks.map(task => task.id));

        for (const id of map.keys()) if (!active.has(id)) map.delete(id);
    }, [tasks]);

    const scrollToIndex = useCallback((index: number) => {
        const element = cardsRef.current;
        const current = layoutRef.current;

        if (!element || !current || index < 0 || index >= current.offsets.length) return;

        const paddingTop = paddingTopRef.current;
        const cardTop = paddingTop + current.offsets[index];
        const cardHeight = current.heights[index];
        const cardBottom = cardTop + cardHeight;
        const vh = element.clientHeight || FALLBACK_VIEWPORT_HEIGHT;
        let nextScrollTop = element.scrollTop;

        if (cardTop < nextScrollTop) nextScrollTop = index === 0 ? 0 : cardTop;
        else if (cardBottom + paddingTop > nextScrollTop + vh)
            nextScrollTop = Math.max(0, cardBottom + paddingTop - vh);
        else nextScrollTop = Math.max(0, cardTop - Math.max(0, (vh - cardHeight) / 2));

        element.scrollTop = nextScrollTop;
        setScrollTop(nextScrollTop);
    }, []);

    useEffect(() => {
        registerColumn(status.id, { scrollToIndex });

        return () => registerColumn(status.id, null);
    }, [registerColumn, status.id, scrollToIndex]);

    const handleScroll = () => {
        const element = cardsRef.current;

        if (!element || !virtual || !layout) return;

        const nextTop = element.scrollTop;
        const maxScroll = Math.max(0, layout.totalHeight + paddingTopRef.current * 2 - viewportHeight);
        const nextRange = visibleRange(layout.offsets, layout.heights, nextTop, viewportHeight, paddingTopRef.current);

        if (
            nextRange.start !== rangeRef.current.start ||
            nextRange.end !== rangeRef.current.end ||
            scrollTop > maxScroll
        )
            setScrollTop(nextTop);
    };

    const renderCard = (task: Task) => (
        <TaskCard
            key={task.id}
            task={task}
            executors={activeExecutors(runsOfTask.get(task.id))}
            notes={notesOf(task)}
            onOpenScope={onOpenScope}
            isSelected={selectedIds.has(task.id)}
            isOpen={task.id === openId}
            isDragging={task.id === dragging}
            onDragStart={onCardDragStart}
            onDragEnd={onCardDragEnd}
        />
    );

    const virtualIndices = useMemo(() => {
        if (!virtual || !layout) return null;

        const indices: number[] = [];
        const dragIndex = dragging !== null ? tasks.findIndex(task => task.id === dragging) : -1;

        if (dragIndex >= 0 && dragIndex < range.start) indices.push(dragIndex);

        for (let i = range.start; i < range.end; i++) indices.push(i);

        if (dragIndex >= range.end) indices.push(dragIndex);

        return indices;
    }, [virtual, layout, tasks, range.start, range.end, dragging]);

    return (
        <section
            className={styles.column}
            aria-label={status.name}
            onDragOver={event => onDragOver(event, status.id)}
            onDragLeave={onDragLeave}
            onDrop={event => onDrop(event, status.id)}
        >
            <div className={styles.head}>
                <StatusPill status={status} count={tasks.length} />
            </div>
            <div
                ref={cardsRef}
                className={styles.cards}
                data-drop={isDropTarget || undefined}
                data-virtualized={virtual || undefined}
                onScroll={virtual ? handleScroll : undefined}
            >
                {virtual && layout && virtualIndices ? (
                    <div ref={spaceRef} className={styles.virtualSpace} style={{ height: layout.totalHeight }}>
                        {virtualIndices.map(index => {
                            const task = tasks[index];

                            return (
                                <div
                                    key={task.id}
                                    className={styles.virtualItem}
                                    data-virtual-task-id={task.id}
                                    style={{ top: layout.offsets[index] }}
                                >
                                    {renderCard(task)}
                                </div>
                            );
                        })}
                    </div>
                ) : (
                    <>
                        {tasks.map(renderCard)}
                        {tasks.length === 0 && <PanelEmptyRow>{m.desktop_workspace_no_tasks()}</PanelEmptyRow>}
                    </>
                )}
            </div>
        </section>
    );
}

/**
 * The board: a column per status, cards in them: the tasks of one level, or every task of the scope when the sub-tasks are shown. A card dropped on another column
 * changes the task's status, in both. While a card is dragged an Archive strip floats along the bottom edge, and a card dropped on it is archived.
 * Columns with `VIRTUALIZE_FROM` or more cards draw only the cards near the viewport, while keeping any dragged card mounted and revealing off-screen cards on demand.
 * The screen handles clicks and keys.
 */
export function Board({
    columns,
    runsOfTask,
    notesOf,
    onOpenScope,
    openId,
    selectedIds,
    onMove,
    onArchive,
    revealRef,
}: BoardProps) {
    const boardRef = useRef<HTMLDivElement>(null);
    const columnsRef = useRef(columns);

    columnsRef.current = columns;

    const columnHandles = useRef(new Map<string, ColumnHandle>());
    const [dragging, setDragging] = useState<TaskId | null>(null);
    const [over, setOver] = useState<string | null>(null);
    // The screen's handler is a new function every render; the cards take one that holds, so a card that did not change is not drawn again.
    const openScope = useRef(onOpenScope);

    openScope.current = onOpenScope;

    const onCardOpenScope = useCallback((taskId: TaskId) => openScope.current(taskId), []);
    const onCardDragStart = useCallback((event: DragEvent<HTMLElement>, taskId: TaskId) => {
        event.dataTransfer.setData(DRAG_TYPE, taskId);
        event.dataTransfer.effectAllowed = 'move';
        setDragging(taskId);
    }, []);
    const endDrag = useCallback(() => {
        setDragging(null);
        setOver(null);
    }, []);

    // A card rebuilt mid-drag never sends its `dragend`, and the Archive strip would stay up.
    useEndStuckDrag(dragging !== null, endDrag);

    const registerColumn = useCallback((statusId: string, handle: ColumnHandle | null) => {
        if (handle) columnHandles.current.set(statusId, handle);
        else columnHandles.current.delete(statusId);
    }, []);

    const cardElement = useCallback(
        (taskId: TaskId) =>
            boardRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"]`) ?? null,
        []
    );

    const revealCard = useCallback(
        async (taskId: TaskId): Promise<HTMLElement | null> => {
            const existing = cardElement(taskId);

            if (existing) return existing;

            let targetStatusId: string | null = null;
            let targetIndex = -1;

            for (const column of columnsRef.current) {
                const index = column.tasks.findIndex(task => task.id === taskId);

                if (index >= 0) {
                    targetStatusId = column.status.id;
                    targetIndex = index;
                    break;
                }
            }

            if (targetStatusId === null || targetIndex < 0) return null;

            columnHandles.current.get(targetStatusId)?.scrollToIndex(targetIndex);

            for (let frame = 0; frame < REVEAL_FRAMES && !cardElement(taskId); frame++) await nextFrame();

            return cardElement(taskId);
        },
        [cardElement]
    );

    useImperativeHandle(revealRef, () => ({ reveal: revealCard }), [revealCard]);

    // The open task changed from elsewhere (a dependency link, a chip in Chats) to a card out of view: scroll its column to show it.
    useEffect(() => {
        if (openId === null) return;

        const element = cardElement(openId);

        if (element) {
            element.scrollIntoView({ block: 'nearest', inline: 'nearest' });

            return;
        }

        let cancelled = false;

        void revealCard(openId).then(revealed => {
            if (!cancelled) revealed?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });

        return () => {
            cancelled = true;
        };
    }, [openId, cardElement, revealCard]);

    const onColumnDragOver = useCallback((event: DragEvent<HTMLElement>, statusId: string) => {
        if (!accepts(event)) return;

        event.preventDefault();
        event.dataTransfer.dropEffect = 'move';
        setOver(statusId);
    }, []);
    const onColumnDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setOver(null);
    }, []);
    const onColumnDrop = useCallback(
        (event: DragEvent<HTMLElement>, statusId: string) => {
            if (!accepts(event)) return;

            event.preventDefault();

            const taskId = event.dataTransfer.getData(DRAG_TYPE);

            endDrag();

            if (taskId) onMove(taskId, statusId);
        },
        [endDrag, onMove]
    );

    return (
        <div className={styles.root}>
            <div ref={boardRef} className={styles.board}>
                {columns.map(({ status, tasks }) => (
                    <BoardColumnView
                        key={status.id}
                        status={status}
                        tasks={tasks}
                        runsOfTask={runsOfTask}
                        notesOf={notesOf}
                        onOpenScope={onCardOpenScope}
                        openId={openId}
                        selectedIds={selectedIds}
                        dragging={dragging}
                        isDropTarget={over === status.id && dragging !== null}
                        onDragOver={onColumnDragOver}
                        onDragLeave={onColumnDragLeave}
                        onDrop={onColumnDrop}
                        onCardDragStart={onCardDragStart}
                        onCardDragEnd={endDrag}
                        registerColumn={registerColumn}
                    />
                ))}
            </div>

            {dragging !== null && onArchive && (
                <ArchiveDropTarget
                    onDropTask={taskId => {
                        endDrag();
                        onArchive?.(taskId);
                    }}
                />
            )}
        </div>
    );
}
