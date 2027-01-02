import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { automationRunOfPush } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { AutoAnswerMark, useAutoAnswerRemaining } from '../../shared/AutoAnswerDot';
import { ProjectIcon } from '../../shared/ProjectIcon';
import { StatusDot } from '../../shared/StatusDot';
import { openNotification } from '../automations/openNotification';
import { projectOfSpace } from '../automations/waitingRuns';
import { notificationPreferences } from './notificationPreferences';

import type { AutoAnswerCountdown } from '@clowdy/protocol';
import type { DesktopNotification } from '../../bridge/bridge';
import type { RootStore } from '../../stores/RootStore';

interface ToastOptions {
    /** It is about several Spaces, so it names none. */
    isAboutSeveral?: boolean;
}

const pending: Array<{ notification: DesktopNotification; root: RootStore; options: ToastOptions }> = [];

function TimedAttentionMark({ autoAnswer }: { autoAnswer: AutoAnswerCountdown }) {
    const remainingMs = useAutoAnswerRemaining(autoAnswer.at);
    return <AutoAnswerMark autoAnswer={autoAnswer} remainingMs={remainingMs} />;
}

const AttentionMark = observer(function AttentionMark({ root, runId }: { root: RootStore; runId?: string }) {
    const autoAnswer = runId ? root.activity.runs.get(runId)?.autoAnswer : undefined;
    return autoAnswer ? <TimedAttentionMark autoAnswer={autoAnswer} /> : <StatusDot tone="accent" />;
});

function flush(): void {
    if (document.visibilityState !== 'visible' || !document.hasFocus()) return;
    window.removeEventListener('focus', flush);
    document.removeEventListener('visibilitychange', flush);
    for (const { notification, root, options } of pending.splice(0)) {
        if (notificationPreferences.scope === 'none') continue;
        if (notification.body === 'Chat replied' && !notificationPreferences.intermediateReply) continue;
        const run = automationRunOfPush(notification);
        const projectId = run ? projectOfSpace(root, run.spaceId) : root.uiProjectIdFor(notification.projectId);
        const project = projectId === undefined || options.isAboutSeveral ? undefined : root.projectById(projectId);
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
            ...(kind === 'attention' && { icon: <AttentionMark root={root} runId={notification.runId} /> }),
            title: notification.title,
            message:
                notification.body === 'Chat finished'
                    ? m.desktop_conversation_chat_finished()
                    : notification.body === 'Chat needs your attention'
                      ? m.desktop_conversation_chat_needs_your_attention()
                      : notification.body === 'Chat failed'
                        ? m.desktop_conversation_chat_failed()
                        : notification.body === 'Chat replied'
                          ? m.desktop_conversation_chat_replied()
                          : notification.body,
            timeout: 12_000,
            press: {
                label: m.desktop_conversation_open_notification_chat({ title: notification.title }),
                onPress: () => openNotification(root, notification),
            },
        });
    }
}

/** Keep in-app notifications until the window can show them. */
export function showNotificationToast(
    notification: DesktopNotification,
    root: RootStore,
    options: ToastOptions = {}
): void {
    pending.push({ notification, root, options });
    window.addEventListener('focus', flush);
    document.addEventListener('visibilitychange', flush);
    flush();
}
