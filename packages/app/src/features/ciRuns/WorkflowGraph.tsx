import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight, Circle } from '@clowdy/icons/14';

import { GraphCard, GraphView } from '../../shared/graph/GraphView';
import { titleWhenCut } from '../../shared/titleWhenCut';
import { CiStateIcon, Duration, STATE_WORDS } from './CiJobs';
import { durationOf, finishedJobs } from './ciRun';
import styles from './WorkflowGraph.module.css';
import { type CiGroup, jobsOfNode, stateOfNode } from './workflowGroups';

import type { CiGraphNode } from '@clowdy/protocol';
import type { ReactNode } from 'react';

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
    const current = new Map(nodes.map(node => [node.id, node]));

    return (
        <GraphView
            nodes={nodes}
            label={label}
            viewKey={viewKey}
            selected={selected}
            vertical={vertical}
            heading={heading}
            actions={actions}
            renderNode={(node, style) => {
                const { id } = node;
                const state = stateOfNode(node, group);
                const opens = Boolean(node.children?.length);
                const needs = node.needs.flatMap(need => current.get(need)?.name ?? []);

                return (
                    <GraphCard
                        key={id}
                        style={style}
                        isSelected={id === selected}
                        data-node={id}
                        data-state={state}
                        aria-pressed={opens ? undefined : id === selected}
                        aria-current={(opens && id === selected) || undefined}
                        aria-label={[
                            node.name,
                            state ? STATE_WORDS[state]() : m.desktop_ci_not_reported(),
                            ...(needs.length > 0 ? [m.desktop_ci_after_jobs({ jobs: needs.join(', ') })] : []),
                        ].join(', ')}
                        onClick={() => onPress(node)}
                    >
                        {state ? <CiStateIcon state={state} decorative /> : <Circle className={styles.unknown} />}
                        <span className={styles.words}>
                            <Text variant="xs" truncate onPointerEnter={titleWhenCut(node.name)}>
                                {node.name}
                            </Text>
                            <Text variant="xs" color="secondary" truncate>
                                <NodeNote node={node} group={group} />
                            </Text>
                        </span>
                        {opens && <ChevronRight className={styles.opens} />}
                    </GraphCard>
                );
            }}
        />
    );
}
