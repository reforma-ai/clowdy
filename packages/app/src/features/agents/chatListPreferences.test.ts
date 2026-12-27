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
    it('hides finished threads by default', () => {
        const preferences = new ChatListPreferences(memory());

        expect(preferences.showFinishedThreads).toBe(false);
    });

    it('remembers the filter on this computer', () => {
        const storage = memory();
        const preferences = new ChatListPreferences(storage);

        preferences.setShowFinishedThreads(true);

        const later = new ChatListPreferences(storage);

        expect(later.showFinishedThreads).toBe(true);

        later.setShowFinishedThreads(false);

        const last = new ChatListPreferences(storage);

        expect(last.showFinishedThreads).toBe(false);
    });

    it('reads anything it did not write as the default', () => {
        const storage = memory();

        storage.setItem('clowdy:show-finished-threads', '"yes"');

        const preferences = new ChatListPreferences(storage);

        expect(preferences.showFinishedThreads).toBe(false);
    });

    it('works without storage', () => {
        const preferences = new ChatListPreferences(undefined);

        preferences.setShowFinishedThreads(true);
        preferences.setShowWorkingSummary(false);

        expect(preferences.showFinishedThreads).toBe(true);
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
        expect(later.showFinishedThreads).toBe(false);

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

    it('shows work progress on chat rows by default and remembers turning it off', () => {
        const storage = memory();
        const preferences = new ChatListPreferences(storage);
        expect(preferences.showWorkProgress).toBe(true);
        preferences.setShowWorkProgress(false);
        expect(new ChatListPreferences(storage).showWorkProgress).toBe(false);
        preferences.setShowWorkProgress(true);
        expect(new ChatListPreferences(storage).showWorkProgress).toBe(true);
    });
});
