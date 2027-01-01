import * as m from '@clowdy/i18n/messages';
import { isCiFinished } from '@clowdy/protocol';

import type { CiGraphNode, CiJob, CiRun, CiState } from '@clowdy/protocol';

/** The jobs of one workflow run, or the checks that belong to none. */
export interface CiGroup {
    id: string;
    name: string;
    state: CiState;
    url?: string;
    jobs: readonly CiJob[];
    graph?: readonly CiGraphNode[];
}

/** No provider's run has this ID. */
const OTHER_CHECKS = '@other-checks';

/** Where a set of jobs stands as a whole. */
export function stateOfJobs(jobs: readonly Pick<CiJob, 'state'>[]): CiState {
    const has = (state: CiState) => jobs.some(job => job.state === state);

    if (jobs.some(job => !isCiFinished(job.state)))
        return has('running') || jobs.some(job => isCiFinished(job.state)) ? 'running' : 'waiting';
    if (has('failed')) return 'failed';
    if (has('cancelled')) return 'cancelled';

    return jobs.length > 0 && jobs.every(job => job.state === 'skipped') ? 'skipped' : 'passed';
}

/** The workflow runs of a card, and after them the checks outside any. Empty for CI whose runs are not known. */
export function ciGroups(run: CiRun): readonly CiGroup[] {
    if (!run.workflows?.length) return [];

    const jobs = new Map(run.jobs.map(job => [job.id, job]));
    const grouped = new Set<string>();
    const names = new Map<string, number>();
    const groups = run.workflows.map(({ id, name, state, url, jobIds, graph }): CiGroup => {
        const count = (names.get(name) ?? 0) + 1;
        names.set(name, count);
        for (const jobId of jobIds) grouped.add(jobId);

        return {
            id,
            // Two runs of one workflow are told apart.
            name: count > 1 ? `${name} (${count})` : name,
            state,
            url,
            jobs: jobIds.flatMap(jobId => jobs.get(jobId) ?? []),
            graph: graph?.length ? graph : undefined,
        };
    });
    const others = run.jobs.filter(job => !grouped.has(job.id));

    return others.length > 0
        ? [...groups, { id: OTHER_CHECKS, name: m.desktop_ci_other_checks(), state: stateOfJobs(others), jobs: others }]
        : groups;
}

/** The IDs of every job behind a node, with those of the workflow it calls. */
const jobIdsOf = (node: CiGraphNode): string[] => [...node.jobIds, ...(node.children ?? []).flatMap(jobIdsOf)];

export function jobsOfNode(node: CiGraphNode, group: CiGroup): readonly CiJob[] {
    const ids = new Set(jobIdsOf(node));

    return group.jobs.filter(job => ids.has(job.id));
}

/** Nothing when the run is over and never said what became of the job. */
export function stateOfNode(node: CiGraphNode, group: CiGroup): CiState | undefined {
    const jobs = jobsOfNode(node, group);
    if (jobs.length > 0) return stateOfJobs(jobs);

    return isCiFinished(group.state) ? undefined : 'waiting';
}

/** One level of a graph: that of the workflow, or of a workflow called from it. */
export interface GraphLevel {
    /** The calls that lead to it. */
    calls: readonly CiGraphNode[];
    nodes: readonly CiGraphNode[];
    /** The jobs of this level that none of its nodes stands for. */
    otherJobs: readonly CiJob[];
}

/** Follows `path` as far as the graph still has it. */
export function graphLevel(group: CiGroup, path: readonly string[]): GraphLevel {
    const calls: CiGraphNode[] = [];
    let nodes: readonly CiGraphNode[] = group.graph ?? [];

    for (const id of path) {
        const call = nodes.find(node => node.id === id);
        if (!call?.children?.length) break;
        calls.push(call);
        nodes = call.children;
    }

    const last = calls.at(-1);
    const shown = new Set(nodes.flatMap(jobIdsOf));

    return {
        calls,
        nodes,
        otherJobs: (last ? jobsOfNode(last, group) : group.jobs).filter(job => !shown.has(job.id)),
    };
}

/** The node that stands for a job most closely, and the calls that lead to it. */
export function findJob(
    nodes: readonly CiGraphNode[],
    jobId: string,
    path: readonly string[] = []
): { path: readonly string[]; node?: string } | undefined {
    for (const node of nodes) {
        const inside = node.children?.length ? findJob(node.children, jobId, [...path, node.id]) : undefined;
        if (inside) return inside;
        // A call opens its own graph, where a job that no node has is listed.
        if (node.jobIds.includes(jobId))
            return node.children?.length ? { path: [...path, node.id] } : { path, node: node.id };
    }

    return undefined;
}

/** What to look at first: what has a failure, then what goes on, then the first in order. */
export function mostUrgent<T>(
    items: readonly T[],
    stateOf: (item: T) => CiState | undefined,
    jobsOf: (item: T) => readonly CiJob[]
): T | undefined {
    return (
        // A failure counts while other jobs beside it go on.
        items.find(item => stateOf(item) === 'failed' || jobsOf(item).some(job => job.state === 'failed')) ??
        items.find(item => stateOf(item) === 'running') ??
        items[0]
    );
}

/** The node chosen at a level, or the one to look at first while nobody has chosen. */
export function nodeToShow(
    nodes: readonly CiGraphNode[],
    group: CiGroup,
    chosen: string | undefined
): CiGraphNode | undefined {
    return (
        nodes.find(({ id }) => id === chosen) ??
        mostUrgent(
            nodes,
            node => stateOfNode(node, group),
            node => jobsOfNode(node, group)
        )
    );
}

/** What to tell of a node under the graph: its jobs, and of the workflow it calls those that failed or go on, when there are any. */
export function jobsToShow(node: CiGraphNode, group: CiGroup): readonly CiJob[] {
    const jobs = jobsOfNode(node, group);
    if (!node.children?.length) return jobs;

    const failed = jobs.filter(job => job.state === 'failed');
    const urgent = [...failed, ...jobs.filter(job => job.state === 'running')];

    return urgent.length > 0 ? urgent : jobs;
}
