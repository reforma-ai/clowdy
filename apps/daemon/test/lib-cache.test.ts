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

    test('getStaleWhileRevalidate returns kept value immediately while running one shared background refresh', async () => {
        let now = 0;
        let loads = 0;
        let finish!: (value: { value: string; keepMs: number }) => void;
        const cache = new TtlCache<string>({ now: () => now });

        expect(
            await cache.getStaleWhileRevalidate(
                'k',
                async () => {
                    loads++;
                    return { value: 'v1', keepMs: 1000 };
                },
                { staleMs: 5000 }
            )
        ).toBe('v1');

        // Past fresh window (1000), within stale window (6000): returns v1 immediately and starts one refresh.
        now = 1500;
        const load2 = () => {
            loads++;
            return new Promise<{ value: string; keepMs: number }>(resolve => {
                finish = resolve;
            });
        };
        const [a, b] = await Promise.all([
            cache.getStaleWhileRevalidate('k', load2, { staleMs: 5000 }),
            cache.getStaleWhileRevalidate('k', load2, { staleMs: 5000 }),
        ]);
        expect([a, b, loads]).toEqual(['v1', 'v1', 2]);

        finish({ value: 'v2', keepMs: 1000 });
        await cache.refreshing('k');

        expect(
            await cache.getStaleWhileRevalidate(
                'k',
                async () => {
                    loads++;
                    return { value: 'v3', keepMs: 1000 };
                },
                { staleMs: 5000 }
            )
        ).toBe('v2');
        expect(loads).toBe(2);
    });

    test('getStaleWhileRevalidate respects explicit staleMs: 0 and drops stale values on clear/delete', async () => {
        let now = 0;
        let loads = 0;
        const cache = new TtlCache<string>({ now: () => now });

        await cache.getStaleWhileRevalidate(
            'no-stale',
            async () => {
                loads++;
                return { value: 'err', keepMs: 500, staleMs: 0 };
            },
            { staleMs: 5000 }
        );
        now = 600;
        expect(
            await cache.getStaleWhileRevalidate(
                'no-stale',
                async () => {
                    loads++;
                    return { value: 'ok', keepMs: 1000 };
                },
                { staleMs: 5000 }
            )
        ).toBe('ok');
        expect(loads).toBe(2);

        // Explicit clear drops both fresh and stale entries.
        cache.clear();
        expect(cache.peekStale('no-stale')).toBeUndefined();
    });
});
