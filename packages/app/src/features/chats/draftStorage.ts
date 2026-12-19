import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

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
            toast.error({
                message: m.desktop_draft_could_not_be_saved_reloading_may_restore_older_content_or_lose_changes(),
            });
        }
        return false;
    }
}
