/** What is drawn in a graph. The order of the nodes is their order across a rank until the lines say otherwise. */
export interface GraphNode {
    id: string;
    /** The nodes it comes after. */
    needs: readonly string[];
    /** Lengths of the design in px. Without them it is a card as the layout has them. */
    width?: number;
    height?: number;
    /** The middle of it across the graph, in px of the design. When every node has one, the graph keeps to them, and a line that passes a rank goes on from where it began. */
    across?: number;
}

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
interface Item<T extends GraphNode> {
    key: string;
    /** Absent for a line that passes the rank. */
    node?: T;
    /** How much of its rank it takes. */
    breadth: number;
    /** How far it goes along the graph. */
    length: number;
    rank: number;
    /** Where its rank starts. */
    along: number;
    /** The middle of it in its rank. */
    across: number;
    before: Item<T>[];
    after: Item<T>[];
}

export interface GraphEdge {
    key: string;
    path: string;
    from: string;
    /** The nodes this piece of the line leads to. */
    to: ReadonlySet<string>;
}

export interface GraphLayout<T extends GraphNode = GraphNode> {
    width: number;
    height: number;
    nodes: readonly { node: T; x: number; y: number; width: number; height: number }[];
    edges: readonly GraphEdge[];
}

/** The rank of each node: one after the last of what it needs. A circle of needs, which no provider runs, ends where it began. */
function ranksOf(nodes: readonly GraphNode[]): Map<string, number> {
    const byId = new Map(nodes.map(node => [node.id, node]));
    const ranks = new Map<string, number>();
    const visiting = new Set<string>();
    const rankOf = (node: GraphNode): number => {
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
function place<T extends GraphNode>(rank: Item<T>[], neighbours: 'before' | 'after') {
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

export interface GraphLayoutOptions {
    /** One px of the design on this page. */
    unit?: number;
    /** From top to bottom. */
    vertical?: boolean;
    nodeWidth?: number;
    nodeHeight?: number;
    /** Between two ranks. */
    gap?: number;
    /** Between two ranks that no line branches or meets between, so nothing has to turn there. */
    straightGap?: number;
}

/**
 * The nodes in ranks, each after all it needs: from left to right, or from top to bottom when `vertical`. A line to a later rank has a lane of its own through the ranks between, so it
 * never runs behind a node it has nothing to do with. Lines from one node share the lane. A rank is as long as its longest node, and the others stand in the middle of it.
 */
export function layoutGraph<T extends GraphNode>(
    nodes: readonly T[],
    {
        unit = 1,
        vertical = false,
        nodeWidth = NODE_WIDTH,
        nodeHeight = NODE_HEIGHT,
        gap = vertical ? VERTICAL_RANK_GAP : RANK_GAP,
        straightGap = gap,
    }: GraphLayoutOptions = {}
): GraphLayout<T> {
    const sizeOf = ({ width = nodeWidth, height = nodeHeight }: GraphNode) =>
        vertical ? { length: height, breadth: width } : { length: width, breadth: height };
    const rankOf = ranksOf(nodes);
    const isPlaced = nodes.every(({ across }) => across !== undefined);
    const ranks: Item<T>[][] = [];
    const items = new Map<string, Item<T>>();
    const links: { from: Item<T>; to: Item<T>; source: string; targets: Set<string> }[] = [];
    const add = (key: string, rank: number, size: { breadth: number; length: number }, node?: T) => {
        const item: Item<T> = { key, node, ...size, rank, along: 0, across: node?.across ?? 0, before: [], after: [] };
        ranks[rank] ??= [];
        ranks[rank].push(item);
        items.set(key, item);

        return item;
    };
    const link = (from: Item<T>, to: Item<T>, source: string, targets: string[]) => {
        from.after.push(to);
        to.before.push(from);
        links.push({ from, to, source, targets: new Set(targets) });
    };

    for (const node of nodes) add(node.id, rankOf.get(node.id)!, sizeOf(node), node);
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
            const lane = add(JSON.stringify([id, rank]), rank, { breadth: LANE, length: 0 });
            lane.across = from.across;
            link(from, lane, id, further);
            from = lane;
        }
    }

    const widest = Math.max(0, ...nodes.map(node => sizeOf(node).breadth));
    const starts: number[] = [];
    const lengths = ranks.map(rank => Math.max(...rank.map(item => item.length)));
    ranks.forEach((rank, index) => {
        const isStraight = rank.every(item => item.before.length === 1 && item.before[0]!.after.length === 1);
        starts[index] = index === 0 ? 0 : starts[index - 1]! + lengths[index - 1]! + (isStraight ? straightGap : gap);
        rank.forEach((item, place) => {
            // A line that passes the rank is straight through the whole of it.
            if (!item.node) item.length = lengths[index]!;
            item.along = starts[index]! + (lengths[index]! - item.length) / 2;
            if (!isPlaced) item.across = place * (widest + SIBLING_GAP);
        });
    });
    for (let pass = 0; pass < 3 && !isPlaced; pass++) {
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
    const wholeLength = px(2 * PADDING + (starts.at(-1) ?? 0) + (lengths.at(-1) ?? 0));
    const wholeBreadth = px(2 * PADDING + (all.length > 0 ? last - first : 0));

    return {
        width: vertical ? wholeBreadth : wholeLength,
        height: vertical ? wholeLength : wholeBreadth,
        nodes: all.flatMap(({ node, along, across, breadth }) =>
            node
                ? {
                      node,
                      ...point(along, across - breadth / 2),
                      width: px(node.width ?? nodeWidth),
                      height: px(node.height ?? nodeHeight),
                  }
                : []
        ),
        edges: links.map(({ from, to, source, targets }) => {
            const end = from.along + from.length;
            // Both ends of the turn are at the edges of the ranks, so a shorter node has a straight piece of line.
            const leaves = starts[from.rank]! + lengths[from.rank]!;
            const arrives = starts[to.rank]!;
            const turn = (leaves + arrives) / 2;
            // A lane is a straight line through its rank.
            const start = from.node
                ? `M${at(end, from.across)}`
                : `M${at(from.along, from.across)}L${at(end, from.across)}`;

            return {
                key: `${from.key} ${to.key}`,
                path: `${start}${leaves > end ? `L${at(leaves, from.across)}` : ''}C${at(turn, from.across)} ${at(turn, to.across)} ${at(arrives, to.across)}${to.along > arrives ? `L${at(to.along, to.across)}` : ''}`,
                from: source,
                to: targets,
            };
        }),
    };
}
