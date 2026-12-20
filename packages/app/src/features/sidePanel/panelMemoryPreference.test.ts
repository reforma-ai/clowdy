import { describe, expect, it } from 'vitest';

import { DEFAULT_PANEL_MEMORY_MODE, PanelMemoryPreference, SIDE_PANEL_MEMORY_MODES } from './panelMemoryPreference';

const memory = () => {
    const values = new Map<string, string>();

    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
    };
};

describe('PanelMemoryPreference', () => {
    it('defaults to by folder/worktree and persists each mode', () => {
        const storage = memory();

        expect(new PanelMemoryPreference(storage).mode).toBe(DEFAULT_PANEL_MEMORY_MODE);
        expect(DEFAULT_PANEL_MEMORY_MODE).toBe('place');

        for (const mode of SIDE_PANEL_MEMORY_MODES) {
            new PanelMemoryPreference(storage).setMode(mode);
            expect(storage.getItem('clowdy:side-panel-memory')).toBe(JSON.stringify(mode));
            expect(new PanelMemoryPreference(storage).mode).toBe(mode);
        }
    });

    it('falls back to the default for unknown stored values', () => {
        const storage = memory();
        storage.setItem('clowdy:side-panel-memory', '"unknown"');

        expect(new PanelMemoryPreference(storage).mode).toBe(DEFAULT_PANEL_MEMORY_MODE);
    });

    it('works without storage', () => {
        const preference = new PanelMemoryPreference(undefined);
        preference.setMode('chat');

        expect(preference.mode).toBe('chat');
    });
});
