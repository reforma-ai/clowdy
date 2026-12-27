import { describe, expect, it } from 'vitest';

import { ComposerBannerPreferences } from './composerBannerPreferences';

import type { KeyValueStorage } from '../../stores/storage';

function memory(initial: Record<string, string> = {}): KeyValueStorage {
    const data = new Map(Object.entries(initial));
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe('composer banner preferences', () => {
    it('defaults agents, tasks and work progress to showing when Info is closed, and hides changes', () => {
        const preferences = new ComposerBannerPreferences(memory());
        expect(preferences.above).toEqual({
            agents: 'when-info-closed',
            changes: 'hidden',
            tasks: 'when-info-closed',
            workProgress: 'when-info-closed',
        });
        expect(preferences.isShownAbove('agents', false)).toBe(true);
        expect(preferences.isShownAbove('agents', true)).toBe(false);
        expect(preferences.isShownAbove('workProgress', false)).toBe(true);
        expect(preferences.isShownAbove('workProgress', true)).toBe(false);
    });

    it('keeps old enabled and disabled choices while avoiding duplication with Info', () => {
        const preferences = new ComposerBannerPreferences(
            memory({ 'clowdy:show-composer-agents': 'true', 'clowdy:show-composer-tasks': 'false' })
        );
        expect(preferences.above.agents).toBe('when-info-closed');
        expect(preferences.above.tasks).toBe('hidden');
    });

    it('saves independent choices and applies them when Info opens or closes', () => {
        const storage = memory();
        const preferences = new ComposerBannerPreferences(storage);
        preferences.setVisibility('agents', 'always');
        preferences.setVisibility('changes', 'when-info-closed');
        preferences.setVisibility('tasks', 'hidden');
        preferences.setVisibility('workProgress', 'always');
        const restored = new ComposerBannerPreferences(storage);
        expect(restored.above).toEqual({
            agents: 'always',
            changes: 'when-info-closed',
            tasks: 'hidden',
            workProgress: 'always',
        });
        expect(restored.isShownAbove('agents', true)).toBe(true);
        expect(restored.isShownAbove('changes', false)).toBe(true);
        expect(restored.isShownAbove('changes', true)).toBe(false);
        expect(restored.isShownAbove('tasks', false)).toBe(false);
        expect(restored.isShownAbove('workProgress', true)).toBe(true);
    });

    it('uses defaults for invalid values and still works if storage throws', () => {
        const preferences = new ComposerBannerPreferences(memory({ 'clowdy:show-composer-agents': '"false"' }));
        expect(preferences.above.agents).toBe('when-info-closed');
        const blocked = new ComposerBannerPreferences({
            getItem: () => {
                throw Error('blocked');
            },
            setItem: () => {
                throw Error('blocked');
            },
        });
        expect(() => blocked.setVisibility('agents', 'hidden')).not.toThrow();
        expect(blocked.isShownAbove('agents', false)).toBe(false);
    });
});
