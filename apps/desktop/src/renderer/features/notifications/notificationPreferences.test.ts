import { describe, expect, it } from 'vitest';

import { NotificationPreferences } from './notificationPreferences';

import type { KeyValueStorage } from '../../stores/storage';

function memory(initial: Record<string, string> = {}): KeyValueStorage {
    const data = new Map(Object.entries(initial));
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe('notification preferences', () => {
    it('starts with the header, chat notifications and the requested sounds', () => {
        const p = new NotificationPreferences(memory());
        expect([p.indicator, p.scope, p.delivery, p.completionSound, p.attentionSound, p.playInOpenChat]).toEqual([
            'header',
            'chats',
            'toast',
            'notification-3',
            'notification-6',
            false,
        ]);
    });

    it('restores independently chosen settings', () => {
        const storage = memory();
        const p = new NotificationPreferences(storage);
        p.setIndicator('hidden');
        p.setScope('chats-and-threads');
        p.setCompletionSound('none');
        p.setAttentionSound('senpai');
        p.setDelivery('system');
        p.setPlayInOpenChat(true);
        const restored = new NotificationPreferences(storage);
        expect(restored.delivery).toBe('system');
        expect([
            restored.indicator,
            restored.scope,
            restored.completionSound,
            restored.attentionSound,
            restored.playInOpenChat,
        ]).toEqual(['hidden', 'chats-and-threads', 'none', 'senpai', true]);
    });

    it('falls back from unknown stored choices and ignores removed sounds', () => {
        const storage = memory({
            'clowdy:notifications-indicator': '"macos"',
            'clowdy:notifications-scope': '"everywhere"',
            'clowdy:notifications-completion-sound': '"horse-neigh"',
        });
        const p = new NotificationPreferences(storage);
        p.setAttentionSound('horse-neigh');
        expect([p.indicator, p.scope, p.completionSound, p.attentionSound]).toEqual([
            'header',
            'chats',
            'notification-3',
            'notification-6',
        ]);
    });
});
