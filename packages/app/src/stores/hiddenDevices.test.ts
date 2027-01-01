import { describe, expect, it } from 'vitest';

import { HiddenDevicesStore } from './hiddenDevices';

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

describe('HiddenDevicesStore', () => {
    it('tracks hidden devices independently per space and matches alias keys', () => {
        const storage = memoryStorage();
        const store = new HiddenDevicesStore(storage);

        store.setHidden(['p-1', '["b","s1"]'], ['m_docker', 'ssh:env_1'], true);
        expect(store.isHidden(['p-1'], ['m_docker'])).toBe(true);
        expect(store.isHidden(['["b","s1"]'], ['ssh:env_1'])).toBe(true);
        expect(store.isHidden(['p-1'], ['m_other'])).toBe(false);
        expect(store.isHidden(['p-2'], ['m_docker'])).toBe(false);

        const reloaded = new HiddenDevicesStore(storage);
        expect(reloaded.isHidden(['p-1'], ['m_docker'])).toBe(true);
        expect(reloaded.isHidden(['p-2'], ['m_docker'])).toBe(false);

        reloaded.setHidden(['["b","s1"]'], ['ssh:env_1'], false);
        expect(reloaded.isHidden(['p-1'], ['m_docker'])).toBe(false);
    });

    it('merges changes written by another window via storage without clobbering', () => {
        const storage = memoryStorage();
        const windowA = new HiddenDevicesStore(storage);
        const windowB = new HiddenDevicesStore(storage);

        windowA.setHidden(['p-1'], ['m_a'], true);
        windowB.setHidden(['p-1'], ['m_b'], true);

        windowA.reload();
        expect(windowA.isHidden(['p-1'], ['m_a'])).toBe(true);
        expect(windowA.isHidden(['p-1'], ['m_b'])).toBe(true);
    });

    it('preserves existing alias keys when re-hiding with a subset of keys', () => {
        const storage = memoryStorage();
        const store = new HiddenDevicesStore(storage);

        store.setHidden(['p-1', '["b","s1"]'], ['m_docker', 'ssh:env_1'], true);
        store.setHidden(['p-1'], ['m_docker'], true);

        expect(store.isHidden(['["b","s1"]'], ['ssh:env_1'])).toBe(true);
    });
});
