import { describe, expect, it } from 'vitest';

import { NotificationPreferences } from './notificationPreferences';

import type { KeyValueStorage } from '../../stores/storage';

function memory(initial: Record<string, string> = {}): KeyValueStorage {
    const data = new Map(Object.entries(initial));
    return { getItem: key => data.get(key) ?? null, setItem: (key, value) => void data.set(key, value) };
}

describe('notification preferences', () => {
    it('starts with the automatic place, chat notifications and the requested sounds', () => {
        const p = new NotificationPreferences(memory());
        expect([p.indicator, p.scope, p.delivery, p.completionSound, p.attentionSound, p.openChat]).toEqual([
            'auto',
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

    it.each([
        ["Apple's own island", { notch: false, dynamicIsland: true, islandDisplay: true }, 'dynamic-island'],
        ['a notch with Live Activities in the menu bar', { notch: true, dynamicIsland: true }, 'notch'],
        ['a notch', { notch: true, dynamicIsland: false }, 'notch'],
        [
            'an island display without Live Activities',
            { notch: false, dynamicIsland: false, islandDisplay: true },
            'header',
        ],
        ['no notch', { notch: false, dynamicIsland: true, islandDisplay: false }, 'header'],
    ] as const)('picks the place for %s', (_name, capabilities, place) => {
        const p = new NotificationPreferences(memory());
        expect(p.effectiveIndicator({ tray: true, ...capabilities })).toBe(place);
    });

    it('ignores obsolete local preference keys', () => {
        const p = new NotificationPreferences(
            memory({
                'clowdy:notifications-menu-bar': 'true',
                'clowdy:notifications-indicator': '"hidden"',
                'clowdy:notifications-play-in-open-chat': 'true',
            })
        );
        expect([p.indicator, p.openChat]).toEqual(['auto', 'off']);
    });

    it.each(['header', 'hidden', 'menu-bar'] as const)('restores current placement %s', placement => {
        const p = new NotificationPreferences(memory({ 'clowdy:activity-placement': JSON.stringify(placement) }));
        expect([p.indicator, p.effectiveIndicator(false)]).toEqual([
            placement,
            placement === 'menu-bar' ? 'header' : placement,
        ]);
    });

    it('restores menu bar after temporarily using an unsupported shell', () => {
        const storage = memory();
        const p = new NotificationPreferences(storage);
        p.setIndicator('menu-bar');
        expect(p.effectiveIndicator(false)).toBe('header');
        expect(new NotificationPreferences(storage).effectiveIndicator(true)).toBe('menu-bar');
    });

    it('falls back cleanly for notch and dynamic-island placements and persists hideIdleActivity', () => {
        const storage = memory();
        const p = new NotificationPreferences(storage);
        expect(p.hideIdleActivity).toBe(true);
        p.setHideIdleActivity(false);
        expect(new NotificationPreferences(storage).hideIdleActivity).toBe(false);

        p.setIndicator('dynamic-island');
        expect(p.effectiveIndicator({ tray: true, notch: true, dynamicIsland: true })).toBe('dynamic-island');
        expect(p.effectiveIndicator({ tray: true, notch: true, dynamicIsland: false })).toBe('notch');
        expect(p.effectiveIndicator({ tray: true, notch: false, dynamicIsland: false })).toBe('menu-bar');
        expect(p.effectiveIndicator({ tray: false, notch: false, dynamicIsland: false })).toBe('header');

        p.setDelivery('island');
        expect(p.effectiveDelivery({ tray: true, notch: true, dynamicIsland: true })).toBe('island');
        expect(p.effectiveDelivery({ tray: true, notch: true, dynamicIsland: false })).toBe('island');
        expect(p.effectiveDelivery({ tray: true, notch: false, dynamicIsland: false })).toBe('toast');
        p.setIndicator('header');
        expect(p.effectiveDelivery({ tray: true, notch: true, dynamicIsland: true })).toBe('toast');
        expect(p.delivery).toBe('island');
    });

    it.each(['sound-and-notification', 'sound', 'notification', 'off'] as const)(
        'restores current open chat choice %s',
        choice => {
            const p = new NotificationPreferences(memory({ 'clowdy:notifications-open-chat': JSON.stringify(choice) }));
            expect(p.openChat).toBe(choice);
        }
    );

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
            'clowdy:activity-placement': '"macos"',
            'clowdy:notifications-scope': '"everywhere"',
            'clowdy:notifications-completion-sound': '"interface-back"',
            'clowdy:notifications-attention-sound': '"koto-hit"',
        });
        const p = new NotificationPreferences(storage);
        p.setAttentionSound('koto-hit');
        expect([p.indicator, p.scope, p.completionSound, p.attentionSound]).toEqual([
            'auto',
            'chats',
            'notification-3',
            'notification-6',
        ]);
    });
});
