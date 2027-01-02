import { flattenAutomationSteps, isAgentStep, isParallelBlock, isScriptStep, laneItems } from './automations';

import type { AutomationChange, AutomationFieldChange } from './automationStore';
import type { AutomationDocument, AutomationFlowItem, AutomationParallelBlock, AutomationTrigger } from './automations';

/** Whether two values say the same, whatever the order of their fields. */
function same(a: unknown, b: unknown): boolean {
    if (a === b) return true;
    if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b))
        return false;
    const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(key => same(left[key], right[key]));
}

/** The fields of two objects that differ, in the order they are written. */
function fieldsOf(from: object, to: object, without: readonly string[] = []): AutomationFieldChange[] {
    const before = from as Record<string, unknown>;
    const after = to as Record<string, unknown>;
    return [...new Set([...Object.keys(after), ...Object.keys(before)])]
        .filter(field => !without.includes(field) && !same(before[field], after[field]))
        .map(field => ({
            field,
            ...(before[field] !== undefined && { from: before[field] }),
            ...(after[field] !== undefined && { to: after[field] }),
        }));
}

/** An agent, a script or a block of lanes, with its place. */
interface Node {
    key: string;
    part: 'step' | 'parallel';
    path: string;
    /** The list it is in: the flow itself, or a lane of a block. */
    list: string;
    item: AutomationFlowItem;
}

const firstStep = (item: AutomationFlowItem): string => {
    if (isAgentStep(item)) return item.agent;
    if (isScriptStep(item)) return item.script;
    return firstStep(laneItems(item.parallel[0]!)[0]!);
};
/** A block without an ID of its own is known by the first step in it. */
const keyOf = (item: AutomationFlowItem) =>
    isParallelBlock(item) ? `parallel:${item.id ?? firstStep(item)}` : `step:${firstStep(item)}`;

function nodesOf(items: readonly AutomationFlowItem[], path: string, list: string): Node[] {
    return items.flatMap((item, index) => {
        const node: Node = {
            key: keyOf(item),
            part: isParallelBlock(item) ? 'parallel' : 'step',
            path: `${path}[${index}]`,
            list,
            item,
        };
        if (!isParallelBlock(item)) return [node];
        return [
            node,
            ...item.parallel.flatMap((lane, at) => {
                const lanePath = `${node.path}.parallel[${at}]`;
                const inside = nodesOf(laneItems(lane), lanePath, `${node.key}/${at}`);
                // A lane of one step is written without a list, so its step has the path of the lane.
                return Array.isArray(lane)
                    ? inside
                    : inside.map(each => ({ ...each, path: each.path.replace(`${lanePath}[0]`, lanePath) }));
            }),
        ];
    });
}

/** The IDs of the steps in each lane, in their order. */
const lanesOf = (block: AutomationParallelBlock): string[][] =>
    block.parallel.map(lane => flattenAutomationSteps(laneItems(lane)).map(({ id }) => id));

/** The keys that kept their order, as many as can be: the others are the ones that moved. */
function kept(before: readonly string[], after: readonly string[]): Set<string> {
    const lengths = Array.from({ length: before.length + 1 }, () => new Array<number>(after.length + 1).fill(0));
    for (let i = before.length - 1; i >= 0; i--)
        for (let j = after.length - 1; j >= 0; j--)
            lengths[i]![j] =
                before[i] === after[j]
                    ? lengths[i + 1]![j + 1]! + 1
                    : Math.max(lengths[i + 1]![j]!, lengths[i]![j + 1]!);
    const keys = new Set<string>();
    for (let i = 0, j = 0; i < before.length && j < after.length; ) {
        if (before[i] === after[j]) {
            keys.add(before[i]!);
            i++;
            j++;
        } else if (lengths[i + 1]![j]! >= lengths[i]![j + 1]!) i++;
        else j++;
    }
    return keys;
}

