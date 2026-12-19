import { describe, expect, it } from 'vitest';

import { RailLabelsPreference } from './railLabelsPreference';

const memory = () => {
    const values = new Map<string, string>();

    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
    };
};

describe('Side panel labels', () => {
    it('are shown by default, and remember a choice on this computer', () => {
        const storage = memory();

        expect(new RailLabelsPreference(storage).shown).toBe(true);

        new RailLabelsPreference(storage).setShown(false);

        expect(storage.getItem('clowdy:side-panel-labels')).toBe('false');
        expect(new RailLabelsPreference(storage).shown).toBe(false);

        new RailLabelsPreference(storage).setShown(true);

        expect(new RailLabelsPreference(storage).shown).toBe(true);
    });

    it('read anything it did not write as the default, shown', () => {
        const storage = memory();

        storage.setItem('clowdy:side-panel-labels', '"no"');

        expect(new RailLabelsPreference(storage).shown).toBe(true);
    });

    it('work without storage', () => {
        const preference = new RailLabelsPreference(undefined);

        preference.setShown(false);

        expect(preference.shown).toBe(false);
    });
});
