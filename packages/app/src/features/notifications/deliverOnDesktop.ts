import { projectGroupIcon } from '../native-activity/nativeActivity';
import { cachedProjectIconDataUrl, rasterizeProjectIcon } from '../native-activity/projectIconPng';
import { notificationPreferences } from './notificationPreferences';
import { showNotificationToast } from './notificationToast';

import type { AutoAnswerCountdown, ProjectId } from '@clowdy/protocol';
import type { DesktopNotification } from '../../bridge/bridge';
import type { RootStore } from '../../stores/RootStore';

/** Shows a notification of a computer where the person wants it: on the island, as one of the system, or in the window when neither is there. */
export function deliverOnDesktop(
    root: RootStore,
    notification: DesktopNotification,
    {
        body,
        projectId,
        countdown,
    }: {
        /** The words for the island. The system and the window say a chat's own in the person's language themselves. */
        body: string;
        /** The Space it is about, as this window lists it. Absent when it is about several. */
        projectId?: ProjectId;
        /** `isLate`: the icon took a while, so the countdown may be another one by now. */
        countdown?: (isLate: boolean) => AutoAnswerCountdown | undefined;
    }
): void {
    const inWindow = () =>
        projectId === undefined
            ? showNotificationToast(notification, root, { isAboutSeveral: true })
            : showNotificationToast(notification, root);
    const delivery = notificationPreferences.effectiveDelivery();
    const islandNotify = window.desktop?.nativeActivity?.notify;
    if (delivery === 'island' && islandNotify) {
        const project = projectId === undefined ? undefined : root.projectById(projectId);
        const projectIcon = project ? projectGroupIcon(root, project) : undefined;
        const iconSrc = project ? root.projectIcons?.src?.(project) : undefined;
        const readyIcon = cachedProjectIconDataUrl(iconSrc);
        const send = (projectIconDataUrl: string | undefined, isLate: boolean) => {
            const autoAnswer = countdown?.(isLate);
            void islandNotify({
                kind: notification.kind,
                title: notification.title,
                body,
                ...(project?.name && { projectName: project.name }),
                ...(projectIcon && { projectIcon }),
                ...(projectIconDataUrl && { projectIconDataUrl }),
                projectId: notification.projectId,
                chatId: notification.chatId,
                ...(notification.runId && { runId: notification.runId }),
                ...(autoAnswer && { autoAnswer: { from: autoAnswer.from, at: autoAnswer.at } }),
            })
                .then(shown => {
                    if (!shown) inWindow();
                })
                .catch(inWindow);
        };
        if (iconSrc && !readyIcon) void rasterizeProjectIcon(iconSrc).then(icon => send(icon, true));
        else send(readyIcon, false);
        return;
    }
    const { showNotification, notificationFailureDetails } = window.desktop ?? {};
    if (delivery !== 'system' || !showNotification || !notificationFailureDetails) inWindow();
    else void showNotification(notification).catch(inWindow);
}
