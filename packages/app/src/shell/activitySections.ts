import type { ActivityEntry } from '../stores/ActivityStore';

/**
 * Parts a Space's tree of entries (parents before their children) into the ones that wait for the user and the rest.
 * A parent shown only as context stays while something is left inside it, and a row whose parent moved out takes its place.
 */
export function splitWaitingEntries(entries: readonly ActivityEntry[]): {
    waiting: ActivityEntry[];
    rest: ActivityEntry[];
} {
    const waiting: ActivityEntry[] = [];
    const rest: ActivityEntry[] = [];
    const ancestors: Array<{ depth: number; kept: boolean }> = [];

    for (const [index, entry] of entries.entries()) {
        const depth = entry.depth ?? 0;
        while (ancestors.length > 0 && ancestors[ancestors.length - 1].depth >= depth) ancestors.pop();

        const kept = !entry.attention && (!entry.context || hasRestInside(entries, index));
        if (entry.attention) waiting.push({ ...entry, depth: 0 });
        else if (kept) rest.push({ ...entry, depth: ancestors.filter(ancestor => ancestor.kept).length });

        ancestors.push({ depth, kept });
    }

    return { waiting, rest };
}

function hasRestInside(entries: readonly ActivityEntry[], index: number): boolean {
    const depth = entries[index].depth ?? 0;
    for (const entry of entries.slice(index + 1)) {
        if ((entry.depth ?? 0) <= depth) return false;
        if (!entry.context && !entry.attention) return true;
    }
    return false;
}
