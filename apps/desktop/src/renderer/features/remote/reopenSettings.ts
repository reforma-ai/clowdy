import type { RemoteBridge, RemoteState } from '../../../shared/remote';

/**
 * Choosing another environment (or leaving one) reloads the window against its daemon, and the reload shuts the Settings window, which lives in memory. The Environments page
 * writes down that it was open before it asks, so the page that loads next opens it again, once: the person who pressed Connect or Trust and connect sees what became of it.
 */
export const REOPEN_SETTINGS_KEY = 'clowdy.reopenSettings';

/** A first install can include a five-minute download and a five-minute SSH operation before the window reloads. */
export const REOPEN_SETTINGS_TTL_MS = 12 * 60_000;

type Page = 'environments';

interface Note {
    page: Page;
    at: number;
    id?: string;
    operation?: 'install';
}

// Pending calls can fail out of order. Keep their predecessors until all have settled,
// so a later failure cannot restore a note belonging to an earlier failed call.
const pendingNotes = new Map<string, { previous: string | null; failed: boolean }>();
const invalidatedNotes = new Set<string>();
let pendingCalls = 0;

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
 * Reopen Settings after an environment change. Keep the note across reloads during installation, then consume it on the final reload.
 */
export function takeReopen(
    storage: Storage | undefined = storageOf(),
    now: number = Date.now(),
    keepWhileInstalling = false
): Page | undefined {
    if (!storage) return undefined;

    let raw: string | null;

    try {
        raw = storage.getItem(REOPEN_SETTINGS_KEY);
    } catch {
        return undefined;
    }

    if (raw === null) return undefined;

    try {
        const note = JSON.parse(raw) as Partial<Note> | null;

        const valid =
            note?.page === 'environments' &&
            typeof note.at === 'number' &&
            now - note.at >= 0 &&
            now - note.at <= REOPEN_SETTINGS_TTL_MS;
        if (!valid || !keepWhileInstalling) storage.removeItem(REOPEN_SETTINGS_KEY);
        return valid ? 'environments' : undefined;
    } catch {
        forgetReopen(storage);
        return undefined;
    }
}

/** A reloaded renderer no longer has the install call's rejection handler. */
export function installationReopen(
    state: RemoteState | undefined
): 'pending' | 'failed' | 'succeeded' | 'unknown' | undefined {
    const raw = readReopenNote();
    let current: 'pending' | 'failed' | 'succeeded' | 'unknown' | undefined;
    const candidates = new Set([
        raw,
        ...pendingNotes.keys(),
        ...Array.from(pendingNotes.values(), note => note.previous),
    ]);
    for (const candidate of candidates) {
        if (!candidate) continue;
        try {
            const note = JSON.parse(candidate) as Note;
            if (note?.operation !== 'install' || !note.id) continue;
            if (
                note.page !== 'environments' ||
                typeof note.at !== 'number' ||
                Date.now() - note.at < 0 ||
                Date.now() - note.at > REOPEN_SETTINGS_TTL_MS
            ) {
                if (candidate === raw) forgetReopen();
                continue;
            }
            const outcome = state?.installations?.[note.id] ?? 'unknown';
            if (candidate === raw) current = outcome;
            if (outcome === 'failed') {
                if (pendingCalls > 0) invalidatedNotes.add(candidate);
                const entry = pendingNotes.get(candidate);
                if (entry) entry.failed = true;
                if (readReopenNote() === candidate) {
                    let previous = entry?.previous ?? null;
                    while (
                        previous !== null &&
                        (pendingNotes.get(previous)?.failed || invalidatedNotes.has(previous))
                    ) {
                        previous = pendingNotes.get(previous)?.previous ?? null;
                    }
                    try {
                        if (previous === null) forgetReopen();
                        else storageOf()?.setItem(REOPEN_SETTINGS_KEY, previous);
                    } catch {
                        // Storage is optional.
                    }
                }
            }
        } catch {
            // Invalid notes are handled when they are read for reopening.
        }
    }
    return current;
}

export function watchInstallationReopen(
    bridge: RemoteBridge,
    initial: RemoteState | undefined,
    onReady?: (pending: boolean) => void
): () => void {
    let waiting = installationReopen(initial) === 'unknown';
    return bridge.onChange(state => {
        const outcome = installationReopen(state);
        if (waiting && (outcome === 'pending' || outcome === 'succeeded')) {
            waiting = false;
            onReady?.(outcome === 'pending');
        }
    });
}

function readReopenNote(): string | null {
    try {
        return storageOf()?.getItem(REOPEN_SETTINGS_KEY) ?? null;
    } catch {
        return null;
    }
}

/**
 * The bridge as the Environments page calls it: what changes the active environment writes the note before it asks (the window may reload before the answer is back), and takes it
 * back when the main process refuses. A success keeps it, since the reload that follows is what reads it.
 */
export function reopeningSettings(bridge: RemoteBridge): RemoteBridge {
    const guard =
        <Args extends unknown[]>(call: (...args: Args) => Promise<void>, install = false) =>
        async (...args: Args): Promise<void> => {
            const storage = storageOf();
            let previous: string | null = null;
            try {
                previous = storage?.getItem(REOPEN_SETTINGS_KEY) ?? null;
            } catch {
                // The action can still proceed without a note.
            }
            let written: string | null = null;
            const id = crypto.randomUUID();
            try {
                written = JSON.stringify({
                    page: 'environments',
                    at: Date.now(),
                    id,
                    ...(install && { operation: 'install' }),
                });
                storage?.setItem(REOPEN_SETTINGS_KEY, written);
            } catch {
                // The action can still proceed without a note.
                written = null;
            }
            if (written !== null) pendingNotes.set(written, { previous, failed: false });
            pendingCalls++;

            try {
                if (install) await (call as (...args: unknown[]) => Promise<void>)(...args, id);
                else await call(...args);
            } catch (error) {
                const note = written === null ? undefined : pendingNotes.get(written);
                if (note) note.failed = true;
                try {
                    if (written !== null && storage?.getItem(REOPEN_SETTINGS_KEY) === written) {
                        while (previous !== null && pendingNotes.get(previous)?.failed) {
                            previous = pendingNotes.get(previous)!.previous;
                        }
                        if (previous !== null && invalidatedNotes.has(previous)) previous = null;
                        if (previous === null) storage.removeItem(REOPEN_SETTINGS_KEY);
                        else storage.setItem(REOPEN_SETTINGS_KEY, previous);
                    }
                } catch {
                    // Storage is optional.
                }
                throw error;
            } finally {
                if (--pendingCalls === 0) {
                    pendingNotes.clear();
                    invalidatedNotes.clear();
                }
            }
        };

    return {
        ...bridge,
        remove: guard(bridge.remove),
        connect: guard(bridge.connect),
        disconnect: guard(bridge.disconnect),
        trust: guard(bridge.trust),
        install: guard(bridge.install, true),
        update: guard(bridge.update, true),
    };
}
