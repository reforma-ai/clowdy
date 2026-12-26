/**
 * `current` with the items of `wanted` in the order asked for, in the places those items held; the others do not move. So a list that shows only some of the items (one
 * Organization's) can be put in order without touching the rest. An item that `current` does not have is left out.
 */
export function placeInOrder(current: readonly string[], wanted: readonly string[]): string[] {
    const known = new Set(current);
    const next = [...new Set(wanted)].filter(id => known.has(id));
    const moved = new Set(next);

    return current.map(id => (moved.has(id) ? next.shift()! : id));
}
