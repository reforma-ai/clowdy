import { Breadcrumb } from '@clowdy/components/Breadcrumb';
import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, ListBoxItem } from '@clowdy/components/List';
import { Dialog } from '@clowdy/components/Modal';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Workflow } from '@clowdy/icons/14';
import { Expand } from '@clowdy/icons/16';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { remPixels } from '@clowdy/lib/css-units';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';

import { CiFailure, CiLinkButton, CiStateIcon, JobRows, STATE_WORDS } from './CiJobs';
import { orderedJobs } from './ciRun';
import { rememberWorkflowView, type WorkflowView, workflowViewOf } from './ciRunMemory';
import { WorkflowGraph } from './WorkflowGraph';
import styles from './WorkflowRuns.module.css';
import {
    type CiGroup,
    findJob,
    graphLevel,
    jobsOfNode,
    jobsToShow,
    mostUrgent,
    nodeToShow,
    stateOfNode,
} from './workflowGroups';

import type { CiGraphNode, CiRun } from '@clowdy/protocol';

/** A card at least this wide, in px of the design, has the workflows and the graph side by side. */
const WIDE = 600;

/** What the person looks at, in the list and in the graph alike. */
export function useWorkflowView(run: CiRun, groups: readonly CiGroup[]) {
    const [view, setView] = useState(() => workflowViewOf(run.url));
    // What they did not choose follows the run: a failure comes to the front.
    const group =
        groups.find(({ id }) => id === view.workflow) ??
        mostUrgent(
            groups,
            each => each.state,
            each => each.jobs
        );
    const mine = group && view.workflow === group.id;

    return {
        group,
        path: mine ? view.path : [],
        node: mine ? view.node : undefined,
        change: (next: WorkflowView) => {
            rememberWorkflowView(run.url, next);
            setView(next);
        },
    };
}

type View = ReturnType<typeof useWorkflowView>;

/** A place in a graph with the job it shows first there, so that nothing on the screen moves when another job fails. */
function placeIn(group: CiGroup, path: readonly string[], chosen?: string): WorkflowView {
    const { calls, nodes } = graphLevel(group, path);

    return {
        workflow: group.id,
        path: calls.map(({ id }) => id),
        node: nodeToShow(nodes, group, chosen)?.id,
    };
}

