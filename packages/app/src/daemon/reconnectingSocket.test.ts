import { describe, expect, it, vi } from 'vitest';

import { ReconnectingSocket } from './reconnectingSocket';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('ReconnectingSocket', () => {
    it('refreshes a 401 once and stops a forbidden connection until credentials change', async () => {
        const connect = vi.fn(async () => false);
        const diagnose = vi.fn(async () => 401);
        const refreshToken = vi.fn(async () => true);
        const lifecycle = new ReconnectingSocket({ connect, diagnose, refreshToken, minDelay: 1, maxDelay: 8 });
        void lifecycle.run();
        await settle();
        expect(connect).toHaveBeenCalledTimes(2);
        expect(refreshToken).toHaveBeenCalledTimes(1);
        lifecycle.wake();
        await settle();
        expect(connect).toHaveBeenCalledTimes(2);
        diagnose.mockResolvedValue(403);
        lifecycle.setToken();
        await settle();
        expect(connect).toHaveBeenCalledTimes(3);
        expect(refreshToken).toHaveBeenCalledTimes(1);
        lifecycle.close();
    });

    it('gives replacement credentials their own refresh attempt', async () => {
        const refreshToken = vi.fn(async () => true);
        const connect = vi.fn(async () => false);
        const lifecycle = new ReconnectingSocket({
            connect,
            diagnose: async () => 401,
            refreshToken,
            minDelay: 1,
            maxDelay: 8,
        });
        void lifecycle.run();
        await settle();
        lifecycle.setToken();
        await settle();
        expect(refreshToken).toHaveBeenCalledTimes(2);
        expect(connect).toHaveBeenCalledTimes(4);
        lifecycle.close();
    });

    it('ignores an auth refusal obtained before credentials changed', async () => {
        let diagnose: (status: number) => void = () => undefined;
        const connect = vi.fn(async () => false);
        const lifecycle = new ReconnectingSocket({
            connect,
            diagnose: () =>
                new Promise<number>(resolve => {
                    diagnose = resolve;
                }),
            minDelay: 1,
            maxDelay: 8,
        });
        void lifecycle.run();
        await settle();
        lifecycle.setToken();
        diagnose(403);
        await settle();
        expect(connect).toHaveBeenCalledTimes(2);
        lifecycle.close();
        diagnose(403);
    });

    it('wakes a waiting connection immediately and leaves a healthy connection alone', async () => {
        let drop: (opened: boolean) => void = () => undefined;
        const connect = vi.fn(
            () =>
                new Promise<boolean>(resolve => {
                    drop = resolve;
                })
        );
        const lifecycle = new ReconnectingSocket({ connect, minDelay: 60_000, maxDelay: 60_000 });
        void lifecycle.run();
        lifecycle.setToken();
        expect(connect).toHaveBeenCalledTimes(1);
        drop(true);
        await settle();
        lifecycle.wake();
        await settle();
        expect(connect).toHaveBeenCalledTimes(2);
        lifecycle.close();
        drop(true);
    });
});
