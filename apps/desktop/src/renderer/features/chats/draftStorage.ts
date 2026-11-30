import { toast } from '@clowdy/components/Toast';

import type { KeyValueStorage } from '../../stores/storage';

let warned = false;

/** Reports a failed write: the current draft is in memory but reload may show an older version. */
export function saveDraftStorage(storage: KeyValueStorage | undefined, key: string, value: unknown): boolean {
    try {
        if (!storage) throw new Error('Storage unavailable');
        const raw = JSON.stringify(value);
        storage.setItem(key, raw);
        if (storage.getItem(key) !== raw) throw new Error('Storage unavailable');
        warned = false;
        return true;
    } catch {
        if (!warned) {
            warned = true;
            toast.error({ message: 'Draft could not be saved; reloading may restore older content or lose changes' });
        }
        return false;
    }
}
