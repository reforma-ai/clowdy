import { describe, expect, it } from 'vitest';

import { ComposerBannerPreferences, SUMMARY_BLOCKS } from './composerBannerPreferences';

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

const placesOf = (preferences: ComposerBannerPreferences) =>
    Object.fromEntries(SUMMARY_BLOCKS.map(block => [block, preferences.placeOf(block)]));

describe('ComposerBannerPreferences', () => {
    it('puts every block above the message box when nothing was chosen, with or without storage', () => {
        const above = { agents: 'composer', changes: 'composer', tasks: 'composer' };

        expect(placesOf(new ComposerBannerPreferences(memory().storage))).toEqual(above);
        expect(placesOf(new ComposerBannerPreferences())).toEqual(above);
    });

    it('turns a stored hide of the old switches into Hidden, and any other old value into Above the message box', () => {
        const hidden = new ComposerBannerPreferences(
            memory({ 'clowdy:show-composer-tasks': 'false', 'clowdy:show-composer-changes': 'false' }).storage
        );
        const shown = new ComposerBannerPreferences(
            memory({ 'clowdy:show-composer-tasks': 'true', 'clowdy:show-composer-changes': '"nope"' }).storage
        );
        const oneHidden = new ComposerBannerPreferences(memory({ 'clowdy:show-composer-tasks': 'false' }).storage);

        expect(placesOf(hidden)).toEqual({ agents: 'composer', changes: 'hidden', tasks: 'hidden' });
        expect(placesOf(shown)).toEqual({ agents: 'composer', changes: 'composer', tasks: 'composer' });
        expect(placesOf(oneHidden)).toEqual({ agents: 'composer', changes: 'composer', tasks: 'hidden' });
    });

    it('reads the old keys only to migrate: the key of a place wins over them', () => {
        const preferences = new ComposerBannerPreferences(
            memory({
                'clowdy:show-composer-tasks': 'false',
                'clowdy:summary-place-tasks': '"summary"',
                'clowdy:summary-place-changes': '"composer"',
                'clowdy:show-composer-changes': 'false',
            }).storage
        );

        expect(placesOf(preferences)).toEqual({ agents: 'composer', changes: 'composer', tasks: 'summary' });
    });

    it('ignores a stored place it does not know, and falls back to the old switch', () => {
        const preferences = new ComposerBannerPreferences(
            memory({
                'clowdy:summary-place-agents': '"elsewhere"',
                'clowdy:summary-place-changes': '7',
                'clowdy:summary-place-tasks': 'not json',
                'clowdy:show-composer-tasks': 'false',
            }).storage
        );

        expect(placesOf(preferences)).toEqual({ agents: 'composer', changes: 'composer', tasks: 'hidden' });
    });

    it('migrates without writing: the old keys stay as they were and the new ones appear with a choice', () => {
        const { storage, data, writes } = memory({ 'clowdy:show-composer-tasks': 'false' });
        const preferences = new ComposerBannerPreferences(storage);

        expect(preferences.placeOf('tasks')).toBe('hidden');
        expect(writes).toEqual([]);
        expect(data).toEqual({ 'clowdy:show-composer-tasks': 'false' });

        preferences.setPlace('tasks', 'composer');

        expect(data).toEqual({ 'clowdy:show-composer-tasks': 'false', 'clowdy:summary-place-tasks': '"composer"' });
        expect(placesOf(new ComposerBannerPreferences(storage)).tasks).toBe('composer');
    });

    it('keeps the place of each block under a key of its own, and a new instance reads it back', () => {
        const { storage, data } = memory();
        const preferences = new ComposerBannerPreferences(storage);

        preferences.setPlace('agents', 'summary');
        preferences.setPlace('changes', 'hidden');

        expect(data).toEqual({
            'clowdy:summary-place-agents': '"summary"',
            'clowdy:summary-place-changes': '"hidden"',
        });
        expect(placesOf(preferences)).toEqual({ agents: 'summary', changes: 'hidden', tasks: 'composer' });
        expect(placesOf(new ComposerBannerPreferences(storage))).toEqual({
            agents: 'summary',
            changes: 'hidden',
            tasks: 'composer',
        });
    });

    it('keeps a choice in memory when storage throws', () => {
        const preferences = new ComposerBannerPreferences({
            getItem: () => {
                throw new Error('blocked');
            },
            setItem: () => {
                throw new Error('full');
            },
        });

        preferences.setPlace('tasks', 'summary');

        expect(preferences.placeOf('tasks')).toBe('summary');
    });
});
