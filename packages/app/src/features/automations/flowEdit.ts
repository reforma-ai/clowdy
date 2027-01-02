import {
    type AutomationAgentStep,
    type AutomationDocument,
    type AutomationFlowItem,
    type AutomationLane,
    type AutomationParallelBlock,
    type AutomationScriptStep,
    type AutomationStep,
    flattenAutomationSteps,
    isAgentStep,
    isParallelBlock,
    isScriptStep,
    laneItems,
    MAX_AUTOMATION_LANES,
    MIN_AUTOMATION_LANES,
} from '@clowdy/protocol';

/**
 * Every change a person makes on the graph, as a pure change of the document. A place is the path the validator uses: a sequence of steps is `flow` or one lane
 * (`flow[2].parallel[0]`), and an item is a sequence with an index (`flow[1]`, `flow[2].parallel[0][1]`, or `flow[2].parallel[0]` for a lane of one step).
 */

export type StepKind = 'agent' | 'script';

/** Where an item stands: its sequence and its index in it. */
export interface ItemPlace {
    sequence: string;
    index: number;
}

const LANE = /^(.*)\.parallel\[(\d+)\]$/;
const INDEXED = /^(.*)\[(\d+)\]$/;

export const stepIdOf = (step: AutomationStep): string => (isAgentStep(step) ? step.agent : step.script);

/** The items of a sequence. Empty when the document has no such place any more. */
export function itemsOf(document: AutomationDocument, sequence: string): AutomationFlowItem[] {
    if (sequence === 'flow') return document.flow;
    const lane = LANE.exec(sequence);
    const block = lane && itemAt(document, lane[1]!);
    const found = block && isParallelBlock(block) ? block.parallel[Number(lane![2])] : undefined;
    return found ? laneItems(found) : [];
}

/** The place of an item, from its path. A lane of one step has the path of the lane itself. */
export function placeOf(path: string): ItemPlace {
    if (LANE.test(path)) return { sequence: path, index: 0 };
    const [, sequence, index] = INDEXED.exec(path) ?? [];
    if (sequence === undefined) throw new Error(`Not a place in the flow: ${path}`);
    return { sequence, index: Number(index) };
}

export function itemAt(document: AutomationDocument, path: string): AutomationFlowItem | undefined {
    const { sequence, index } = placeOf(path);
    return itemsOf(document, sequence)[index];
}

/** The path of an item, in the form the validator and the changes of Cloud use. */
export function pathOf(document: AutomationDocument, { sequence, index }: ItemPlace): string {
    const lane = LANE.exec(sequence);
    const block = lane && itemAt(document, lane[1]!);
    const isSingle = block && isParallelBlock(block) && index === 0 && !Array.isArray(block.parallel[Number(lane![2])]);
    return isSingle ? sequence : `${sequence}[${index}]`;
}

/** The block and the number of the lane a sequence is. Nothing for the main line. */
export function laneOf(sequence: string): { block: string; lane: number } | undefined {
    const [, block, lane] = LANE.exec(sequence) ?? [];
    return block === undefined ? undefined : { block, lane: Number(lane) };
}

function withItem(document: AutomationDocument, path: string, item: AutomationFlowItem): AutomationDocument {
    const { sequence, index } = placeOf(path);
    return withItems(document, sequence, itemsOf(document, sequence).with(index, item));
}

/** Puts other items in a sequence. A lane left without steps goes away, and a block left with one lane becomes the steps of that lane. */
function withItems(document: AutomationDocument, sequence: string, items: AutomationFlowItem[]): AutomationDocument {
    const lane = laneOf(sequence);
    if (!lane) return { ...document, flow: items };
    const block = itemAt(document, lane.block) as AutomationParallelBlock;
    const wasSingle = !Array.isArray(block.parallel[lane.lane]);
    const lanes: AutomationLane[] =
        items.length === 0
            ? block.parallel.toSpliced(lane.lane, 1)
            : // A lane of one step is written as the step alone where it was, so an edit changes only what the person changed.
              block.parallel.with(lane.lane, wasSingle && items.length === 1 ? items[0]! : items);
    return withLanes(document, lane.block, lanes);
}

function withLanes(document: AutomationDocument, path: string, lanes: AutomationLane[]): AutomationDocument {
    const block = itemAt(document, path) as AutomationParallelBlock;
    if (lanes.length >= MIN_AUTOMATION_LANES) return withItem(document, path, { ...block, parallel: lanes });
    const { sequence, index } = placeOf(path);
    return withItems(document, sequence, itemsOf(document, sequence).toSpliced(index, 1, ...lanes.flatMap(laneItems)));
}