/** The jobs of a card whose workflow runs are known: the workflows beside the graph where there is room, and else the jobs of one with its graph a press away. */
export function WorkflowRuns({
    run,
    groups,
    view,
    openJobs,
    onOpenJobsChange,
    onGraphOpenChange,
}: {
    run: CiRun;
    groups: readonly CiGroup[];
    view: View;
    openJobs: ReadonlySet<string>;
    onOpenJobsChange: (jobs: ReadonlySet<string>) => void;
    /** The graph stands in a window of its own, which the card has to outlive. */
    onGraphOpenChange?: (open: boolean) => void;
}) {
    const root = useRef<HTMLDivElement>(null);
    const [isWide, setIsWide] = useState(false);
    const [isGraphOpen, setIsGraphOpen] = useState(false);
    const isPhone = useCompactScreen();
    const { group } = view;

    // The card and not the window says what fits: a narrow pane may hold it in a wide one.
    useLayoutEffect(() => {
        const element = root.current;
        if (!element) return;
        const measure = () => setIsWide(element.getBoundingClientRect().width >= remPixels(WIDE));
        measure();
        if (typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(measure);
        observer.observe(element);

        return () => observer.disconnect();
    }, []);

    const tellGraphOpen = useEffectEvent((open: boolean) => onGraphOpenChange?.(open));
    useEffect(() => {
        if (!isGraphOpen) return;
        tellGraphOpen(true);

        return () => tellGraphOpen(false);
    }, [isGraphOpen]);

    if (!group) return null;

    const choose = (id: string) => {
        const next = groups.find(each => each.id === id);
        // The open graph has nothing to draw for checks without one.
        if (!next || id === group.id || (isGraphOpen && !next.graph)) return;
        view.change(placeIn(next, []));
    };
    const toggleSteps = (id: string) => {
        const next = new Set(openJobs);
        if (!next.delete(id)) next.add(id);
        onOpenJobsChange(next);
    };
    const toggleJob = (id: string) => {
        toggleSteps(id);

        // The graph opens at the job that was pressed in the list.
        const found = group.graph && findJob(group.graph, id);
        view.change({
            workflow: group.id,
            path: view.path,
            node: view.node,
            ...(found && { node: undefined, ...found }),
        });
    };
    const graph = group.graph && (
        <GraphPane
            group={group}
            view={view}
            openJobs={openJobs}
            onOpenJobsChange={onOpenJobsChange}
            onToggleSteps={toggleSteps}
            vertical={isPhone}
        />
    );
    const openGraph = () => {
        view.change(placeIn(group, view.path, view.node));
        setIsGraphOpen(true);
    };

    return (
        <div ref={root} className={styles.root} data-wide={isWide || undefined}>
            {isWide && groups.length > 1 && (
                <Scrollable className={styles.rail}>
                    <GridList
                        aria-label={m.desktop_ci_workflows()}
                        size="sm"
                        className={styles.railList}
                        selectionMode="single"
                        disallowEmptySelection
                        selectedKeys={group.id}
                        onSelectionChange={keys => {
                            const [id] = keys === 'all' ? [] : keys;
                            if (id !== undefined) choose(String(id));
                        }}
                    >
                        {groups.map(each => (
                            <GridListItem
                                key={each.id}
                                id={each.id}
                                textValue={`${each.name}, ${STATE_WORDS[each.state]()}`}
                                icon={<CiStateIcon state={each.state} decorative />}
                            >
                                <Text slot="label" variant="xs" className={styles.railName}>
                                    {each.name}
                                </Text>
                            </GridListItem>
                        ))}
                    </GridList>
                </Scrollable>
            )}
            <div className={styles.main}>
                {isWide && group.graph ? (
                    <GraphPane
                        group={group}
                        view={view}
                        openJobs={openJobs}
                        onOpenJobsChange={onOpenJobsChange}
                        onToggleSteps={toggleSteps}
                        onExpand={openGraph}
                    />
                ) : (
                    <>
                        {(!isWide || group.url) && (groups.length > 1 || group.graph) && (
                            <div className={styles.bar}>
                                {!isWide && groups.length > 1 ? (
                                    <GroupSelect groups={groups} group={group} onChoose={choose} />
                                ) : (
                                    <Text variant="md" weight="medium" truncate className={styles.barTitle}>
                                        {group.name}
                                    </Text>
                                )}
                                {group.graph && (
                                    <Button
                                        size="md"
                                        variant="filling"
                                        color="secondary"
                                        iconOnly
                                        aria-label={m.desktop_ci_open_graph()}
                                        tooltip={m.desktop_ci_open_graph()}
                                        onPress={openGraph}
                                    >
                                        <Workflow aria-hidden="true" />
                                    </Button>
                                )}
                                {group.url && (
                                    <CiLinkButton url={group.url} title={group.name} isPullRequest={false} size="md" />
                                )}
                            </div>
                        )}
                        {group.jobs.length > 0 ? (
                            <Scrollable className={styles.jobs}>
                                <JobRows jobs={orderedJobs(group.jobs)} open={openJobs} onToggle={toggleJob} />
                            </Scrollable>
                        ) : (
                            <Text variant="xs" color="secondary" className={styles.note}>
                                {m.desktop_ci_no_jobs()}
                            </Text>
                        )}
                    </>
                )}
            </div>
            <Dialog
                name="ci-graph"
                isOpen={isGraphOpen && graph !== undefined}
                onOpenChange={setIsGraphOpen}
                title={run.title}
                // The whole screen of a phone.
                type={isPhone ? 'overlay' : 'window'}
                width={960}
                padding={0}
                scrollable="hidden"
                shadow
                clickOut
                closeOnEscape
                closeButton
                handle={false}
            >
                <div className={styles.dialogBody} data-full={isPhone || undefined}>
                    {groups.length > 1 && (
                        <div className={styles.dialogBar}>
                            <GroupSelect groups={groups.filter(each => each.graph)} group={group} onChoose={choose} />
                        </div>
                    )}
                    {graph}
                </div>
            </Dialog>
        </div>
    );
}

function GroupSelect({
    groups,
    group,
    onChoose,
}: {
    groups: readonly CiGroup[];
    group: CiGroup;
    onChoose: (id: string) => void;
}) {
    return (
        <Select
            aria-label={m.desktop_ci_workflow()}
            size="md"
            className={styles.select}
            triggerClassName={styles.selectTrigger}
            popoverClassName={styles.selectMenu}
            items={groups}
            selectedKey={group.id}
            onSelectionChange={(key: unknown) => {
                if (key !== null) onChoose(String(key));
            }}
        >
            {(each: CiGroup) => (
                <ListBoxItem
                    id={each.id}
                    textValue={`${each.name}, ${STATE_WORDS[each.state]()}`}
                    icon={<CiStateIcon state={each.state} decorative />}
                >
                    <Text slot="label" variant="md" truncate className={styles.selectName}>
                        {each.name}
                    </Text>
                </ListBoxItem>
            )}
        </Select>
    );
}

/** A graph with what is known of the job chosen in it. The card and the window show the same one. */
function GraphPane({
    group,
    view,
    openJobs,
    onOpenJobsChange,
    onToggleSteps,
    vertical,
    onExpand,
}: {
    group: CiGroup;
    view: View;
    openJobs: ReadonlySet<string>;
    onOpenJobsChange: (jobs: ReadonlySet<string>) => void;
    onToggleSteps: (id: string) => void;
    vertical?: boolean;
    /** Opens it in a window of its own; absent there. */
    onExpand?: () => void;
}) {
    const { calls, nodes, otherJobs } = graphLevel(group, view.path);
    const path = calls.map(({ id }) => id);
    const isLeaf = (node: CiGraphNode) => !node.children?.length;
    const node = nodeToShow(nodes, group, view.node);
    const jobs = node ? jobsToShow(node, group) : [];
    const names = [group.name, ...calls.map(({ name }) => name)];
    // On the way back the call that was left stays chosen.
    const goTo = (depth: number) => view.change({ workflow: group.id, path: path.slice(0, depth), node: path[depth] });
    /** What is chosen stays so while its jobs are read, whatever comes to the front meanwhile. */
    const toggleSteps = (id: string) => {
        onToggleSteps(id);
        view.change({ workflow: group.id, path, node: node?.id });
    };
    const press = (pressed: CiGraphNode) => {
        if (!isLeaf(pressed)) {
            view.change(placeIn(group, [...path, pressed.id]));
            return;
        }

        const next = new Set(openJobs);
        for (const job of jobs) next.delete(job.id);
        const [only, ...more] = jobsOfNode(pressed, group);
        // The steps of several jobs at once would bury the jobs.
        if (only && more.length === 0) next.add(only.id);
        onOpenJobsChange(next);
        view.change({ workflow: group.id, path, node: pressed.id });
    };

    return (
        <div className={styles.pane} data-inline={onExpand ? true : undefined}>
            <WorkflowGraph
                group={group}
                nodes={nodes}
                label={m.desktop_ci_graph_of({ title: names.at(-1)! })}
                viewKey={JSON.stringify([group.id, ...path])}
                selected={node?.id}
                vertical={vertical}
                onPress={press}
                heading={
                    <Breadcrumb variant="xs">
                        {names.map((name, depth) =>
                            depth === names.length - 1 ? (
                                <Breadcrumb.Page key={depth}>{name}</Breadcrumb.Page>
                            ) : (
                                <Breadcrumb.Link key={depth} onPress={() => goTo(depth)}>
                                    {name}
                                </Breadcrumb.Link>
                            )
                        )}
                    </Breadcrumb>
                }
                actions={
                    <>
                        {group.url && <CiLinkButton url={group.url} title={group.name} isPullRequest={false} />}
                        {onExpand && (
                            <Button
                                size="xs"
                                variant="filling"
                                color="secondary"
                                iconOnly
                                tooltip={m.desktop_ci_open_graph()}
                                aria-label={m.desktop_ci_open_graph()}
                                onPress={onExpand}
                            >
                                <Expand size={14} />
                            </Button>
                        )}
                    </>
                }
            />
            <Scrollable className={styles.paneJobs}>
                {jobs.length > 0 ? (
                    <JobRows jobs={jobs} open={openJobs} onToggle={toggleSteps} />
                ) : (
                    node && (
                        <Text variant="xs" color="secondary" className={styles.paneNote}>
                            {node.name}:{' '}
                            {stateOfNode(node, group) ? m.desktop_ci_waiting() : m.desktop_ci_not_reported()}
                        </Text>
                    )
                )}
                {!onExpand && (
                    <CiFailure jobs={jobs.filter(job => job.state === 'failed')} className={styles.failure} />
                )}
                {otherJobs.length > 0 && (
                    <>
                        <Text variant="xs" color="secondary" className={styles.paneNote}>
                            {m.desktop_ci_other_jobs()}
                        </Text>
                        <JobRows jobs={orderedJobs(otherJobs)} open={openJobs} onToggle={toggleSteps} />
                    </>
                )}
            </Scrollable>
        </div>
    );
}
