import { expect, test } from 'bun:test';

import { Slots } from '../src/lib/slots';

test('runs at most its size at once and the rest in the order they came, a failure freeing its slot', async () => {
    const slots = new Slots(2);
    const started: number[] = [];
    let running = 0;
    let most = 0;
    const releases: Array<() => void> = [];
    const work = (n: number, fail = false) =>
        slots.run(async () => {
            started.push(n);
            running++;
            most = Math.max(most, running);
            await new Promise<void>(resolve => releases.push(resolve));
            running--;
            if (fail) throw new Error(`work ${n} failed`);
            return n;
        });

    const all = [work(1, true), work(2), work(3), work(4)];

    await Bun.sleep(0);
    expect(started).toEqual([1, 2]);

    releases.shift()?.();
    await expect(all[0]).rejects.toThrow('work 1 failed');
    await Bun.sleep(0);
    expect(started).toEqual([1, 2, 3]);

    while (releases.length > 0 || started.length < 4) {
        releases.shift()?.();
        await Bun.sleep(0);
    }

    expect(await Promise.all(all.slice(1))).toEqual([2, 3, 4]);
    expect(most).toBe(2);
});
