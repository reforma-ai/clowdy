import { Button } from '@clowdy/components/Button';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight, Circle } from '@clowdy/icons/14';
import { Minus, Plus } from '@clowdy/icons/16';
import { remPixels } from '@clowdy/lib/css-units';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { titleWhenCut } from '../../shared/titleWhenCut';
import { CiStateIcon, Duration, STATE_WORDS } from './CiJobs';
import { durationOf, finishedJobs } from './ciRun';
import { layoutGraph } from './graphLayout';
import styles from './WorkflowGraph.module.css';
import { type CiGroup, jobsOfNode, stateOfNode } from './workflowGroups';

import type { CiGraphNode } from '@clowdy/protocol';
import type { PointerEvent, ReactNode } from 'react';

/** Below this the names are hard to read, where one px of the design is one of the page, so a graph that opens smaller scrolls instead. */
const MIN_READABLE = 0.8;
const MIN_ZOOM = 0.3;
const MAX_ZOOM = 2;
const ZOOM_STEP = 1.25;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function NodeNote({ node, group }: { node: CiGraphNode; group: CiGroup }) {
    const jobs = jobsOfNode(node, group);
    const state = stateOfNode(node, group);
    const [only] = jobs;

    if (jobs.length > 1) return m.desktop_ci_jobs_done({ done: finishedJobs({ jobs }), total: jobs.length });
    if (only && durationOf(only, Date.now()) !== undefined) return <Duration of={only} />;

    return state ? STATE_WORDS[state]() : m.desktop_ci_not_reported();
}

