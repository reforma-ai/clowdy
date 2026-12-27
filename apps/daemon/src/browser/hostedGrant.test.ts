import { expect, test } from 'bun:test';

import { SharedHostedGrant } from './hostedGrant';

import type { CloudExecutionGrant } from '../actor';

test('initiates once synchronously and retains presentation beyond execution finish', async () => {
    let acquired = 0;
    let released = 0;
    const grant = { release: () => released++ } as unknown as CloudExecutionGrant;
    const shared = new SharedHostedGrant(() => {
        acquired++;
        return Promise.resolve(grant);
    });
    expect(acquired).toBe(1);
    const view = shared.retain();
    expect(await view.ready).toBe(grant);
    shared.releaseExecution();
    shared.releaseExecution();
    expect(released).toBe(0);
    view.release();
    view.release();
    expect(released).toBe(1);
    expect(() => shared.retain()).toThrow();
});

test('releases late acquisition after execution ended without presentation', async () => {
    let complete!: (grant: CloudExecutionGrant) => void;
    let released = 0;
    const shared = new SharedHostedGrant(
        () =>
            new Promise(resolve => {
                complete = resolve;
            })
    );
    shared.releaseExecution();
    complete({ release: () => released++ } as unknown as CloudExecutionGrant);
    await shared.ready;
    expect(released).toBe(1);
});
