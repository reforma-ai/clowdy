const OPEN = 1;
const DEFAULT_PING_INTERVAL_MS = 25_000;
const DEFAULT_PING_TIMEOUT_MS = 10_000;

export interface HeartbeatSocket {
    readonly readyState: number;
    ping?: () => void;
    terminate?: () => void;
    close: (code?: number, reason?: string) => void;
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
}

export interface HeartbeatOptions {
    intervalMs?: number;
    timeoutMs?: number;
    now?: () => number;
    setInterval?: (callback: () => void, ms: number) => ReturnType<typeof globalThis.setInterval>;
    clearInterval?: (timer: ReturnType<typeof globalThis.setInterval>) => void;
}

/**
 * Sends periodic WebSocket pings so a half-open connection after laptop sleep or a network switch closes promptly
 * instead of sitting silent until the OS TCP timeout expires.
 */
export function startSocketHeartbeat(
    socket: HeartbeatSocket,
    options: HeartbeatOptions = {}
): { activity: () => void; stop: () => void } {
    if (typeof socket.ping !== 'function') {
        return { activity: () => undefined, stop: () => undefined };
    }

    const intervalMs = options.intervalMs ?? DEFAULT_PING_INTERVAL_MS;
    const timeoutMs = options.timeoutMs ?? DEFAULT_PING_TIMEOUT_MS;
    const tickMs = Math.max(1, Math.min(intervalMs, Math.floor(timeoutMs / 2)));
    const sleepGapMs = Math.max(timeoutMs * 2, tickMs * 4);
    const now = options.now ?? Date.now;
    const scheduleInterval = options.setInterval ?? globalThis.setInterval;
    const cancelInterval = options.clearInterval ?? globalThis.clearInterval;

    let stopped = false;
    let lastActivityAt = now();
    let lastTickAt = lastActivityAt;
    let awaitingPongAt: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const activity = () => {
        awaitingPongAt = undefined;
        lastActivityAt = now();
    };

    const fail = (reason: string) => {
        stop();
        try {
            if (typeof socket.terminate === 'function') socket.terminate();
            else socket.close(4000, reason);
        } catch {
            // Closed already.
        }
    };

    const sendPing = (timestamp: number) => {
        try {
            socket.ping?.();
            awaitingPongAt = timestamp;
        } catch {
            fail('Heartbeat failed');
        }
    };

    const tick = () => {
        if (stopped || socket.readyState !== OPEN) return;
        const current = now();
        const gap = current - lastTickAt;
        lastTickAt = current;

        if (gap >= sleepGapMs) {
            // Wall-clock jumped across OS sleep: send one fresh ping immediately on wake instead of timing out or waiting a full interval.
            sendPing(current);
            return;
        }

        if (awaitingPongAt !== undefined) {
            if (current - awaitingPongAt >= timeoutMs) {
                fail('Heartbeat timed out');
            }
            return;
        }

        if (current - lastActivityAt >= intervalMs) {
            sendPing(current);
        }
    };

    const stop = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== undefined) cancelInterval(timer);
        timer = undefined;
        socket.removeEventListener?.('pong', activity);
    };

    socket.addEventListener?.('pong', activity);
    timer = scheduleInterval(tick, tickMs);
    timer?.unref?.();

    return { activity, stop };
}
