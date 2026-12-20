import { expect, it, vi } from 'vitest';

import { requestPreview } from './previewRequests';

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

it('shares a pending read, cancels queued work and aborts an abandoned active read', async () => {
    const scope = {};
    let firstSignal: AbortSignal | undefined;
    const first = vi.fn((signal: AbortSignal) => {
        firstSignal = signal;
        return new Promise<Blob>((_resolve, reject) =>
            signal.addEventListener('abort', () => reject(new Error('aborted')))
        );
    });
    const second = vi.fn(async () => new Blob(['ok']));
    const abandoned = vi.fn(async () => new Blob(['never']));
    const a = requestPreview(scope, 'same', first);
    const shared = requestPreview(scope, 'same', first);
    const b = requestPreview(scope, 'next', second);
    const c = requestPreview(scope, 'cancelled', abandoned);
    c.cancel();
    await tick();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    a.cancel();
    expect(firstSignal?.aborted).toBe(false);
    shared.cancel();
    await expect(b.promise).resolves.toEqual(new Blob(['ok']));
    expect(firstSignal?.aborted).toBe(true);
    expect(abandoned).not.toHaveBeenCalled();
});
