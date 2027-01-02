import {
    type AutomationDocument,
    type AutomationFlowItem,
    type AutomationLane,
    type AutomationParallelBlock,
    type AutomationStep,
    isParallelBlock,
    laneItems,
    MAX_AUTOMATION_LANES,
} from '@clowdy/protocol';

import { type ItemPlace, pathOf, stepIdOf } from './flowEdit';

import type { GraphLayoutOptions, GraphNode } from '../../shared/graph/graphLayout';

/** The node of everything that starts the automation. A step cannot have this ID. */
export const TRIGGERS_NODE = '@triggers';

export type FlowNode = GraphNode &
    (
        | { kind: 'triggers' }
        | { kind: 'step'; path: string; step: AutomationStep }
        /** The plus on a line. `block` is the block of lanes right after it, which can take one more. */
        | { kind: 'add'; place: ItemPlace; block?: string }
        /** Where the lines of two blocks in a row meet. Nothing is drawn in it. */
        | { kind: 'joint' }
    );

const ADD_SIZE = 24;
const CARD_WIDTH = 216;
const LANE_GAP = 12;
export const EDIT_LAYOUT: Omit<GraphLayoutOptions, 'unit' | 'vertical'> = {
    nodeWidth: CARD_WIDTH,
    nodeHeight: 52,
    gap: 36,
    straightGap: 8,
};
export const READ_LAYOUT: typeof EDIT_LAYOUT = { ...EDIT_LAYOUT, straightGap: 24 };

/** How much room an item takes from side to side: a card, or its lanes beside each other. */
function breadthOf(item: AutomationFlowItem): number {
    if (!isParallelBlock(item)) return CARD_WIDTH;
    return item.parallel.reduce((sum, lane) => sum + laneBreadth(lane), LANE_GAP * (item.parallel.length - 1));
}

const laneBreadth = (lane: AutomationLane): number => Math.max(CARD_WIDTH, ...laneItems(lane).map(breadthOf));

/** The document as a graph: what starts it, then each step after those it follows. With `isEditable` every line has a plus. */
export function flowNodes(document: AutomationDocument, isEditable: boolean): FlowNode[] {
    const nodes: FlowNode[] = [{ kind: 'triggers', id: TRIGGERS_NODE, needs: [], across: 0 }];
    const add = (place: ItemPlace, needs: readonly string[], across: number, block?: string): string[] => {
        const id = `+${place.sequence}:${place.index}`;
        nodes.push({ kind: 'add', id, needs, place, block, across, width: ADD_SIZE, height: ADD_SIZE });
        return [id];
    };

    /** Returns the nodes the next one comes after. */
    const line = (
        items: readonly AutomationFlowItem[],
        sequence: string,
        from: readonly string[],
        across: number
    ): readonly string[] => {
        let last = from;
        items.forEach((item, index) => {
            const path = pathOf(document, { sequence, index });
            if (isEditable && (sequence === 'flow' || index > 0)) {
                const hasRoom = isParallelBlock(item) && item.parallel.length < MAX_AUTOMATION_LANES;
                last = add({ sequence, index }, last, across, hasRoom ? path : undefined);
            }
            if (!isParallelBlock(item)) {
                const id = stepIdOf(item);
                nodes.push({ kind: 'step', id, needs: last, path, step: item, across });
                last = [id];
                return;
            }
            if (last.length > 1) {
                const id = `.${path}`;
                nodes.push({ kind: 'joint', id, needs: last, across, width: 0, height: 0 });
                last = [id];
            }
            const starts = last;
            let side = across - breadthOf(item) / 2;
            last = (item as AutomationParallelBlock).parallel.flatMap((lane, laneIndex) => {
                const breadth = laneBreadth(lane);
                const middle = side + breadth / 2;
                side += breadth + LANE_GAP;
                return line(laneItems(lane), `${path}.parallel[${laneIndex}]`, starts, middle);
            });
        });
        return isEditable ? add({ sequence, index: items.length }, last, across) : last;
    };
    line(document.flow, 'flow', [TRIGGERS_NODE], 0);

    return nodes;
}
