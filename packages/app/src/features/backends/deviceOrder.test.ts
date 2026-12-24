import { afterEach, describe, expect, it } from 'vitest';

import { DeviceOrder, deviceOrder } from './deviceOrder';

const memory = (initial: string | null = null) => {
    let data = initial;
    return {
        getItem: () => data,
        setItem: (_key: string, value: string) => {
            data = value;
        },
    };
};

afterEach(() => deviceOrder.reset());

describe('device order', () => {
    it('ignores corrupt or duplicate stored values and preserves default order when empty', () => {
        expect(new DeviceOrder().order).toEqual([]);
        expect(new DeviceOrder(memory('not json')).order).toEqual([]);
        expect(new DeviceOrder(memory('["m2","","m2","m1",42]')).order).toEqual(['m2', 'm1']);

        const items = [{ id: 'a' }, { id: 'b' }];
        expect(new DeviceOrder().sort(items, item => item.id)).toEqual(items);
    });

    it('sorts ordered devices before unordered ones and supports alias fallback', () => {
        const storage = memory();
        const order = new DeviceOrder(storage);
        order.setOrder([{ primaryKey: 'ssh:env_2' }, { primaryKey: 'm1' }]);

        const sorted = new DeviceOrder(storage).sort(
            [
                { name: 'Cloud 1', keys: ['m1'] },
                { name: 'New Cloud', keys: ['m3'] },
                { name: 'Docker 2', keys: ['m2', 'ssh:env_2'] },
            ],
            item => item.keys
        );

        expect(sorted.map(item => item.name)).toEqual(['Docker 2', 'Cloud 1', 'New Cloud']);
    });

    it('preserves hidden keys in their relative slots and replaces migrated aliases on save', () => {
        const storage = memory();
        const order = new DeviceOrder(storage);
        order.setOrder([{ primaryKey: 'ssh:env_2' }, { primaryKey: 'm_hidden' }, { primaryKey: 'm1' }]);

        order.setOrder([{ primaryKey: 'm1' }, { primaryKey: 'm2', aliases: ['ssh:env_2'] }]);

        expect(new DeviceOrder(storage).order).toEqual(['m1', 'm2', 'm_hidden']);
        order.reset();
        expect(new DeviceOrder(storage).order).toEqual([]);
    });
});
