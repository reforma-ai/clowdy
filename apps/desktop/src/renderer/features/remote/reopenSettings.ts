import type { RemoteBridge } from '../../../shared/remote';

/**
 * Choosing another environment (or leaving one) reloads the window against its daemon, and the reload shuts the Settings window, which lives in memory. The Environments page
 * writes down that it was open before it asks, so the page that loads next opens it again, once: the person who pressed Connect or Trust and connect sees what became of it.
 */
export const REOPEN_SETTINGS_KEY = 'clowdy.reopenSettings';

/** How long a note stays good. A connect may take its time (the SSH handshake), and a note that outlives that belongs to a reload nobody asked for. */
export const REOPEN_SETTINGS_TTL_MS = 60_000;

type Page = 'environments';

interface Note {
    page: Page;
    at: number;
}

function storageOf(): Storage | undefined {
    try {
        return globalThis.sessionStorage;
    } catch {
        // A page that may not touch its storage reopens nothing.
        return undefined;
    }
}

/** Writes down that Settings > Environments was open. */
export function rememberReopen(storage: Storage | undefined = storageOf(), now: number = Date.now()): void {
    const note: Note = { page: 'environments', at: now };

    try {
        storage?.setItem(REOPEN_SETTINGS_KEY, JSON.stringify(note));
    } catch {
        // Nothing to write to: the window comes back without Settings.
    }
}

/** Takes the note back: the call that was to reload the window failed, so nothing will. */
export function forgetReopen(storage: Storage | undefined = storageOf()): void {
    try {
        storage?.removeItem(REOPEN_SETTINGS_KEY);
    } catch {
        // See `rememberReopen`.
    }
}

/**
 * What to open once at the start of a page: the page Settings was on, when a fresh note says so. The note is read once and removed, so a later reload (the person's own, an update)
 * opens nothing; a note that is old, or is not one, is removed and opens nothing.
 */
export function takeReopen(storage: Storage | undefined = storageOf(), now: number = Date.now()): Page | undefined {
    if (!storage) return undefined;

    let raw: string | null;

    try {
        raw = storage.getItem(REOPEN_SETTINGS_KEY);
        storage.removeItem(REOPEN_SETTINGS_KEY);
    } catch {
        return undefined;
    }

    if (raw === null) return undefined;

    try {
        const note = JSON.parse(raw) as Partial<Note> | null;

        return note?.page === 'environments' &&
            typeof note.at === 'number' &&
            now - note.at >= 0 &&
            now - note.at <= REOPEN_SETTINGS_TTL_MS
            ? note.page
            : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The bridge as the Environments page calls it: what changes the active environment writes the note before it asks (the window may reload before the answer is back), and takes it
 * back when the main process refuses. A success keeps it, since the reload that follows is what reads it.
 */
export function reopeningSettings(bridge: RemoteBridge): RemoteBridge {
    const guard =
        <Args extends unknown[]>(call: (...args: Args) => Promise<void>) =>
        async (...args: Args): Promise<void> => {
            rememberReopen();

            try {
                await call(...args);
            } catch (error) {
                forgetReopen();
                throw error;
            }
        };

    return {
        ...bridge,
        remove: guard(bridge.remove),
        connect: guard(bridge.connect),
        disconnect: guard(bridge.disconnect),
        trust: guard(bridge.trust),
    };
}
