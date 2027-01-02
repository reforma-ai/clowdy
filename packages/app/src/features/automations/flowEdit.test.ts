import { validateAutomationDocument } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { addBeside, addLane, addLanes, addStep, moveStep, removeStep } from './flowEdit';
import { flowNodes } from './flowNodes';

import type { AutomationDocument, AutomationFlowItem } from '@clowdy/protocol';

const agent = (id: string, more = {}) => ({ agent: id, do: 'Work', ...more });
const document = (...flow: AutomationFlowItem[]): AutomationDocument => ({
    name: 'Release',
    where: { device: 'Mac' },
    triggers: [{ type: 'manual' }],
    flow,
});
/** Plan, then a review beside a chain of two, then the end. */
const lanes = document(
    agent('plan'),
    { id: 'checks', parallel: [agent('review'), [agent('build'), agent('test')]] },
    agent('ship')
);

describe('the flow of an automation', () => {
    it('should put a new step where its plus stands, in the main line and inside a lane', () => {
        const inLine = addStep(lanes, { sequence: 'flow', index: 1 }, 'agent');
        const inLane = addStep(lanes, { sequence: 'flow[1].parallel[1]', index: 1 }, 'script');

        expect(inLine).toEqual({
            stepId: 'agent-1',
            document: document(agent('plan'), { agent: 'agent-1', do: '' }, lanes.flow[1]!, agent('ship')),
        });
        expect(inLane).toEqual({
            stepId: 'script-1',
            document: document(
                agent('plan'),
                {
                    id: 'checks',
                    parallel: [agent('review'), [agent('build'), { script: 'script-1', run: '' }, agent('test')]],
                },
                agent('ship')
            ),
        });
    });

    it('should give a new step an ID nothing in the document has', () => {
        const first = addStep(document(agent('agent-1')), { sequence: 'flow', index: 1 }, 'agent');

        expect(addStep(first.document, { sequence: 'flow', index: 0 }, 'agent').stepId).toBe('agent-3');
    });

    it('should add two lanes at once, one more lane to a block, and a lane beside a step', () => {
        const two = addLanes(document(agent('plan')), { sequence: 'flow', index: 1 });
        const three = addLane(two.document, 'flow[1]', 'script');
        const beside = addBeside(document(agent('plan'), agent('ship')), 'flow[1]', 'agent');

        expect(three.document.flow).toEqual([
            agent('plan'),
            {
                id: 'lanes-1',
                parallel: [
                    [{ agent: 'agent-1', do: '' }],
                    [{ agent: 'agent-2', do: '' }],
                    [{ script: 'script-1', run: '' }],
                ],
            },
        ]);
        expect(beside.document.flow).toEqual([
            agent('plan'),
            { id: 'lanes-1', parallel: [[agent('ship')], [{ agent: 'agent-1', do: '' }]] },
        ]);
    });

    it('should turn a block into plain steps when one lane is left', () => {
        expect(removeStep(lanes, 'flow[1].parallel[0]').flow).toEqual([
            agent('plan'),
            agent('build'),
            agent('test'),
            agent('ship'),
        ]);
    });

    it('should free the steps that named a removed one, so the document stays valid', () => {
        const named = document(
            agent('build'),
            agent('review', { thread_of: 'build' }),
            agent('fix', { continue: 'build' }),
            { script: 'test', run: 'bun test', if_fails: { tell: 'build' } }
        );

        const next = removeStep(named, 'flow[0]');

        expect(next.flow).toEqual([agent('review'), agent('fix'), { script: 'test', run: 'bun test' }]);
        expect(validateAutomationDocument(next, { requireDevice: true }).errors).toEqual([]);
    });

    it.each([
        ['a step down the line', 'flow[0]', 'down', ['checks', 'plan', 'ship']],
        [
            'the last step of a lane out after the block',
            'flow[1].parallel[1][1]',
            'down',
            ['plan', 'checks', 'test', 'ship'],
        ],
        [
            'the first step of a lane out before the block',
            'flow[1].parallel[1][0]',
            'up',
            ['plan', 'build', 'checks', 'ship'],
        ],
    ] as const)('should move %s', (_name, path, direction, order) => {
        const ids = moveStep(lanes, path, direction)?.flow.map(item =>
            'parallel' in item ? item.id : 'agent' in item ? item.agent : item.script
        );

        expect(ids).toEqual(order);
    });

    it('should swap lanes, and say when there is nowhere to go', () => {
        expect(moveStep(lanes, 'flow[1].parallel[0]', 'right')?.flow[1]).toEqual({
            id: 'checks',
            parallel: [[agent('build'), agent('test')], agent('review')],
        });
        expect([moveStep(lanes, 'flow[0]', 'up'), moveStep(lanes, 'flow[0]', 'left')]).toEqual([undefined, undefined]);
    });

    it('should draw each lane in a column of its own, with the next step back in the middle', () => {
        const columns = Object.fromEntries(flowNodes(lanes, false).map(({ id, across }) => [id, across]));

        expect(columns.review).toBeLessThan(columns.build!);
        expect(columns).toMatchObject({ plan: 0, test: columns.build, ship: 0 });
    });
});
