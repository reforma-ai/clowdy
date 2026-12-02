// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { expect, it, vi } from 'vitest';

import { notificationPreferences } from './notificationPreferences';
import { showNotificationToast } from './notificationToast';

import type { RootStore } from '../../stores/RootStore';

it('keeps an in-app notification until the window is focused and opens its chat', () => {
    const info = vi.spyOn(toast, 'info').mockReturnValue('toast');
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const openChat = vi.fn();
    const closeSettings = vi.fn();
    const root = {
        selectProject: vi.fn((_id, options) => options.after()),
        ui: { closeSettings, forProject: () => ({ openChat }) },
    } as unknown as RootStore;
    notificationPreferences.setScope('chats');
    showNotificationToast({ title: 'Example', body: 'Chat finished', projectId: 'p1', chatId: 'c1' }, root);
    expect(info).not.toHaveBeenCalled();
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ timeout: 12_000 }));
    info.mock.calls[0][0].press?.onPress();
    expect(openChat).toHaveBeenCalledWith('c1');
    expect(closeSettings).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
});

it('drops a queued notification if notifications are disabled before the window gains focus', () => {
    const info = vi.spyOn(toast, 'info').mockReturnValue('toast');
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    notificationPreferences.setScope('chats');
    showNotificationToast({ title: 'Example', body: 'Chat finished', projectId: 'p1', chatId: 'c1' }, {} as RootStore);
    notificationPreferences.setScope('none');
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(info).not.toHaveBeenCalled();
    notificationPreferences.setScope('chats');
    vi.restoreAllMocks();
});
