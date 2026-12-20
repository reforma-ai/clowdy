import * as m from '@clowdy/i18n/messages';
import { shownRunStatus } from '@clowdy/protocol';

import { i18nDaemon } from './i18nDaemon';

import type { Run, RunStatus } from '@clowdy/protocol';

export type StatusTone = 'success' | 'warning' | 'danger' | 'accent' | 'neutral';

export interface RunStatusView {
    label: string;
    tone: StatusTone;
}

/** How the UI names a run's status, and which color family it takes. */
export const RUN_STATUS_VIEW: Record<RunStatus, RunStatusView> = {
    queued: {
        get label() {
            return m.desktop_status_queued();
        },
        tone: 'neutral',
    },
    running: {
        get label() {
            return m.desktop_status_working();
        },
        tone: 'success',
    },
    // Not "Waiting": nobody is asked for anything and nothing is stuck, the agent's own work goes on after its turn (green, without the pulse of "Working").
    waiting_background: {
        get label() {
            return m.desktop_status_background();
        },
        tone: 'success',
    },
    waiting_user: {
        get label() {
            return m.desktop_status_waiting();
        },
        tone: 'accent',
    },
    blocked: { label: 'Blocked', tone: 'warning' },
    succeeded: { label: 'Done', tone: 'neutral' },
    failed: {
        get label() {
            return m.desktop_status_failed();
        },
        tone: 'danger',
    },
    cancelled: {
        get label() {
            return m.desktop_status_cancelled();
        },
        tone: 'neutral',
    },
    interrupted: {
        get label() {
            return m.desktop_status_interrupted();
        },
        tone: 'neutral',
    },
};

/** A question can take precedence over the daemon's running or background status. */
export function localizedRunReason(run: Pick<Run, 'status' | 'statusReason' | 'statusReasonMessage' | 'awaitingUser'>) {
    if (shownRunStatus(run) !== run.status) return m.desktop_status_waiting_for_you();

    return run.statusReason === undefined ? undefined : i18nDaemon(run.statusReason, run.statusReasonMessage);
}
