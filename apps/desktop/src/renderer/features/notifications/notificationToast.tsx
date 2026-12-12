import { toast } from '@clowdy/components/Toast';

import { ProjectIcon } from '../../shared/ProjectIcon';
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
        if (notification.body === 'Chat replied' && !notificationPreferences.intermediateReply) continue;
        const uiProjectId =
            typeof root.uiProjectIdFor === 'function'
                ? root.uiProjectIdFor(notification.projectId)
                : notification.projectId;
        const project =
            root.projects.find(candidate => candidate.id === notification.projectId) ??
            root.navigationProjects?.find(candidate => candidate.id === uiProjectId) ??
            root.projectState?.(notification.projectId)?.project;
        // Older shells can report a failure without the event kind.
        const kind =
            notification.kind ??
            (notification.body === 'Chat finished'
                ? 'completion'
                : notification.body === 'Chat needs your attention'
                  ? 'attention'
                  : notification.body === 'Chat failed'
                    ? 'failure'
                    : undefined);
        toast.show({
            type:
                kind === 'completion'
                    ? 'success'
                    : kind === 'attention'
                      ? 'accent'
                      : kind === 'failure'
                        ? 'error'
                        : 'info',
            source: project && { label: project.name, icon: <ProjectIcon project={project} size={12} /> },
            title: notification.title,
            message: notification.body,
            timeout: 12_000,
            press: {
                label: `Open chat: ${notification.title}`,
                onPress: () => root.activity.open(notification.projectId, notification.chatId),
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
