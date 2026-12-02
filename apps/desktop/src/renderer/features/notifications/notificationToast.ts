import { toast } from '@clowdy/components/Toast';

import { notificationPreferences } from './notificationPreferences';

import type { DesktopNotification } from '../../../shared/bridge';
import type { RootStore } from '../../stores/RootStore';

const pending: Array<{ notification: DesktopNotification; root: RootStore }> = [];

function flush(): void {
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    window.removeEventListener('focus', flush);
    document.removeEventListener('visibilitychange', flush);
    for (const { notification, root } of pending.splice(0)) {
        if (notificationPreferences.scope === 'none') continue;
        toast.info({
            title: notification.title,
            message: notification.body,
            action: {
                label: 'Open chat',
                onPress: () =>
                    root.selectProject(notification.projectId, {
                        after: () => {
                            root.ui.closeSettings();
                            root.ui.forProject(notification.projectId).openChat(notification.chatId);
                        },
                    }),
            },
        });
    }
}

/** Keep in-app notifications until the window can show them. */
export function showNotificationToast(notification: DesktopNotification, root: RootStore): void {
    pending.push({ notification, root });
    window.addEventListener('focus', flush);
    document.addEventListener('visibilitychange', flush);
    flush();
}
