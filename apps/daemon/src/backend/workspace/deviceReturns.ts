import { MAX_ACTOR_REQUESTS, MAX_TUNNEL_REQUESTS, MAX_USER_REQUESTS } from './wire';

/**
 * How long a request waits for a device whose connection just ended. A daemon or this backend restarts in less, and a client gives a socket
 * 10 s to open.
 */
export const DEVICE_RETURN_MS = 7_000;

interface Waiter {
    machineId: string;
    userId: string;
    wake: () => void;
}

/**
 * Devices that are most likely on their way back: the ones that just left, and every one right after this backend started, since its last stop
 * cut them all off. A request to one of them waits for it, so its client is connected the moment the device is, instead of at its next retry.
 */
export class DeviceReturns {
    private readonly startedAt = Date.now();
    private readonly leftAt = new Map<string, number>();
    private readonly waiting = new Set<Waiter>();

    left(machineId: string): void {
        const now = Date.now();
        for (const [id, at] of this.leftAt) if (now - at >= DEVICE_RETURN_MS) this.leftAt.delete(id);
        this.leftAt.set(machineId, now);
    }

    /** The device is back, or will not come back: what waits for it goes on now. */
    settle(machineId: string): void {
        this.leftAt.delete(machineId);
        for (const waiter of [...this.waiting]) if (waiter.machineId === machineId) waiter.wake();
    }

    /** Resolves once the device may be asked again, whether it came back or not; at once when it is not expected. */
    wait(machineId: string, userId: string, signal: AbortSignal): Promise<void> {
        const ms = (this.leftAt.get(machineId) ?? this.startedAt) + DEVICE_RETURN_MS - Date.now();
        if (ms <= 0 || signal.aborted || this.full(machineId, userId)) return Promise.resolve();
        return new Promise(resolve => {
            const wake = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', wake);
                this.waiting.delete(waiter);
                resolve();
            };
            const waiter: Waiter = { machineId, userId, wake };
            const timer = setTimeout(wake, Math.min(ms, DEVICE_RETURN_MS));
            signal.addEventListener('abort', wake, { once: true });
            this.waiting.add(waiter);
        });
    }

    stop(): void {
        for (const { wake } of [...this.waiting]) wake();
    }

    /** As many wait as may be open once the device is back: more would only wait to be refused. */
    private full(machineId: string, userId: string): boolean {
        let forUser = 0;
        let forActor = 0;
        for (const waiter of this.waiting) {
            if (waiter.userId !== userId) continue;
            forUser++;
            if (waiter.machineId === machineId) forActor++;
        }
        return (
            this.waiting.size >= MAX_TUNNEL_REQUESTS || forUser >= MAX_USER_REQUESTS || forActor >= MAX_ACTOR_REQUESTS
        );
    }
}