/** An ID nothing in the document has: `agent-1`, `agent-2`. It stays when the step is renamed. */
function newId(document: AutomationDocument, base: string): string {
    const taken = new Set(flattenAutomationSteps(document.flow).map(({ id }) => id));
    const blocks = (items: readonly AutomationFlowItem[]) => {
        for (const item of items)
            if (isParallelBlock(item)) {
                if (item.id) taken.add(item.id);
                item.parallel.map(laneItems).forEach(blocks);
            }
    };
    blocks(document.flow);
    let number = 1;
    while (taken.has(`${base}-${number}`)) number++;
    return `${base}-${number}`;
}

export function newStep(document: AutomationDocument, kind: StepKind): AutomationAgentStep | AutomationScriptStep {
    return kind === 'agent'
        ? { agent: newId(document, 'agent'), do: '' }
        : { script: newId(document, 'script'), run: '' };
}

export interface Added {
    document: AutomationDocument;
    stepId: string;
}

/** A new step at a place of a sequence. */
export function addStep(document: AutomationDocument, place: ItemPlace, kind: StepKind): Added {
    const step = newStep(document, kind);
    const items = itemsOf(document, place.sequence).toSpliced(place.index, 0, step);
    return { document: withItems(document, place.sequence, items), stepId: stepIdOf(step) };
}

/** Two new agents side by side at a place of a sequence. */
export function addLanes(document: AutomationDocument, place: ItemPlace): Added {
    const first = newStep(document, 'agent');
    const with1 = { ...document, flow: [...document.flow, first] };
    const second = newStep(with1, 'agent');
    const block: AutomationParallelBlock = { id: newId(document, 'lanes'), parallel: [[first], [second]] };
    const items = itemsOf(document, place.sequence).toSpliced(place.index, 0, block);
    return { document: withItems(document, place.sequence, items), stepId: stepIdOf(first) };
}

/** One more lane with a new step at the end of a block. */
export function addLane(document: AutomationDocument, path: string, kind: StepKind): Added {
    const step = newStep(document, kind);
    const block = itemAt(document, path) as AutomationParallelBlock;
    return { document: withLanes(document, path, [...block.parallel, [step]]), stepId: stepIdOf(step) };
}

/** Whether another lane fits beside a step: in its block, or in a new block around it. */
export function canAddBeside(document: AutomationDocument, path: string): boolean {
    const lane = laneOf(placeOf(path).sequence);
    if (!lane) return true;
    return (itemAt(document, lane.block) as AutomationParallelBlock).parallel.length < MAX_AUTOMATION_LANES;
}

/** A new step that works at the same time as this one: in a lane beside its own, or in two lanes made of both. */
export function addBeside(document: AutomationDocument, path: string, kind: StepKind): Added {
    const place = placeOf(path);
    const step = newStep(document, kind);
    const stepId = stepIdOf(step);
    const lane = laneOf(place.sequence);
    if (lane) {
        const block = itemAt(document, lane.block) as AutomationParallelBlock;
        return {
            document: withLanes(document, lane.block, block.parallel.toSpliced(lane.lane + 1, 0, [step])),
            stepId,
        };
    }
    const block: AutomationParallelBlock = {
        id: newId(document, 'lanes'),
        parallel: [[itemAt(document, path)!], [step]],
    };
    return { document: withItem(document, path, block), stepId };
}

/** Takes a step out. The steps that named it work in chats of their own, and a script that told it tells the nearest agent before it, or stops the run without one. */
export function removeStep(document: AutomationDocument, path: string): AutomationDocument {
    const removed = itemAt(document, path);
    let next = document;
    if (removed && !isParallelBlock(removed)) {
        const id = stepIdOf(removed);
        for (const { step, path: other } of flattenAutomationSteps(document.flow))
            if (isAgentStep(step)) {
                if (step.thread_of === id)
                    next = updateStep<AutomationAgentStep>(next, other, { thread_of: undefined });
                if (step.continue === id) next = updateStep<AutomationAgentStep>(next, other, { continue: undefined });
            } else if (typeof step.if_fails === 'object' && step.if_fails.tell === id)
                next = updateStep<AutomationScriptStep>(next, other, { if_fails: undefined });
    }
    const { sequence, index } = placeOf(path);
    return withItems(next, sequence, itemsOf(next, sequence).toSpliced(index, 1));
}

