import type { WebContents } from 'electron';

/** A close succeeds only on destruction; a waiter fires after the renderer completes a refusal. */
/** For how long after a remote viewer's click, key or address a question the page asks is about that input. */
export const VIEWER_ANSWERS_MS = 5_000;

export function closeBrowserContents(contents: WebContents, waiters: Map<number, () => void>): Promise<boolean> {
    if (contents.isDestroyed()) return Promise.resolve(true);
    if (contents.debugger.isAttached()) throw new Error('Browser debugger is unavailable');
    if (waiters.has(contents.id)) throw new Error('Browser tab is already closing');
    return new Promise(resolve => {
        let settled = false;
        const finish = (closed: boolean) => {
            if (settled) return;
            settled = true;
            contents.removeListener('destroyed', destroyed);
            waiters.delete(contents.id);
            resolve(closed);
        };
        const destroyed = () => finish(true);
        waiters.set(contents.id, () => finish(false));
        contents.once('destroyed', destroyed);
        try {
            contents.close({ waitForBeforeUnload: true });
        } catch {
            // Once dispatch was attempted, an exception does not prove the page stayed open.
            if (contents.isDestroyed()) finish(true);
        }
    });
}

/** A prevented agent close is refused without opening a blocking native confirmation dialog. */
export function refuseAgentBeforeUnload(
    contents: WebContents,
    agentClosing: Set<number>,
    waiters: Map<number, () => void>
): boolean {
    if (!agentClosing.has(contents.id)) return false;
    const waiter = waiters.get(contents.id);
    setImmediate(() => {
        const finish = () => {
            if (waiters.get(contents.id) === waiter) waiter?.();
        };
        if (contents.isDestroyed()) return;
        try {
            // A rejected barrier does not prove the renderer has completed the refusal.
            // Keep the waiter and its owning quarantine until destruction.
            void contents.executeJavaScript('void 0').then(finish, () => undefined);
        } catch {
            // An unavailable renderer likewise leaves the close outcome unknown.
        }
    });
    return true;
}
