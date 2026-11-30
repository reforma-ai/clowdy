import { describe, expect, test } from 'bun:test';

import { TtlCache } from '../src/lib/cache';

describe('TtlCache', () => {
    test('keeps an answer that is undefined for its time, as it keeps any other', async () => {
        let now = 0;
        let loads = 0;
        const cache = new TtlCache<string | undefined>({ now: () => now });
        const load = async () => {
            loads++;

            return { value: undefined, keepMs: 1000 };
        };

        await cache.get('gh', load);
        now = 999;
        await cache.get('gh', load);

        const whileKept = loads;

        now = 1000;
        await cache.get('gh', load);

        expect([whileKept, loads]).toEqual([1, 2]);
    });
    test('invalidating an in-flight read prevents it replacing a newer answer', async () => {
        const cache = new TtlCache<string>();
        let finish!: (value: { value: string; keepMs: number }) => void;
        const old = cache.get(
            'pr',
            () =>
                new Promise(resolve => {
                    finish = resolve;
                })
        );
        cache.delete('pr');
        const fresh = await cache.get('pr', async () => ({ value: 'created', keepMs: 1000 }));
        finish({ value: 'absent', keepMs: 1000 });
        await old;
        expect([fresh, await cache.get('pr', async () => ({ value: 'wrong', keepMs: 1000 }))]).toEqual([
            'created',
            'created',
        ]);
    });
});
