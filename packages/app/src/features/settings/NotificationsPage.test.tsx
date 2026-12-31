// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TEST_NOTIFICATION_ID } from '../../bridge/bridge';
import { registerMobilePlatformHooks } from '../../platform/mobileHooks';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { SoundPreview } from '../notifications/soundPreview';
import { NotificationsPage } from './NotificationsPage';

import type { MobileNotificationPermission } from '../../platform/mobileHooks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let element: HTMLDivElement;
let root: Root;
const audios: Array<EventTarget & { play: ReturnType<typeof vi.fn>; pause: ReturnType<typeof vi.fn> }> = [];
let preview: SoundPreview;

beforeEach(() => {
    notificationPreferences.setIndicator('header');
    notificationPreferences.setHideIdleActivity(true);
    notificationPreferences.setCapabilities({ tray: false, notch: false, dynamicIsland: false });
    notificationPreferences.setDelivery('system');
    notificationPreferences.setCompletionSound('notification-3');
    notificationPreferences.setAttentionSound('notification-6');
    notificationPreferences.setOpenChat('off');
    audios.length = 0;
    preview = new SoundPreview(() => {
        const audio = Object.assign(new EventTarget(), {
            play: vi.fn().mockResolvedValue(undefined),
            pause: vi.fn(),
        });
        audios.push(audio);
        return audio as unknown as HTMLAudioElement;
    });
    element = document.createElement('div');
    document.body.append(element);
    root = createRoot(element);
});
afterEach(() => {
    act(() => root.unmount());
    element.remove();
    Reflect.deleteProperty(window, 'desktop');
});

const press = (target: HTMLElement) =>
    act(async () => {
        const pointer = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };
        target.dispatchEvent(new PointerEvent('pointerdown', pointer));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', pointer));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        target.click();
    });
const trigger = (text: string) =>
    [...element.querySelectorAll<HTMLElement>('button')].find(button => button.textContent === text)!;
const row = (text: string) =>
    [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === text)!;

function draw() {
    return act(async () => root.render(<NotificationsPage preview={preview} />));
}

