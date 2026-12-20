import { describe, expect, it } from 'vitest';

import { ChatListPreferences } from './chatListPreferences';

const memory = () => {
    const values = new Map<string, string>();

    return {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => void values.set(key, value),
    };
};

describe('the Agents list preferences', () => {
    it('lists finished threads by default', () => {
        const preferences = new ChatListPreferences(memory());

        expect(preferences.showFinishedThreads).toBe(true);
    });

    it('remembers the filter on this computer', () => {
        const storage = memory();
        const preferences = new ChatListPreferences(storage);

        preferences.setShowFinishedThreads(false);

        const later = new ChatListPreferences(storage);

        expect(later.showFinishedThreads).toBe(false);

        later.setShowFinishedThreads(true);

        const last = new ChatListPreferences(storage);

        expect(last.showFinishedThreads).toBe(true);
    });

    it('reads anything it did not write as the default', () => {
        const storage = memory();

        storage.setItem('clowdy:show-finished-threads', '"no"');

        const preferences = new ChatListPreferences(storage);

        expect(preferences.showFinishedThreads).toBe(true);
    });

    it('works without storage', () => {
        const preferences = new ChatListPreferences(undefined);

        preferences.setShowFinishedThreads(false);
        preferences.setShowWorkingSummary(false);

        expect(preferences.showFinishedThreads).toBe(false);
        expect(preferences.showWorkingSummary).toBe(false);
    });

    it('shows the working summary under folded chats by default', () => {
        expect(new ChatListPreferences(memory()).showWorkingSummary).toBe(true);
    });

    it('remembers whether the working summary is shown, apart from finished threads', () => {
        const storage = memory();

        new ChatListPreferences(storage).setShowWorkingSummary(false);

        const later = new ChatListPreferences(storage);

        expect(later.showWorkingSummary).toBe(false);
        expect(later.showFinishedThreads).toBe(true);

        later.setShowWorkingSummary(true);

        expect(new ChatListPreferences(storage).showWorkingSummary).toBe(true);
    });

    it('reads anything it did not write for the working summary as the default too', () => {
        const storage = memory();

        storage.setItem('clowdy:show-working-summary', '"no"');

        expect(new ChatListPreferences(storage).showWorkingSummary).toBe(true);
    });
    it('hides unused worktrees by default and remembers the setting', () => {
        const storage = memory();
        const preferences = new ChatListPreferences(storage);
        expect(preferences.showUnusedWorktrees).toBe(false);
        preferences.setShowUnusedWorktrees(true);
        expect(new ChatListPreferences(storage).showUnusedWorktrees).toBe(true);
        preferences.setShowUnusedWorktrees(false);
        expect(new ChatListPreferences(storage).showUnusedWorktrees).toBe(false);
    });
});