function flowChanges(from: readonly AutomationFlowItem[], to: readonly AutomationFlowItem[]): AutomationChange[] {
    const before = new Map(nodesOf(from, 'flow', 'flow').map(node => [node.key, node]));
    const after = new Map(nodesOf(to, 'flow', 'flow').map(node => [node.key, node]));
    const stayed = [...after.values()].filter(({ key, list }) => before.get(key)?.list === list);
    const inPlace = new Set<string>();
    for (const list of new Set(stayed.map(node => node.list))) {
        const keys = new Set(stayed.filter(node => node.list === list).map(({ key }) => key));
        const order = (nodes: Map<string, Node>) => [...nodes.keys()].filter(key => keys.has(key));
        for (const key of kept(order(before), order(after))) inPlace.add(key);
    }

    const about = ({ part, path, item }: Node) => ({
        part,
        path,
        ...(!isParallelBlock(item) ? { stepId: firstStep(item) } : item.id !== undefined && { stepId: item.id }),
        ...(item.name !== undefined && { name: item.name }),
    });
    const changes: AutomationChange[] = [];
    for (const node of after.values()) {
        const old = before.get(node.key);
        if (!old) {
            // Whoever confirms it has to see all of it, and a chat shows no graph.
            const fields = fieldsOf({}, node.item, ['parallel']);
            if (isParallelBlock(node.item)) fields.push({ field: 'parallel', to: lanesOf(node.item) });
            changes.push({ ...about(node), kind: 'added', fields });
            continue;
        }
        const fields = fieldsOf(old.item, node.item, ['parallel']);
        const moved = !inPlace.has(node.key);
        if (fields.length > 0) changes.push({ ...about(node), kind: 'changed', ...(moved && { moved }), fields });
        else if (moved) changes.push({ ...about(node), kind: 'moved' });
    }
    for (const node of before.values()) if (!after.has(node.key)) changes.push({ ...about(node), kind: 'removed' });
    return changes;
}

function triggerChanges(from: readonly AutomationTrigger[], to: readonly AutomationTrigger[]): AutomationChange[] {
    const left = from.map((trigger, index) => ({ trigger, index }));
    const open = to.flatMap((trigger, index) => {
        const at = left.findIndex(old => same(old.trigger, trigger));
        if (at < 0) return [{ trigger, index }];
        left.splice(at, 1);
        return [];
    });
    const changes: AutomationChange[] = open.map(({ trigger, index }) => {
        const old = left.findIndex(each => each.trigger.type === trigger.type);
        const path = `triggers[${index}]`;
        if (old < 0) return { part: 'trigger', kind: 'added', path, fields: fieldsOf({}, trigger) };
        const [replaced] = left.splice(old, 1);
        return { part: 'trigger', kind: 'changed', path, fields: fieldsOf(replaced!.trigger, trigger) };
    });
    return [
        ...changes,
        ...left.map(
            ({ trigger, index }): AutomationChange => ({
                part: 'trigger',
                kind: 'removed',
                path: `triggers[${index}]`,
                fields: fieldsOf(trigger, {}),
            })
        ),
    ];
}

/** What changed from one document to another. Both have the names of devices, folders and roles the reader is to see. Without `from` everything is new. */
export function changesBetween(from: AutomationDocument | undefined, to: AutomationDocument): AutomationChange[] {
    const changes: AutomationChange[] = [];
    for (const part of ['name', 'description'] as const) {
        const [before, after] = [from?.[part], to[part]];
        if (same(before, after)) continue;
        changes.push({
            part,
            kind: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed',
            path: part,
            fields: fieldsOf({ [part]: before }, { [part]: after }),
        });
    }
    changes.push(...triggerChanges(from?.triggers ?? [], to.triggers));
    for (const part of ['where', 'work', 'limits'] as const) {
        const [before, after] = [from?.[part], to[part]];
        const fields = fieldsOf(before ?? {}, after ?? {});
        if (fields.length === 0) continue;
        changes.push({
            part,
            kind: before === undefined ? 'added' : after === undefined ? 'removed' : 'changed',
            path: part,
            fields,
        });
    }
    return [...changes, ...flowChanges(from?.flow ?? [], to.flow)];
}
