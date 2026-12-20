import { expect, it, vi } from 'vitest';

import { watchGitHubChanges } from './watchGitHubChanges';

import type { Transport } from '../daemon/transport';

it('resnapshots and refreshes after the event cursor is no longer retained', async () => {
    vi.useFakeTimers();
    let onStatus: Parameters<Transport['subscribe']>[2] | undefined;
    const refresh = vi.fn();
    const changed = vi.fn();
    const unsubscribe = vi.fn();
    const snapshot = vi.fn().mockResolvedValueOnce({ cursor: 30 }).mockResolvedValueOnce({ cursor: 70 });
    const subscribe = vi.fn(
        (_: number, _onEvent: Parameters<Transport['subscribe']>[1], status: Parameters<Transport['subscribe']>[2]) => {
            onStatus = status;
            return unsubscribe;
        }
    );
    const stop = watchGitHubChanges({ getRootSnapshot: snapshot, subscribe } as unknown as Transport, refresh, changed);
    try {
        await vi.advanceTimersByTimeAsync(0);
        expect(subscribe.mock.calls[0]?.[0]).toBe(30);
        expect(refresh).toHaveBeenCalledTimes(1);
        onStatus?.('resync');
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1000);
        expect(subscribe.mock.calls[1]?.[0]).toBe(70);
        expect(changed).toHaveBeenCalledTimes(1);
    } finally {
        stop();
        vi.useRealTimers();
    }
});
