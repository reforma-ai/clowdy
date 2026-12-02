// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { notificationPreferences } from '../notifications/notificationPreferences';
import { NotificationsPage } from './NotificationsPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let element: HTMLDivElement;
let root: Root;
const playSound = vi.fn();

beforeEach(() => {
    notificationPreferences.setDelivery('system');
    notificationPreferences.setCompletionSound('notification-3');
    notificationPreferences.setAttentionSound('notification-6');
    notificationPreferences.setPlayInOpenChat(false);
    playSound.mockClear();
    element = document.createElement('div');
    document.body.append(element);
    root = createRoot(element);
});
afterEach(() => {
    act(() => root.unmount());
    element.remove();
});

function draw() {
    return act(async () => root.render(<NotificationsPage playSound={playSound} />));
}

describe('notification settings', () => {
    it('updates the delivery guidance when the notification type changes', async () => {
        await draw();
        expect(element.textContent).toContain('Allow notifications in your system settings');
        await act(async () => notificationPreferences.setDelivery('toast'));
        expect(element.textContent).toContain('bottom-right corner of the app');
        expect(element.textContent).not.toContain('Allow notifications in your system settings');
    });

    it('previews the selected sounds', async () => {
        await draw();
        const button = element.querySelector<HTMLButtonElement>('[aria-label="Play chat completed sound"]')!;
        await act(async () => button.click());
        expect(playSound).toHaveBeenCalledWith('notification-3');
    });

    it('disables preview when the chosen sound is none', async () => {
        notificationPreferences.setCompletionSound('none');
        await draw();
        expect(element.querySelector<HTMLButtonElement>('[aria-label="Play chat completed sound"]')?.disabled).toBe(
            true
        );
    });

    it('allows sounds in an open chat when switched on', async () => {
        await draw();
        const control = element.querySelector<HTMLInputElement>('input[aria-label="Notify in the open chat"]')!;
        await act(async () => control.click());
        expect(notificationPreferences.playInOpenChat).toBe(true);
    });
});
