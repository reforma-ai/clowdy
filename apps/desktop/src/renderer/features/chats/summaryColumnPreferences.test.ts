import { describe, expect, it } from 'vitest';

import { SummaryColumnPreferences } from './summaryColumnPreferences';

import type { KeyValueStorage } from '../../stores/storage';

const memory = (initial: Record<string, string> = {}) => {
    const data = { ...initial };
    const writes: string[] = [];
    const storage: KeyValueStorage = {
        getItem: key => data[key] ?? null,
        setItem: (key, value) => {
            data[key] = value;
            writes.push(key);
        },
    };

    return { storage, data, writes };
};

describe('SummaryColumnPreferences', () => {
    it('is on when nothing was chosen, with or without storage', () => {
        expect(new SummaryColumnPreferences(memory().storage).enabled).toBe(true);
        expect(new SummaryColumnPreferences().enabled).toBe(true);
    });

    it('is off only on a stored false, and anything else is the default', () => {
        expect(new SummaryColumnPreferences(memory({ 'clowdy:show-summary-column': 'false' }).storage).enabled).toBe(
            false
        );
        expect(new SummaryColumnPreferences(memory({ 'clowdy:show-summary-column': 'true' }).storage).enabled).toBe(
            true
        );
        expect(new SummaryColumnPreferences(memory({ 'clowdy:show-summary-column': '"false"' }).storage).enabled).toBe(
            true
        );
        expect(new SummaryColumnPreferences(memory({ 'clowdy:show-summary-column': '0' }).storage).enabled).toBe(true);
        expect(new SummaryColumnPreferences(memory({ 'clowdy:show-summary-column': 'not json' }).storage).enabled).toBe(
            true
        );
    });

    it('reads without writing', () => {
        const { storage, data, writes } = memory({ 'clowdy:show-summary-column': 'false' });

        expect(new SummaryColumnPreferences(storage).enabled).toBe(false);
        expect(writes).toEqual([]);
        expect(data).toEqual({ 'clowdy:show-summary-column': 'false' });
    });

    it('keeps the choice under its key, and a new instance reads it back', () => {
        const { storage, data } = memory();
        const preferences = new SummaryColumnPreferences(storage);

        preferences.setEnabled(false);

        expect(preferences.enabled).toBe(false);
        expect(data).toEqual({ 'clowdy:show-summary-column': 'false' });
        expect(new SummaryColumnPreferences(storage).enabled).toBe(false);

        preferences.setEnabled(true);

        expect(new SummaryColumnPreferences(storage).enabled).toBe(true);
        expect(data).toEqual({ 'clowdy:show-summary-column': 'true' });
    });

    it('works without storage, for the session', () => {
        const preferences = new SummaryColumnPreferences();

        preferences.setEnabled(false);

        expect(preferences.enabled).toBe(false);
    });

    it('does not break when storage throws', () => {
        const preferences = new SummaryColumnPreferences({
            getItem: () => {
                throw new Error('blocked');
            },
            setItem: () => {
                throw new Error('full');
            },
        });

        expect(preferences.enabled).toBe(true);
        preferences.setEnabled(false);
        expect(preferences.enabled).toBe(false);
    });
});
