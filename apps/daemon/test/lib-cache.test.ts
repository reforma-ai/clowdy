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
    test('clearing forgets what is kept and does not keep a read that was under way', async () => {
        const cache = new TtlCache<string>();
        let finish!: (value: { value: string; keepMs: number }) => void;

        await cache.get('kept', async () => ({ value: 'old', keepMs: 1000 }));

        const underWay = cache.get(
            'slow',
            () =>
                new Promise(resolve => {
                    finish = resolve;
                })
        );

        cache.clear();
        finish({ value: 'before the change', keepMs: 1000 });
        await underWay;

        expect([cache.peek('kept'), cache.peek('slow')]).toEqual([undefined, undefined]);
        expect(await cache.get('slow', async () => ({ value: 'after the change', keepMs: 1000 }))).toBe(
            'after the change'
        );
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

    test('a value held past its time is only for peekStale, and goes with clear', async () => {
        let now = 0;
        const cache = new TtlCache<string>({ now: () => now });
        await cache.get('k', async () => ({ value: 'v1', keepMs: 1000, staleMs: 5000 }));

        now = 1500;
        expect([cache.peek('k'), cache.peekStale('k')]).toEqual([undefined, 'v1']);
        expect(await cache.get('k', async () => ({ value: 'v2', keepMs: 1000, staleMs: 5000 }))).toBe('v2');

        now = 8000;
        expect(cache.peekStale('k')).toBeUndefined();

        await cache.get('k', async () => ({ value: 'v3', keepMs: 1000, staleMs: 5000 }));
        cache.clear();
        expect(cache.peekStale('k')).toBeUndefined();
    });
});
