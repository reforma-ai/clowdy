import { describe, expect, it } from 'vitest';

import { HiddenFoldersStore } from './hiddenFolders';

import type { KeyValueStorage } from './storage';

function memoryStorage(initial: Record<string, string> = {}): KeyValueStorage {
    const data: Record<string, string> = { ...initial };
    return {
        getItem: key => data[key] ?? null,
        setItem: (key, value) => {
            data[key] = value;
        },
        removeItem: key => {
            delete data[key];
        },
    };
}

describe('HiddenFoldersStore', () => {
    it('tracks hidden folders independently per space and per device', () => {
        const storage = memoryStorage();
        const store = new HiddenFoldersStore(storage);

        store.setHidden(['p-1', '["b","s1"]'], ['local'], ['fld-infra', 'bf-infra'], true);
        expect(store.isHidden(['p-1'], ['local'], ['fld-infra'])).toBe(true);
        expect(store.isHidden(['["b","s1"]'], ['local'], ['bf-infra'])).toBe(true);
        expect(store.isHidden(['p-1'], ['m_docker'], ['fld-infra'])).toBe(false);
        expect(store.isHidden(['p-2'], ['local'], ['fld-infra'])).toBe(false);

        const reloaded = new HiddenFoldersStore(storage);
        expect(reloaded.isHidden(['p-1'], ['local'], ['fld-infra'])).toBe(true);
        expect(reloaded.isHidden(['p-1'], ['m_docker'], ['fld-infra'])).toBe(false);

        reloaded.setHidden(['p-1'], ['local'], ['bf-infra'], false);
        expect(reloaded.isHidden(['p-1'], ['local'], ['fld-infra'])).toBe(false);
    });

    it('merges changes written by another window via storage without clobbering', () => {
        const storage = memoryStorage();
        const windowA = new HiddenFoldersStore(storage);
        const windowB = new HiddenFoldersStore(storage);

        windowA.setHidden(['p-1'], ['local'], ['fld-a'], true);
        windowB.setHidden(['p-1'], ['m_remote'], ['fld-b'], true);

        windowA.reload();
        expect(windowA.isHidden(['p-1'], ['local'], ['fld-a'])).toBe(true);
        expect(windowA.isHidden(['p-1'], ['m_remote'], ['fld-b'])).toBe(true);
    });

    it('preserves existing alias keys when re-hiding with a subset of keys', () => {
        const storage = memoryStorage();
        const store = new HiddenFoldersStore(storage);

        store.setHidden(['p-1', '["b","s1"]'], ['local'], ['fld-infra', 'bf-infra'], true);
        store.setHidden(['p-1'], ['local'], ['fld-infra'], true);

        expect(store.isHidden(['p-1'], ['local'], ['bf-infra'])).toBe(true);
        expect(store.isHidden(['["b","s1"]'], ['local'], ['bf-infra'])).toBe(true);
    });
});
