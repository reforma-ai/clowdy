// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { expect, it, vi } from 'vitest';

import { notificationPreferences } from './notificationPreferences';
import { showNotificationToast } from './notificationToast';

import type { RootStore } from '../../stores/RootStore';

it('keeps an in-app notification until the window is focused and opens its chat', () => {
    const info = vi.spyOn(toast, 'show').mockReturnValue('toast');
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const openChat = vi.fn();

    const root = {
        projects: [{ id: 'p1', name: 'Clowdy' }],
        uiProjectIdFor: (id: string) => id,
        projectState: () => undefined,
        activity: { open: openChat },
    } as unknown as RootStore;
    notificationPreferences.setScope('chats');
    showNotificationToast(
        { kind: 'completion', title: 'Example', body: 'Chat finished', projectId: 'p1', chatId: 'c1' },
        root
    );
    expect(info).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
            timeout: 12_000,
            type: 'success',
            source: expect.objectContaining({ label: 'Clowdy' }),
        })
    );
    info.mock.calls[0][0].press?.onPress();
    expect(openChat).toHaveBeenCalledWith('p1', 'c1');
    vi.restoreAllMocks();
});

it('drops a queued notification if notifications are disabled before the window gains focus', () => {
    const info = vi.spyOn(toast, 'show').mockReturnValue('toast');
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    notificationPreferences.setScope('chats');
    showNotificationToast(
        { kind: 'completion', title: 'Example', body: 'Chat finished', projectId: 'p1', chatId: 'c1' },
        { projects: [], uiProjectIdFor: (id: string) => id, projectState: () => undefined } as unknown as RootStore
    );
    notificationPreferences.setScope('none');
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(info).not.toHaveBeenCalled();
    notificationPreferences.setScope('chats');
    vi.restoreAllMocks();
});

it('shows attention notifications with the accent tone', () => {
    const show = vi.spyOn(toast, 'show').mockReturnValue('toast');
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    notificationPreferences.setScope('chats');
    showNotificationToast(
        { kind: 'attention', title: 'Example', body: 'Chat needs your attention', projectId: 'p1', chatId: 'c1' },
        { projects: [], uiProjectIdFor: (id: string) => id, projectState: () => undefined } as unknown as RootStore
    );
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ type: 'accent' }));
    vi.restoreAllMocks();
});

it.each([
    ['Chat finished', 'success'],
    ['Chat needs your attention', 'accent'],
    ['Chat failed', 'error'],
])('retains the tone for legacy shell failure %s', (body, type) => {
    const show = vi.spyOn(toast, 'show').mockReturnValue('toast');
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    notificationPreferences.setScope('chats');
    showNotificationToast({ title: 'Example', body, projectId: 'p1', chatId: 'c1' }, {
        projects: [],
        uiProjectIdFor: (id: string) => id,
        projectState: () => undefined,
    } as unknown as RootStore);
    expect(show).toHaveBeenCalledWith(expect.objectContaining({ type }));
    vi.restoreAllMocks();
});
