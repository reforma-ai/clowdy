import type { CiGraphNode } from '@clowdy/protocol';

/** Lengths of the design in px. */
const NODE_WIDTH = 144;
const NODE_HEIGHT = 44;
/** Between the ranks, where the lines turn. */
const RANK_GAP = 28;
/** Lines go far to the side between rows of wide nodes, and need the height to turn. */
const VERTICAL_RANK_GAP = 52;
const SIBLING_GAP = 10;
/** The room of a line that passes a rank. */
const LANE = 8;
const PADDING = 12;

/** Placed by rank and across it, whichever way the graph runs on the screen. */
interface Item {
    key: string;
    /** Absent for a line that passes the rank. */
    node?: CiGraphNode;
    /** How much of its rank it takes. */
    breadth: number;
    /** Where its rank starts. */
    along: number;
    /** The middle of it in its rank. */
    across: number;
    before: Item[];
    after: Item[];
}

export interface GraphEdge {
    key: string;
    path: string;
    from: string;
    /** The nodes this piece of the line leads to. */
    to: ReadonlySet<string>;
}

export interface GraphLayout {
    width: number;
    height: number;
    nodes: readonly { node: CiGraphNode; x: number; y: number; width: number; height: number }[];
    edges: readonly GraphEdge[];
}

/** The rank of each node: one after the last of what it needs. A circle of needs, which no provider runs, ends where it began. */
function ranksOf(nodes: readonly CiGraphNode[]): Map<string, number> {
    const byId = new Map(nodes.map(node => [node.id, node]));
    const ranks = new Map<string, number>();
    const visiting = new Set<string>();
    const rankOf = (node: CiGraphNode): number => {
        const known = ranks.get(node.id);
        if (known !== undefined) return known;
        if (visiting.has(node.id)) return -1;
        visiting.add(node.id);

        const rank = Math.max(
            0,
            ...node.needs.flatMap(id => {
                const need = byId.get(id);
                return need ? rankOf(need) + 1 : [];
            })
        );
        ranks.set(node.id, rank);

        return rank;
    };
    nodes.forEach(rankOf);

    return ranks;
}

const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

/** Puts a rank as near to its neighbours as the order and the gaps allow. */
function place(rank: Item[], neighbours: 'before' | 'after') {
    const wanted = new Map(
        rank.map(item => [
            item,
            item[neighbours].length > 0 ? mean(item[neighbours].map(({ across }) => across)) : item.across,
        ])
    );
    rank.sort((a, b) => wanted.get(a)! - wanted.get(b)!);

    let end = Number.NEGATIVE_INFINITY;
    for (const item of rank) {
        item.across = Math.max(wanted.get(item)!, end + item.breadth / 2);
        end = item.across + item.breadth / 2 + SIBLING_GAP;
    }

    const shift = mean(rank.map(item => wanted.get(item)! - item.across));
    for (const item of rank) item.across += shift;
}

/**
 * The jobs in ranks, each after all it needs: from left to right, or from top to bottom when `vertical`. A line to a later rank has a lane of its own through the ranks between, so it
 * never runs behind a job it has nothing to do with. Lines from one job share the lane. `unit` is one px of the design on this page.
 */
export function layoutGraph(
    nodes: readonly CiGraphNode[],
    { unit = 1, vertical = false }: { unit?: number; vertical?: boolean } = {}
): GraphLayout {
    const length = vertical ? NODE_HEIGHT : NODE_WIDTH;
    const breadth = vertical ? NODE_WIDTH : NODE_HEIGHT;
    const gap = vertical ? VERTICAL_RANK_GAP : RANK_GAP;
    const rankOf = ranksOf(nodes);
    const ranks: Item[][] = [];
    const items = new Map<string, Item>();
    const links: { from: Item; to: Item; source: string; targets: Set<string> }[] = [];
    const add = (key: string, rank: number, size: number, node?: CiGraphNode) => {
        const along = rank * (length + gap);
        const item: Item = { key, node, breadth: size, along, across: 0, before: [], after: [] };
        ranks[rank] ??= [];
        ranks[rank].push(item);
        items.set(key, item);

        return item;
    };
    const link = (from: Item, to: Item, source: string, targets: string[]) => {
        from.after.push(to);
        to.before.push(from);
        links.push({ from, to, source, targets: new Set(targets) });
    };

    for (const node of nodes) add(node.id, rankOf.get(node.id)!, breadth, node);
    for (const { id } of nodes) {
        const start = rankOf.get(id)!;
        const targets = nodes.filter(node => node.needs.includes(id) && rankOf.get(node.id)! > start);
        const last = Math.max(start, ...targets.map(target => rankOf.get(target.id)!));
        let from = items.get(id)!;

        for (let rank = start + 1; rank <= last; rank++) {
            for (const target of targets)
                if (rankOf.get(target.id) === rank) link(from, items.get(target.id)!, id, [target.id]);

            const further = targets.filter(target => rankOf.get(target.id)! > rank).map(target => target.id);
            if (further.length === 0) break;
            // An ID may hold any text, so the key of a lane is not one.
            const lane = add(JSON.stringify([id, rank]), rank, LANE);
            link(from, lane, id, further);
            from = lane;
        }
    }

    for (const rank of ranks) rank.forEach((item, index) => (item.across = index * (breadth + SIBLING_GAP)));
    for (let pass = 0; pass < 3; pass++) {
        for (const rank of ranks.slice(1)) place(rank, 'before');
        for (const rank of ranks.slice(0, -1).reverse()) place(rank, 'after');
    }

    const all = ranks.flat();
    const first = Math.min(...all.map(item => item.across - item.breadth / 2));
    const last = Math.max(...all.map(item => item.across + item.breadth / 2));
    const px = (value: number) => Math.round(value * unit * 10) / 10;
    const point = (along: number, across: number) => {
        const main = px(PADDING + along);
        const cross = px(PADDING + across - first);

        return vertical ? { x: cross, y: main } : { x: main, y: cross };
    };
    const at = (along: number, across: number) => {
        const { x, y } = point(along, across);

        return `${x} ${y}`;
    };
    const wholeLength = px(2 * PADDING + ranks.length * length + Math.max(0, ranks.length - 1) * gap);
    const wholeBreadth = px(2 * PADDING + (all.length > 0 ? last - first : 0));

    return {
        width: vertical ? wholeBreadth : wholeLength,
        height: vertical ? wholeLength : wholeBreadth,
        nodes: all.flatMap(({ node, along, across }) =>
            node ? { node, ...point(along, across - breadth / 2), width: px(NODE_WIDTH), height: px(NODE_HEIGHT) } : []
        ),
        edges: links.map(({ from, to, source, targets }) => {
            const end = from.along + length;
            const turn = (end + to.along) / 2;
            // A lane is a straight line through its rank.
            const start = from.node
                ? `M${at(end, from.across)}`
                : `M${at(from.along, from.across)}L${at(end, from.across)}`;

            return {
                key: `${from.key} ${to.key}`,
                path: `${start}C${at(turn, from.across)} ${at(turn, to.across)} ${at(to.along, to.across)}`,
                from: source,
                to: targets,
            };
        }),
    };
}
