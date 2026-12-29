import * as m from '@clowdy/i18n/messages';
import { shownRunStatus } from '@clowdy/protocol';

import { RUN_STATUS_VIEW, type StatusTone } from '../shared/runStatus';
import { showsWorkProgressForTone, workPlanProgress, workProgressLabel } from '../shared/WorkProgressPill';

import type { AutoAnswerCountdown } from '@clowdy/protocol';
import type { ActivityEntry, ActivityStore } from '../stores/ActivityStore';

/** How a row of the activity list shows its state, the same in the dropdown and in the system's Dynamic Island. */
export function activityRowStatus(entry: ActivityEntry, activity: Pick<ActivityStore, 'runs'>) {
    const run = activity.runs.get(entry.id);
    const status = run && shownRunStatus(run);
    const plan = entry.kind === 'chat' ? run?.workPlan : undefined;
    const finish = (
        baseLabel: string,
        tone: StatusTone,
        options: { ring?: boolean; live?: boolean; autoAnswer?: AutoAnswerCountdown } = {}
    ) => {
        const progress = showsWorkProgressForTone(tone) ? workPlanProgress(plan) : undefined;
        const preferCurrentStep = tone === 'success' && !options.ring;
        return {
            label: progress ? workProgressLabel(baseLabel, progress, preferCurrentStep) : baseLabel,
            tone,
            ring: options.ring ?? false,
            live: options.live ?? false,
            autoAnswer: options.autoAnswer,
            progress,
            plan: progress ? plan : undefined,
        };
    };

    if (status === 'failed' || status === 'blocked' || status === 'queued')
        return finish(RUN_STATUS_VIEW[status].label, RUN_STATUS_VIEW[status].tone);
    if (entry.attention || status === 'waiting_user')
        return finish(m.desktop_settings_activity_waiting(), 'accent', { autoAnswer: run?.autoAnswer });
    if (entry.unread && entry.intermediateReply) return finish(m.desktop_settings_activity_unread_reply(), 'warning');
    if (entry.context || (entry.kind === 'chat' && entry.workingInside && status !== 'running'))
        return finish(m.desktop_settings_activity_agents_inside(), 'success', { ring: true });
    if (entry.unread)
        return finish(
            entry.intermediateReply
                ? m.desktop_settings_activity_unread_reply()
                : m.desktop_settings_activity_unread_completion(),
            'warning'
        );
    return finish(m.desktop_settings_activity_working(), 'success', { live: status === 'running' });
}
