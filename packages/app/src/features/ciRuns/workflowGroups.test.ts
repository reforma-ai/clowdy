import { describe, expect, it } from 'vitest';

import { fixtureReleaseWorkflows } from '../../daemon/fixtureData';
import { layoutGraph } from '../../shared/graph/graphLayout';
import { ciGroups, findJob, graphLevel, stateOfNode } from './workflowGroups';

import type { CiGraphNode, CiRun } from '@clowdy/protocol';

const release = { ...fixtureReleaseWorkflows(0), state: 'running' } as CiRun;
const node = (id: string, needs: string[] = [], jobIds: string[] = []): CiGraphNode => ({
    id,
    name: id,
    needs,
    jobIds,
});

describe('the workflow runs of a card', () => {
    it('keeps every job in sight: in its run, or among the other checks', () => {
        const groups = ciGroups(release);

        expect(groups.map(({ name, jobs }) => [name, jobs.length])).toEqual([
            ['Release Stable', 19],
            ['Release Canary desktop and Linux', 1],
            ['Release Canary mobile', 7],
            ['Other checks', 1],
        ]);
        expect(groups.flatMap(({ jobs }) => jobs)).toHaveLength(release.jobs.length);
    });

    it('tells two runs of one name apart and skips an ID that no job has', () => {
        const [job] = release.jobs;
        const twin = { name: 'CI', state: 'passed' as const };
        const groups = ciGroups({
            ...release,
            jobs: [job!],
            workflows: [
                { ...twin, id: '1', jobIds: [job!.id] },
                { ...twin, id: '2', jobIds: ['gone'] },
            ],
        });

        expect(groups.map(({ id, name, jobs }) => [id, name, jobs.length])).toEqual([
            ['1', 'CI', 1],
            ['2', 'CI (2)', 0],
        ]);
    });

    it('lists the jobs that no node of the open graph stands for', () => {
        const [stable] = ciGroups(release);
        const call = { ...node('call', [], ['s-macos', 's-windows']), children: [node('inner', [], ['s-macos'])] };
        const group = { ...stable!, graph: [call] };

        expect(graphLevel(group, []).otherJobs).toHaveLength(stable!.jobs.length - 2);
        expect(graphLevel(group, ['call']).otherJobs.map(job => job.id)).toEqual(['s-windows']);
        expect(findJob(group.graph, 's-macos')).toEqual({ path: ['call'], node: 'inner' });
        expect(findJob(group.graph, 's-windows')).toEqual({ path: ['call'] });
    });

    it('guesses no result for a job that a finished run never told of', () => {
        const [stable] = ciGroups(release);

        expect(stateOfNode(node('later'), stable!)).toBe('waiting');
        expect(stateOfNode(node('later'), { ...stable!, state: 'passed' })).toBeUndefined();
    });
});

describe('the picture of a graph', () => {
    const [stable, , mobile] = ciGroups(release);
    const shell = graphLevel(stable!, ['desktop-shell']).nodes;

    const graphs: Array<[string, readonly CiGraphNode[]]> = [
        ['the release', stable!.graph!],
        ['its desktop shell', shell],
        ['mobile', mobile!.graph!],
    ];

    it.each(graphs)('puts each job of %s after what it needs, with no two in one place', (_, nodes) => {
        const { nodes: boxes, width, height } = layoutGraph(nodes);
        const box = new Map(boxes.map(each => [each.node.id, each]));

        expect(boxes).toHaveLength(nodes.length);
        for (const { node: each, x, y } of boxes) {
            for (const need of each.needs) expect(box.get(need)!.x + box.get(need)!.width).toBeLessThan(x);
            expect(x + box.get(each.id)!.width).toBeLessThanOrEqual(width);
            expect(y + box.get(each.id)!.height).toBeLessThanOrEqual(height);
            for (const other of boxes)
                if (other.node !== each && other.x === x) expect(Math.abs(other.y - y)).toBeGreaterThanOrEqual(44);
        }
    });

    it.each(graphs)('puts each job of %s under what it needs on a tall screen, side by side in a row', (_, nodes) => {
        const { nodes: boxes, width, height, edges } = layoutGraph(nodes, { vertical: true });
        const box = new Map(boxes.map(each => [each.node.id, each]));

        for (const { node: each, x, y } of boxes) {
            for (const need of each.needs) expect(box.get(need)!.y + box.get(need)!.height).toBeLessThan(y);
            expect(x + box.get(each.id)!.width).toBeLessThanOrEqual(width);
            expect(y + box.get(each.id)!.height).toBeLessThanOrEqual(height);
            for (const other of boxes)
                if (other.node !== each && other.y === y)
                    expect(Math.abs(other.x - x)).toBeGreaterThanOrEqual(box.get(each.id)!.width);
        }
        expect(edges.map(({ key }) => key).sort()).toEqual(
            layoutGraph(nodes)
                .edges.map(({ key }) => key)
                .sort()
        );
    });

    it('draws each need, and only those', () => {
        const edges = layoutGraph([node('a'), node('b', ['a', 'gone']), node('c', ['a', 'b'])]).edges;
        const pairs = new Set(edges.flatMap(({ from, to }) => [...to].map(id => `${from} ${id}`)));

        expect([...pairs].sort()).toEqual(['a b', 'a c', 'b c']);
    });

    it('ends for jobs that need each other', () => {
        expect(layoutGraph([node('a', ['b']), node('b', ['a'])]).nodes).toHaveLength(2);
    });
});