export type MoveDirection = 'up' | 'down' | 'left' | 'right';

/**
 * Up and down change the place in the line of the step. At an end of a lane the step leaves it, to stand before or after the block. Left and right move its whole lane.
 * Nothing when there is nowhere to go.
 */
export function moveStep(
    document: AutomationDocument,
    path: string,
    direction: MoveDirection
): AutomationDocument | undefined {
    const { sequence, index } = placeOf(path);
    const lane = laneOf(sequence);

    if (direction === 'left' || direction === 'right') {
        if (!lane) return undefined;
        const { parallel } = itemAt(document, lane.block) as AutomationParallelBlock;
        const to = lane.lane + (direction === 'left' ? -1 : 1);
        if (to < 0 || to >= parallel.length) return undefined;
        const lanes = parallel.with(lane.lane, parallel[to]!).with(to, parallel[lane.lane]!);
        return withLanes(document, lane.block, lanes);
    }

    const items = itemsOf(document, sequence);
    const item = items[index]!;
    const to = index + (direction === 'up' ? -1 : 1);
    if (to >= 0 && to < items.length)
        return withItems(document, sequence, items.with(index, items[to]!).with(to, item));
    if (!lane) return undefined;

    // Out of the lane. The place beside the block is taken first, while the paths still hold.
    const outer = placeOf(lane.block);
    const at = direction === 'up' ? outer.index : outer.index + 1;
    const block = itemAt(document, lane.block) as AutomationParallelBlock;
    const rest = items.toSpliced(index, 1);
    const lanes =
        rest.length > 0
            ? block.parallel.with(lane.lane, rest)
            : (block.parallel.toSpliced(lane.lane, 1) as AutomationLane[]);
    const left: AutomationFlowItem[] =
        lanes.length >= MIN_AUTOMATION_LANES ? [{ ...block, parallel: lanes }] : lanes.flatMap(laneItems);
    const outside = itemsOf(document, outer.sequence).toSpliced(
        outer.index,
        1,
        ...(at === outer.index ? [item, ...left] : [...left, item])
    );
    return withItems(document, outer.sequence, outside);
}

/** Changes fields of a step. `undefined` takes a field out of the document. */
export function updateStep<T extends AutomationStep>(
    document: AutomationDocument,
    path: string,
    patch: { [K in keyof T]?: T[K] | undefined }
): AutomationDocument {
    return withItem(document, path, patched(itemAt(document, path) as T, patch));
}

/** The object with the fields changed, and without those that became `undefined` or an object with nothing in it. */
export function patched<T extends object>(value: T, patch: { [K in keyof T]?: T[K] | undefined }): T {
    return Object.fromEntries(
        Object.entries({ ...value, ...patch }).filter(
            ([, field]) =>
                field !== undefined &&
                !(
                    typeof field === 'object' &&
                    field !== null &&
                    !Array.isArray(field) &&
                    Object.keys(field).length === 0
                )
        )
    ) as T;
}

/** The other steps that name this one: its threads, those that go on in its chat, and the scripts that tell it. */
export function dependentsOf(document: AutomationDocument, stepId: string): AutomationStep[] {
    return flattenAutomationSteps(document.flow).flatMap(({ step }) =>
        (isAgentStep(step) && (step.thread_of === stepId || step.continue === stepId)) ||
        (isScriptStep(step) && typeof step.if_fails === 'object' && step.if_fails.tell === stepId)
            ? [step]
            : []
    );
}

/** The agents a step can name: those that have surely worked before it. Agents of the lanes beside it have not. */
export function agentsBefore(document: AutomationDocument, path: string): AutomationAgentStep[] {
    const all = flattenAutomationSteps(document.flow);
    const at = all.findIndex(step => step.path === path);
    return all.slice(0, at).flatMap(({ step, path: other }) => {
        if (!isAgentStep(step)) return [];
        // Two lanes of one block: the paths are the same up to the number of the lane.
        const mine = [...path.matchAll(/\.parallel\[(\d+)\]/g)];
        const theirs = [...other.matchAll(/\.parallel\[(\d+)\]/g)];
        const isBeside = mine.some(
            (lane, depth) =>
                theirs[depth] !== undefined &&
                path.slice(0, lane.index) === other.slice(0, theirs[depth]!.index) &&
                lane[1] !== theirs[depth]![1]
        );
        return isBeside ? [] : [step];
    });
}
