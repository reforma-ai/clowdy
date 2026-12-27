import * as m from '@clowdy/i18n/messages';

import type { BackendTaskChatActivity } from '@clowdy/protocol';

const RUN_STATUS: Record<string, string> = {
    get queued() {
        return m.desktop_status_queued();
    },
    get running() {
        return m.desktop_status_working();
    },
    get waiting_background() {
        return m.desktop_status_working();
    },
    get waiting_user() {
        return m.desktop_conversation_waiting_for_an_answer();
    },
    blocked: 'Blocked',
    get succeeded() {
        return m.desktop_workspace_finished();
    },
    get failed() {
        return m.desktop_status_failed();
    },
    get cancelled() {
        return m.desktop_connections_stopped();
    },
    get interrupted() {
        return m.desktop_status_interrupted();
    },
};

export function activityStatus(activity: Pick<BackendTaskChatActivity, 'state' | 'runStatus'>): string {
    if (activity.state === 'pending') return m.desktop_workspace_starting();
    if (activity.state === 'failed') return m.desktop_connections_couldn_t_start();
    if (activity.runStatus === null) return m.desktop_connections_not_started();
    return RUN_STATUS[activity.runStatus] ?? m.desktop_status_working();
}
