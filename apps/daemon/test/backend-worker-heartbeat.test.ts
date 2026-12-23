import { afterEach, describe, expect, it } from 'bun:test';

import { type HeartbeatSocket, startSocketHeartbeat } from '../src/backend/worker/heartbeat';

function fakeSocket() {
    const listeners = new Map<string, Set<() => void>>();
    let pings = 0;
    let terminated = 0;
    let closed: { code?: number; reason?: string } | undefined;

    const socket: HeartbeatSocket = {
        readyState: 1,
        ping() {
            pings++;
        },
        terminate() {
            terminated++;
        },
        close(code?: number, reason?: string) {
            closed = { code, reason };
        },
        addEventListener(type: string, listener: () => void) {
            let set = listeners.get(type);
            if (!set) {
                set = new Set();
                listeners.set(type, set);
            }
            set.add(listener);
        },
        removeEventListener(type: string, listener: () => void) {
            listeners.get(type)?.delete(listener);
        },
    };

    return {
        socket,
        pings: () => pings,
        terminated: () => terminated,
        closed: () => closed,
        emitPong: () => {
            for (const listener of listeners.get('pong') ?? []) listener();
        },
    };
}

describe('startSocketHeartbeat', () => {
    const stops: Array<() => void> = [];

    afterEach(() => {
        for (const stop of stops.splice(0)) stop();
    });

    function createTicker() {
        let tickFn: (() => void) | undefined;
        return {
            setInterval: (fn: () => void) => {
                tickFn = fn;
                return 1 as unknown as ReturnType<typeof setInterval>;
            },
            clearInterval: () => {
                tickFn = undefined;
            },
            tick: () => tickFn?.(),
        };
    }

    it('terminates a silent socket when pong misses the timeout, and re-arms across a sleep jump', () => {
        let clock = 0;
        const fake = fakeSocket();
        const ticker = createTicker();
        const heartbeat = startSocketHeartbeat(fake.socket, {
            intervalMs: 40,
            timeoutMs: 20,
            now: () => clock,
            setInterval: ticker.setInterval,
            clearInterval: ticker.clearInterval,
        });
        stops.push(heartbeat.stop);

        // Advance past idle interval: first ping sent.
        clock = 50;
        ticker.tick();
        expect(fake.pings()).toBe(1);

        // Pong clears the pending ping and avoids termination.
        fake.emitPong();
        expect(fake.terminated()).toBe(0);

        // Trigger a second ping, then simulate OS sleep jump > sleepGapMs (40ms): re-arms instead of terminating immediately.
        clock = 100;
        ticker.tick();
        const pingsBeforeWake = fake.pings();
        expect(pingsBeforeWake).toBe(2);
        clock = 60_000;
        ticker.tick();
        expect(fake.pings()).toBe(3);
        expect(fake.terminated()).toBe(0);

        // Without a pong after wake, advancing past timeoutMs terminates the dead socket.
        clock = 60_030;
        ticker.tick();
        expect(fake.terminated()).toBe(1);
    });

    it('sends an immediate ping after an OS sleep jump even when no ping was in flight', () => {
        let clock = 0;
        const fake = fakeSocket();
        const ticker = createTicker();
        const heartbeat = startSocketHeartbeat(fake.socket, {
            intervalMs: 1000,
            timeoutMs: 20,
            now: () => clock,
            setInterval: ticker.setInterval,
            clearInterval: ticker.clearInterval,
        });
        stops.push(heartbeat.stop);

        // Sleep jump > sleepGapMs (40ms) but < intervalMs (1000ms) still triggers a wake probe right away.
        expect(fake.pings()).toBe(0);
        clock = 100;
        ticker.tick();
        expect(fake.pings()).toBe(1);
        expect(fake.terminated()).toBe(0);
    });
});
