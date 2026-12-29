/**
 * The preferences of the person that follow their account to every device. Each stays in `localStorage`, where its store reads it as before: the app starts at once,
 * and works offline and signed out. `accountPreferences.ts` sends the changed ones to the account and puts the ones changed elsewhere in their place.
 *
 * A preference belongs here when its right value depends on the person. One that depends on the screen or the hardware (a panel's width, what is open, the
 * microphone) is not registered and stays on its device.
 */
export interface FollowedPreference {
    /** Its name in the account. */
    name: string;
    /** Its key in `localStorage`. */
    key: string;
    /** Kept as plain text and not as JSON. */
    isText: boolean;
    /** Whether the value kept here is a choice of the person, to give to an account that has none. */
    isOffered: (value: unknown) => boolean;
    /** Has its store read it again, after the account or another window changed it. */
    reload: () => void;
}

const PREFIX = 'clowdy:';
const followed = new Map<string, FollowedPreference>();
const listeners = new Set<(preference: FollowedPreference) => void>();
let isTaking = false;

/** Registers preferences by their `localStorage` keys (`clowdy:<name>`), all read by one `reload`. */
export function followPreferences(
    keys: readonly string[],
    reload: () => void,
    { isText = false, isOffered = () => true }: Partial<Pick<FollowedPreference, 'isText' | 'isOffered'>> = {}
): void {
    for (const key of keys) followed.set(key, { name: key.slice(PREFIX.length), key, isText, isOffered, reload });
}

export function followedPreferences(): FollowedPreference[] {
    return [...followed.values()];
}

/** Hears of each change made here by the person. One taken from the account is not. */
export function onPreferenceChosen(listener: (preference: FollowedPreference) => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Says that a key of `localStorage` was written with another value. `writeStored` does it; a store that writes by itself calls it. */
export function preferenceWritten(key: string): void {
    const preference = isTaking ? undefined : followed.get(key);
    if (preference) for (const listener of listeners) listener(preference);
}

/** The person's choice, or `undefined` when they made none here. */
export function chosenPreference({ key, isText }: FollowedPreference): unknown {
    try {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return undefined;
        return isText ? raw : (JSON.parse(raw) as unknown);
    } catch {
        return undefined;
    }
}

/** Keeps a value here that nobody has just chosen, to give to an account that has none (`onlyIfUnset`). */
export function offerPreference(key: string, value: unknown): void {
    const preference = followed.get(key);
    if (preference) takePreference(preference, value);
}

/** Puts the account's value in place of the one kept here. Each store checks what it reads, so a value from a newer app does no harm. */
export function takePreference(preference: FollowedPreference, value: unknown): void {
    if (preference.isText && typeof value !== 'string') return;

    isTaking = true;
    try {
        window.localStorage.setItem(preference.key, preference.isText ? (value as string) : JSON.stringify(value));
        preference.reload();
    } catch {
        // Storage is a convenience: a full or blocked one must not break the app.
    } finally {
        isTaking = false;
    }
}

/** Follows the other windows of the app, which share this storage. */
export function followOtherWindows(): () => void {
    const onStorage = ({ key }: StorageEvent) => {
        const preference = key === null ? undefined : followed.get(key);
        if (!preference) return;

        isTaking = true;
        try {
            preference.reload();
        } finally {
            isTaking = false;
        }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
}
