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
        expect([p.indicator, p.scope, p.delivery, p.completionSound, p.attentionSound, p.openChat]).toEqual([
            'header',
            'chats',
            'toast',
            'notification-3',
            'notification-6',
            'off',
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
        p.setOpenChat('sound');
        const restored = new NotificationPreferences(storage);
        expect(restored.delivery).toEqual('system');
        expect([
            restored.indicator,
            restored.scope,
            restored.completionSound,
            restored.attentionSound,
            restored.openChat,
        ]).toEqual(['hidden', 'chats-and-threads', 'none', 'senpai', 'sound']);
    });

    it('preserves the existing hidden header without opting into the menu bar', () => {
        const p = new NotificationPreferences(memory({ 'clowdy:notifications-indicator': '"hidden"' }));
        expect(p.indicator).toBe('hidden');
    });

    it.each(['header', 'hidden'] as const)(
        'migrates legacy menu bar over %s and preserves its unsupported fallback',
        header => {
            const storage = memory({
                'clowdy:notifications-menu-bar': 'true',
                'clowdy:notifications-indicator': JSON.stringify(header),
            });
            const p = new NotificationPreferences(storage);
            expect([p.indicator, p.effectiveIndicator(true), p.effectiveIndicator(false)]).toEqual([
                'menu-bar',
                'menu-bar',
                header,
            ]);
            expect(new NotificationPreferences(storage).indicator).toBe('menu-bar');
            p.setIndicator('hidden');
            expect(new NotificationPreferences(storage).indicator).toBe('hidden');
        }
    );

    it('restores menu bar after temporarily using an unsupported shell', () => {
        const storage = memory();
        const p = new NotificationPreferences(storage);
        p.setIndicator('menu-bar');
        expect(p.effectiveIndicator(false)).toBe('header');
        expect(new NotificationPreferences(storage).effectiveIndicator(true)).toBe('menu-bar');
    });

    it('keeps the old open chat switch as sound and notification', () => {
        expect(new NotificationPreferences(memory({ 'clowdy:notifications-play-in-open-chat': 'true' })).openChat).toBe(
            'sound-and-notification'
        );
        expect(
            new NotificationPreferences(memory({ 'clowdy:notifications-play-in-open-chat': 'false' })).openChat
        ).toBe('off');
        expect(
            new NotificationPreferences(
                memory({
                    'clowdy:notifications-play-in-open-chat': 'true',
                    'clowdy:notifications-open-chat': '"notification"',
                })
            ).openChat
        ).toBe('notification');
    });

    it('says whether the open chat gets a sound and a notification', () => {
        const p = new NotificationPreferences(memory());
        const states = (['sound-and-notification', 'sound', 'notification', 'off'] as const).map(value => {
            p.setOpenChat(value);
            return [p.soundInOpenChat, p.notificationInOpenChat];
        });
        expect(states).toEqual([
            [true, true],
            [true, false],
            [false, true],
            [false, false],
        ]);
    });

    it('falls back from unknown stored choices and ignores removed sounds', () => {
        const storage = memory({
            'clowdy:notifications-indicator': '"macos"',
            'clowdy:notifications-scope': '"everywhere"',
            'clowdy:notifications-completion-sound': '"interface-back"',
            'clowdy:notifications-attention-sound': '"koto-hit"',
        });
        const p = new NotificationPreferences(storage);
        p.setAttentionSound('koto-hit');
        expect([p.indicator, p.scope, p.completionSound, p.attentionSound]).toEqual([
            'header',
            'chats',
            'notification-3',
            'notification-6',
        ]);
    });
});