describe('notification settings', () => {
    it('asks for mobile permission only when Allow is pressed', async () => {
        let permission: MobileNotificationPermission = 'prompt';
        const requestPermission = vi.fn(async () => (permission = 'granted' as const));
        const unregister = registerMobilePlatformHooks({
            notifications: {
                getPermission: async () => permission,
                requestPermission,
                show: async () => undefined,
            },
        });
        try {
            await draw();
            expect(element.textContent).toContain('Not requested');
            expect(trigger('In-app toast')).toBeUndefined();
            expect(requestPermission).not.toHaveBeenCalled();
            await press(trigger('Allow'));
            expect(requestPermission).toHaveBeenCalledTimes(1);
            expect(element.textContent).toContain('Allowed');
            expect(trigger('Allow')).toBeUndefined();

            permission = 'denied';
            await act(async () => window.dispatchEvent(new Event('focus')));
            expect(element.textContent).toContain('Allow Clowdy notifications in your device settings');
            expect(trigger('Allow')).toBeUndefined();
        } finally {
            unregister();
        }
    });

    it.each(['ios', 'android'] as const)(
        'shows PWA install instructions and mobile app link on regular %s mobile browser tabs',
        async platform => {
            const unregister = registerMobilePlatformHooks({
                webPushInstallHint: { platform },
            });
            try {
                await draw();
                expect(element.textContent).toContain('System notifications');
                expect(element.textContent).toContain('Add to Home Screen');
                expect(element.textContent).toContain('Add to Home screen');
                expect(element.textContent).toContain('mobile app');
                expect(trigger('System notification')).toBeUndefined();
                expect(trigger('In-app toast')).toBeUndefined();

                const link = element.querySelector<HTMLAnchorElement>(
                    'a[href="https://github.com/reforma-ai/clowdy/releases/tag/mobile"]'
                );
                expect(link).not.toBeNull();
                expect(link!.textContent).toBe('Get mobile app');
                expect(link!.target).toBe('_blank');
            } finally {
                unregister();
            }
        }
    );

    it.each([
        ['darwin', true, true, 'In menu bar'],
        ['darwin', false, false, 'In menu bar'],
        ['win32', true, true, 'In system tray'],
        ['win32', false, false, 'In system tray'],
        ['linux', true, false, 'In menu bar'],
    ] as const)('limits native placement on %s with bridge %s', async (platform, bridge, supported, nativeLabel) => {
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { platform, ...(bridge && { nativeActivity: {} }) },
        });
        notificationPreferences.setIndicator('menu-bar');
        await draw();
        await press(trigger(supported ? nativeLabel : 'App header'));
        expect(!!row(nativeLabel)).toBe(supported);
        await press(row('Hidden'));
        expect(notificationPreferences.indicator).toBe('hidden');
        expect(notificationPreferences.delivery).toBe('system');
    });

    it('offers Notch island (legacy) when supported, exposes Island notification only for islands, and toggles Hide when idle', async () => {
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'darwin',
                nativeActivity: {
                    capabilities: vi.fn().mockResolvedValue({ tray: true, notch: true, dynamicIsland: false }),
                    onCapabilitiesChange: () => () => {},
                },
            },
        });
        await draw();
        await vi.waitFor(() => {
            expect(notificationPreferences.capabilities.notch).toBe(true);
        });
        await press(trigger('System notification'));
        expect(row('Island notification')).toBeUndefined();
        await press(row('In-app toast'));

        await press(trigger('App header'));
        expect(row('Notch island (legacy)')).toBeDefined();
        expect(row('Dynamic Island')).toBeUndefined();
        await press(row('Notch island (legacy)'));
        expect(notificationPreferences.indicator).toBe('notch');

        await press(trigger('In-app toast'));
        expect(row('Island notification')).toBeDefined();
        await press(row('Island notification'));
        expect(notificationPreferences.delivery).toBe('island');
        expect(element.textContent).toContain('Animate notifications from the island at the top of the screen');

        const toggle = element.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Hide when idle"]');
        expect(toggle).not.toBeNull();
        expect(toggle!.checked).toBe(true);
        await act(async () => toggle!.click());
        expect(notificationPreferences.hideIdleActivity).toBe(false);
    });

    it('offers the automatic place only on a Mac with a notch or an island', async () => {
        const capabilities = vi.fn().mockResolvedValue({ tray: true, notch: true, dynamicIsland: false });
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { platform: 'darwin', nativeActivity: { capabilities, onCapabilitiesChange: () => () => {} } },
        });
        notificationPreferences.setIndicator('auto');
        await draw();
        await vi.waitFor(() => expect(trigger('Automatic')).toBeDefined());
        await press(trigger('Automatic'));
        await press(row('Hidden'));
        expect(notificationPreferences.indicator).toBe('hidden');
        await press(trigger('Hidden'));
        await press(row('Automatic'));
        expect(notificationPreferences.indicator).toBe('auto');
        expect(notificationPreferences.effectiveIndicator()).toBe('notch');

        await act(async () =>
            notificationPreferences.setCapabilities({ tray: true, notch: false, dynamicIsland: false })
        );
        await press(trigger('App header'));
        expect(row('Automatic')).toBeUndefined();
    });

    it('updates the delivery guidance when the notification type changes', async () => {
        await draw();
        expect(element.textContent).toContain('Allow notifications in your system settings');
        await act(async () => notificationPreferences.setDelivery('toast'));
        expect(element.textContent).toContain('bottom-right corner of the app');
        expect(element.textContent).not.toContain('Allow notifications in your system settings');
    });

    it('offers a system notification test only for system delivery', async () => {
        const showNotification = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { showNotification, notificationFailureDetails: true },
        });
        await draw();
        const button = [...element.querySelectorAll('button')].find(b => b.textContent === 'Send test')!;
        await act(async () => button.click());
        expect(showNotification).toHaveBeenCalledWith(
            expect.objectContaining({ projectId: TEST_NOTIFICATION_ID, chatId: TEST_NOTIFICATION_ID })
        );
        await act(async () => notificationPreferences.setDelivery('toast'));
        expect([...element.querySelectorAll('button')].some(b => b.textContent === 'Send test')).toBe(false);
    });

    it('reports a failed system notification test in the app', async () => {
        const showNotification = vi.fn().mockRejectedValue(new Error('unavailable'));
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: { showNotification, notificationFailureDetails: true },
        });
        const error = vi.spyOn(toast, 'error').mockReturnValue('error');
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        await draw();
        const button = [...element.querySelectorAll('button')].find(b => b.textContent === 'Send test')!;
        await act(async () => button.click());
        expect(error).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledWith(
            expect.objectContaining({ message: expect.stringContaining('in-app toast') })
        );
        focus.mockRestore();
        error.mockRestore();
    });

    it('explains an unavailable system test on an older shell', async () => {
        Object.defineProperty(window, 'desktop', { configurable: true, value: {} });
        const error = vi.spyOn(toast, 'error').mockReturnValue('error');
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        await draw();
        const button = [...element.querySelectorAll('button')].find(b => b.textContent === 'Send test')!;
        await act(async () => button.click());
        expect(error).toHaveBeenCalledOnce();
        focus.mockRestore();
        error.mockRestore();
    });

    it('offers a play button on each sound in the list, and none beside the select', async () => {
        await draw();
        expect(element.querySelector('[aria-label="Play chat completed sound"]')).toBeNull();
        await press(trigger('Notification 3'));
        const rows = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
        expect(rows.length).toBeGreaterThan(2);
        expect(row('None').querySelector('button')).toBeNull();
        expect(row('Senpai').querySelector('button[aria-label="Play Senpai"]')).not.toBeNull();
        // The trigger shows the choice as text and has no button inside it.
        expect(trigger('Notification 3').querySelector('[aria-label^="Play"]')).toBeNull();
    });

    it('plays a sound from its row without choosing it, and stops it with the same button', async () => {
        await draw();
        await press(trigger('Notification 3'));
        await press(row('Senpai').querySelector('button')!);
        expect(audios).toHaveLength(1);
        expect(audios[0].play).toHaveBeenCalledOnce();
        expect(notificationPreferences.completionSound).toBe('notification-3');
        expect(document.body.querySelector('[role="listbox"]')).not.toBeNull();
        expect(row('Senpai').querySelector('button[aria-label="Stop Senpai"]')).not.toBeNull();
        expect(row('Wow').querySelector('button[aria-label="Play Wow"]')).not.toBeNull();
        await press(row('Senpai').querySelector('button')!);
        expect(audios[0].pause).toHaveBeenCalledOnce();
        expect(row('Senpai').querySelector('button[aria-label="Play Senpai"]')).not.toBeNull();
    });

    it('offers Play again when the sound has finished', async () => {
        await draw();
        await press(trigger('Notification 3'));
        await press(row('Wow').querySelector('button')!);
        expect(row('Wow').querySelector('button[aria-label="Stop Wow"]')).not.toBeNull();
        await act(async () => audios[0].dispatchEvent(new Event('ended')));
        expect(row('Wow').querySelector('button[aria-label="Play Wow"]')).not.toBeNull();
    });

    it('chooses what happens in the open chat', async () => {
        await draw();
        await press(trigger('Disabled'));
        await press(row('Sound only'));
        expect(notificationPreferences.openChat).toBe('sound');
        expect(trigger('Sound only')).not.toBeNull();
        expect(document.body.querySelector('[role="option"]')).toBeNull();
    });

    it('shows macOS notification access inline and marks it denied when a test or delivery fails', async () => {
        const open = vi.fn().mockResolvedValue(undefined);
        const showNotification = vi.fn().mockRejectedValue(new Error('unavailable'));
        let onFailure: (() => void) | undefined;
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'darwin',
                showNotification,
                notificationFailureDetails: true,
                onNotificationFailure: (listener: () => void) => {
                    onFailure = listener;
                    return () => {
                        onFailure = undefined;
                    };
                },
                systemAccess: { status: vi.fn(), open },
            },
        });
        const error = vi.spyOn(toast, 'error').mockReturnValue('error');
        const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
        await draw();

        const openNotifications = element.querySelector<HTMLButtonElement>(
            'button[aria-label="Open notification settings"]'
        )!;
        expect(openNotifications).not.toBeNull();
        await press(openNotifications);
        expect(open).toHaveBeenCalledWith('notifications');

        await press(trigger('Send test'));
        expect(element.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');

        await act(async () => window.dispatchEvent(new Event('focus')));
        expect(element.querySelector('[data-tone=danger]')).toBeNull();

        await act(async () => onFailure?.());
        expect(element.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');

        focus.mockRestore();
        error.mockRestore();
    });
});
