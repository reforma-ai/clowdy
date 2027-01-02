const KEY = 'clowdy:announced-runs';
/** More than the list of one person carries. */
const MAX_KEPT = 500;

function read(): string[] {
    try {
        const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
        return Array.isArray(kept) ? kept.filter(item => typeof item === 'string') : [];
    } catch {
        return [];
    }
}

function claim(keys: readonly string[]): Set<string> {
    const kept = read();
    const known = new Set(kept);
    const fresh = keys.filter(key => !known.has(key));
    try {
        if (fresh.length > 0) localStorage.setItem(KEY, JSON.stringify([...kept, ...fresh].slice(-MAX_KEPT)));
    } catch {
        // Without storage each window speaks for itself.
    }
    return new Set(fresh);
}

/** Takes what is to be announced for this window. Every other window of the app on this computer gets none of it. */
export async function claimAnnouncements(keys: readonly string[]): Promise<Set<string>> {
    return navigator.locks ? navigator.locks.request(KEY, () => claim(keys)) : claim(keys);
}
