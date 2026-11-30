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

const shownAbove = (preferences: ComposerBannerPreferences) =>
    Object.fromEntries(SUMMARY_BLOCKS.map(block => [block, preferences.isShownAbove(block)]));

describe('ComposerBannerPreferences', () => {
    it('shows agents and tasks above the message box by default, with or without storage', () => {
        const defaults = { agents: true, changes: false, tasks: true };

        expect(shownAbove(new ComposerBannerPreferences(memory().storage))).toEqual(defaults);
        expect(shownAbove(new ComposerBannerPreferences())).toEqual(defaults);
    });

    it('lists the blocks in the order the settings and the summary draw them', () => {
        expect(SUMMARY_BLOCKS).toEqual(['agents', 'changes', 'tasks']);
    });

    it('reads the switches of the earlier versions: a stored false hides the block', () => {
        const hidden = new ComposerBannerPreferences(
            memory({ 'clowdy:show-composer-tasks': 'false', 'clowdy:show-composer-changes': 'false' }).storage
        );
        const oneHidden = new ComposerBannerPreferences(memory({ 'clowdy:show-composer-tasks': 'false' }).storage);
        const shown = new ComposerBannerPreferences(
            memory({ 'clowdy:show-composer-tasks': 'true', 'clowdy:show-composer-changes': 'true' }).storage
        );

        expect(shownAbove(hidden)).toEqual({ agents: true, changes: false, tasks: false });
        expect(shownAbove(oneHidden)).toEqual({ agents: true, changes: false, tasks: false });
        expect(shownAbove(shown)).toEqual({ agents: true, changes: true, tasks: true });
    });

    it('hides the running agents on a stored false of its own key, and no other block with it', () => {
        const preferences = new ComposerBannerPreferences(memory({ 'clowdy:show-composer-agents': 'false' }).storage);

        expect(shownAbove(preferences)).toEqual({ agents: false, changes: false, tasks: true });
    });

    it('uses the defaults for invalid stored values', () => {
        const preferences = new ComposerBannerPreferences(
            memory({
                'clowdy:show-composer-agents': '"false"',
                'clowdy:show-composer-changes': '0',
                'clowdy:show-composer-tasks': 'not json',
            }).storage
        );

        expect(shownAbove(preferences)).toEqual({ agents: true, changes: false, tasks: true });
    });

    it('ignores the places the unreleased summary settings stored', () => {
        const preferences = new ComposerBannerPreferences(
            memory({
                'clowdy:summary-place-agents': '"hidden"',
                'clowdy:summary-place-changes': '"summary"',
                'clowdy:summary-place-tasks': '"hidden"',
            }).storage
        );

        expect(shownAbove(preferences)).toEqual({ agents: true, changes: false, tasks: true });
    });

    it('reads without writing: the stored values stay as they were', () => {
        const { storage, data, writes } = memory({ 'clowdy:show-composer-tasks': 'false' });
        const preferences = new ComposerBannerPreferences(storage);

        expect(preferences.isShownAbove('tasks')).toBe(false);
        expect(writes).toEqual([]);
        expect(data).toEqual({ 'clowdy:show-composer-tasks': 'false' });
    });

    it('keeps each block under a key of its own, and a new instance reads it back', () => {
        const { storage, data } = memory();
        const preferences = new ComposerBannerPreferences(storage);

        preferences.setShownAbove('agents', false);
        preferences.setShownAbove('changes', false);

        expect(data).toEqual({ 'clowdy:show-composer-agents': 'false', 'clowdy:show-composer-changes': 'false' });
        expect(shownAbove(preferences)).toEqual({ agents: false, changes: false, tasks: true });
        expect(shownAbove(new ComposerBannerPreferences(storage))).toEqual({
            agents: false,
            changes: false,
            tasks: true,
        });

        preferences.setShownAbove('agents', true);

        expect(data['clowdy:show-composer-agents']).toBe('true');
        expect(shownAbove(new ComposerBannerPreferences(storage)).agents).toBe(true);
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

        preferences.setShownAbove('tasks', false);

        expect(preferences.isShownAbove('tasks')).toBe(false);
    });
});
