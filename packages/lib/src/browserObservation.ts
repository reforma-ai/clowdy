import type { BrowserAction, BrowserResult } from '@clowdy/protocol';
import type { BrowserSnapshot } from './browserObservation/snapshot';

/** Commands are relative to the granted page; a session names an attached child target. */
export interface BrowserObservationHost {
    send(method: string, params?: object, session?: string): Promise<any>;
    getTitle(): string;
    getURL(): string;
    getUserAt?(): number;
}

/** Page observation is independent of the native view and of the hosted viewer's stream. */
export async function observeBrowserPage(
    snapshot: BrowserSnapshot,
    host: BrowserObservationHost,
    action: Extract<BrowserAction, { type: 'observe' }>,
    check: () => void
): Promise<BrowserResult> {
    check();
    const text = await snapshot.observe(
        async (method, params, session) => {
            // A takeover must stop further commands as well as suppress the late result.
            check();
            const result = await host.send(method, params, session);
            check();
            return result;
        },
        host.getTitle(),
        host.getURL(),
        action.mode,
        action.full
    );
    check();
    const userAt = host.getUserAt?.() ?? 0;
    return {
        url: host.getURL(),
        title: host.getTitle(),
        generation: snapshot.generation,
        text,
        ...(userAt && { userActiveMs: Date.now() - userAt }),
    };
}

export { BrowserSnapshot } from './browserObservation/snapshot';