/** The jobs of one level as a picture to scroll, drag and zoom, with its controls over it. */
export function WorkflowGraph({
    group,
    nodes,
    label,
    viewKey,
    selected,
    vertical = false,
    onPress,
    heading,
    actions,
}: {
    group: CiGroup;
    nodes: readonly CiGraphNode[];
    label: string;
    /** Names what is drawn: another graph starts at its own zoom. */
    viewKey: string;
    selected: string | undefined;
    /** From top to bottom, for a tall screen. */
    vertical?: boolean;
    onPress: (node: CiGraphNode) => void;
    heading: ReactNode;
    actions?: ReactNode;
}) {
    const viewport = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });
    const [zoomed, setZoomed] = useState<{ viewKey: string; scale: number }>();
    /** The point of the picture to keep in place while the scale changes. */
    const anchor = useRef<{ x: number; y: number; left: number; top: number }>(undefined);
    /** The pressed node is gone from the next graph, which takes the focus then. */
    const takesFocus = useRef(false);
    const unit = remPixels(1);
    const structure = JSON.stringify(nodes.map(({ id, needs }) => [id, needs]));
    // A reading every few seconds gives new objects for the same graph.
    const layout = useMemo(() => layoutGraph(nodes, { unit, vertical }), [structure, unit, vertical]);
    const current = new Map(nodes.map(node => [node.id, node]));
    const fitted = size.width > 0 ? clamp(size.width / layout.width, Math.min(1, MIN_READABLE / unit), 1) : 1;
    const scale = zoomed?.viewKey === viewKey ? zoomed.scale : fitted;

    useLayoutEffect(() => {
        const element = viewport.current;
        if (!element) return;
        const measure = () => setSize({ width: element.clientWidth, height: element.clientHeight });
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(element);

        return () => observer.disconnect();
    }, []);

    const zoomTo = (wanted: number, point?: { left: number; top: number }) => {
        const element = viewport.current;
        if (!element) return;
        const next = clamp(wanted, MIN_ZOOM, MAX_ZOOM);
        const { left, top } = point ?? { left: element.clientWidth / 2, top: element.clientHeight / 2 };

        anchor.current = { x: (element.scrollLeft + left) / scale, y: (element.scrollTop + top) / scale, left, top };
        setZoomed({ viewKey, scale: next });
    };
    const fit = () => zoomTo(Math.min(1, size.width / layout.width, size.height / layout.height));

    useLayoutEffect(() => {
        const element = viewport.current;
        const point = anchor.current;
        anchor.current = undefined;
        if (!element || !point) return;
        element.scrollLeft = point.x * scale - point.left;
        element.scrollTop = point.y * scale - point.top;
    }, [scale]);

    const showSelected = useEffectEvent(() => {
        const element = viewport.current;
        const box = layout.nodes.find(({ node }) => node.id === selected);
        if (!element) return;
        if (!box) {
            element.scrollLeft = 0;
            element.scrollTop = 0;
            return;
        }
        const inset = 12 * unit;
        const within = (offset: number, start: number, length: number, room: number) =>
            clamp(offset, (start + length) * scale + inset - room, Math.max(0, start * scale - inset));

        element.scrollLeft = within(element.scrollLeft, box.x, box.width, element.clientWidth);
        element.scrollTop = within(element.scrollTop, box.y, box.height, element.clientHeight);
    });
    const measured = size.width > 0;
    useEffect(() => showSelected(), [viewKey, selected, measured]);

    useEffect(() => {
        if (takesFocus.current) viewport.current?.focus({ preventScroll: true });
        takesFocus.current = false;
    }, [viewKey]);

    const onWheel = useEffectEvent((event: WheelEvent) => {
        // A pinch on a trackpad comes as a wheel with Ctrl. Any other wheel scrolls.
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        const box = viewport.current!.getBoundingClientRect();
        zoomTo(scale * Math.exp(clamp(-event.deltaY, -50, 50) * 0.01), {
            left: event.clientX - box.left,
            top: event.clientY - box.top,
        });
    });
    const pinch = useRef<{ distance: number; scale: number }>(undefined);
    const onTouch = useEffectEvent((event: TouchEvent) => {
        const [first, second] = event.touches;
        if (!first || !second) {
            pinch.current = undefined;
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        const distance = Math.hypot(first.clientX - second.clientX, first.clientY - second.clientY);
        const box = viewport.current!.getBoundingClientRect();

        pinch.current ??= { distance, scale };
        zoomTo((pinch.current.scale * distance) / Math.max(1, pinch.current.distance), {
            left: (first.clientX + second.clientX) / 2 - box.left,
            top: (first.clientY + second.clientY) / 2 - box.top,
        });
    });

    useEffect(() => {
        const element = viewport.current;
        if (!element) return;
        const wheel = (event: WheelEvent) => onWheel(event);
        const touch = (event: TouchEvent) => onTouch(event);
        const touches = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const;
        element.addEventListener('wheel', wheel, { passive: false });
        for (const type of touches) element.addEventListener(type, touch, { passive: false });

        return () => {
            element.removeEventListener('wheel', wheel);
            for (const type of touches) element.removeEventListener(type, touch);
        };
    }, []);

    /** A mouse drags the picture by its empty room. A finger scrolls it by itself. */
    const drag = (event: PointerEvent<HTMLDivElement>) => {
        const element = viewport.current;
        if (!element || event.pointerType !== 'mouse' || event.button !== 0) return;
        if ((event.target as Element).closest('button')) return;
        const plane = event.currentTarget;
        const from = { x: event.clientX, y: event.clientY, left: element.scrollLeft, top: element.scrollTop };
        const move = (next: globalThis.PointerEvent) => {
            element.scrollLeft = from.left - (next.clientX - from.x);
            element.scrollTop = from.top - (next.clientY - from.y);
        };
        const end = () => {
            delete plane.dataset.dragging;
            plane.removeEventListener('pointermove', move);
            plane.removeEventListener('pointerup', end);
            plane.removeEventListener('pointercancel', end);
        };
        plane.setPointerCapture(event.pointerId);
        plane.dataset.dragging = 'true';
        plane.addEventListener('pointermove', move);
        plane.addEventListener('pointerup', end);
        plane.addEventListener('pointercancel', end);
    };

    return (
        <div className={styles.graph}>
            <div className={styles.toolbar}>
                <div className={styles.heading}>{heading}</div>
                <div className={styles.controls}>
                    <ZoomButton
                        label={m.desktop_ci_zoom_out()}
                        isDisabled={scale <= MIN_ZOOM}
                        onPress={() => zoomTo(scale / ZOOM_STEP)}
                    >
                        <Minus size={14} />
                    </ZoomButton>
                    <Button
                        size="xs"
                        variant="filling"
                        color="secondary"
                        tooltip={m.desktop_ci_zoom_fit()}
                        aria-label={m.desktop_ci_zoom_fit()}
                        onPress={fit}
                    >
                        {m.desktop_ci_fit()}
                    </Button>
                    <ZoomButton
                        label={m.desktop_ci_zoom_in()}
                        isDisabled={scale >= MAX_ZOOM}
                        onPress={() => zoomTo(scale * ZOOM_STEP)}
                    >
                        <Plus size={14} />
                    </ZoomButton>
                    {actions}
                </div>
            </div>
            <Scrollable
                className={styles.plate}
                containerClass={styles.viewport}
                contentClass={styles.content}
                containerRef={viewport}
                horizontal
                role="group"
                aria-label={label}
                // The room stays while the picture is zoomed in it.
                style={{ height: layout.height * fitted }}
            >
                <div
                    className={styles.plane}
                    style={{ width: layout.width * scale, height: layout.height * scale }}
                    onPointerDown={drag}
                >
                    <div
                        className={styles.picture}
                        style={{ width: layout.width, height: layout.height, transform: `scale(${scale})` }}
                    >
                        <svg width={layout.width} height={layout.height} className={styles.edges} aria-hidden="true">
                            {layout.edges.map(edge => (
                                <path
                                    key={edge.key}
                                    d={edge.path}
                                    data-active={
                                        (selected !== undefined && (edge.from === selected || edge.to.has(selected))) ||
                                        undefined
                                    }
                                />
                            ))}
                        </svg>
                        {layout.nodes.map(({ node: { id }, x, y, width, height }) => {
                            const node = current.get(id)!;
                            const state = stateOfNode(node, group);
                            const opens = Boolean(node.children?.length);
                            const needs = node.needs.flatMap(need => current.get(need)?.name ?? []);

                            return (
                                <button
                                    key={id}
                                    type="button"
                                    className={styles.node}
                                    style={{ left: x, top: y, width, height }}
                                    data-node={id}
                                    data-state={state}
                                    data-selected={id === selected || undefined}
                                    aria-pressed={opens ? undefined : id === selected}
                                    aria-current={(opens && id === selected) || undefined}
                                    aria-label={[
                                        node.name,
                                        state ? STATE_WORDS[state]() : m.desktop_ci_not_reported(),
                                        ...(needs.length > 0
                                            ? [m.desktop_ci_after_jobs({ jobs: needs.join(', ') })]
                                            : []),
                                    ].join(', ')}
                                    onClick={() => {
                                        takesFocus.current = opens;
                                        onPress(node);
                                    }}
                                >
                                    {state ? (
                                        <CiStateIcon state={state} decorative />
                                    ) : (
                                        <Circle className={styles.unknown} />
                                    )}
                                    <span className={styles.words}>
                                        <Text variant="xs" truncate onPointerEnter={titleWhenCut(node.name)}>
                                            {node.name}
                                        </Text>
                                        <Text variant="xs" color="secondary" truncate>
                                            <NodeNote node={node} group={group} />
                                        </Text>
                                    </span>
                                    {opens && <ChevronRight className={styles.opens} />}
                                </button>
                            );
                        })}
                    </div>
                </div>
            </Scrollable>
        </div>
    );
}

function ZoomButton({
    label,
    isDisabled,
    onPress,
    children,
}: {
    label: string;
    isDisabled?: boolean;
    onPress: () => void;
    children: ReactNode;
}) {
    return (
        <Button
            size="xs"
            variant="filling"
            color="secondary"
            iconOnly
            tooltip={label}
            aria-label={label}
            isDisabled={isDisabled}
            onPress={onPress}
        >
            {children}
        </Button>
    );
}
