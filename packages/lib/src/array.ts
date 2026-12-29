/**
 * Array utility functions
 */

/**
 * Input that can be normalized to a Set (single value, array, or iterable).
 */
export type SelectionInput<T> = T | T[] | Iterable<T>;

/**
 * Normalizes a single value, array, or iterable to a Set. null/undefined → empty Set.
 */
export function toSet<T>(keys: SelectionInput<T> | null | undefined): Set<T> {
    if (keys == null) {
        return new Set();
    }

    if (typeof keys === 'string' || typeof keys === 'number') {
        return new Set([keys]);
    }

    return new Set(keys as Iterable<T>);
}
