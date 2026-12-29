import { describe, expect, it } from 'vitest';

import { buildSortableTree, moveSortableTreeNodeToIndex, restoreSortableTree } from './sortableTree';

interface Item {
    name: string;
    children?: Item[];
}

const options = {
    getTextValue: (item: Item) => item.name,
    getChildren: (item: Item) => item.children ?? [],
    canHaveChildren: (item: Item) => item.children != null,
};

function restore(nodes: ReturnType<typeof buildSortableTree<Item>>): Item[] {
    return restoreSortableTree(nodes, (item, children) => ({ ...item, children }));
}

describe('sortable tree moves', () => {
    it('moves an item to the final index reported by a sortable group', () => {
        const nodes = buildSortableTree<Item>([{ name: 'A' }, { name: 'B' }, { name: 'C' }], options);

        const moved = moveSortableTreeNodeToIndex(nodes, nodes[0].id, null, 2);

        expect(restore(moved).map(item => item.name)).toEqual(['B', 'C', 'A']);
    });

    it('moves an item between sortable groups at the reported index', () => {
        const nodes = buildSortableTree<Item>(
            [{ name: 'A' }, { name: 'Repeat', children: [{ name: 'B' }, { name: 'C' }] }],
            options
        );

        const moved = moveSortableTreeNodeToIndex(nodes, nodes[0].id, nodes[1].id, 1);

        expect(restore(moved)).toEqual([
            {
                name: 'Repeat',
                children: [{ name: 'B' }, { name: 'A' }, { name: 'C' }],
            },
        ]);
    });

    it('moves a nested item to a root sortable index', () => {
        const nodes = buildSortableTree<Item>(
            [{ name: 'A' }, { name: 'Repeat', children: [{ name: 'B' }] }, { name: 'C' }],
            options
        );

        const moved = moveSortableTreeNodeToIndex(nodes, nodes[1].children[0].id, null, 1);

        expect(restore(moved)).toEqual([{ name: 'A' }, { name: 'B' }, { name: 'Repeat', children: [] }, { name: 'C' }]);
    });

    it('does not move a sortable container into its own child group', () => {
        const nodes = buildSortableTree<Item>([{ name: 'Repeat', children: [{ name: 'A' }] }, { name: 'B' }], options);

        const moved = moveSortableTreeNodeToIndex(nodes, nodes[0].id, nodes[0].id, 0);

        expect(restore(moved)).toEqual([{ name: 'Repeat', children: [{ name: 'A' }] }, { name: 'B' }]);
    });

    it('uses caller-provided stable keys for nodes', () => {
        const itemA = { name: 'A' };
        const itemB = { name: 'B' };
        const nodes = buildSortableTree<Item>([itemA, itemB], {
            ...options,
            getKey: item => `item:${item.name}`,
        });

        expect(nodes.map(node => node.id)).toEqual(['item:A', 'item:B']);
    });
});
