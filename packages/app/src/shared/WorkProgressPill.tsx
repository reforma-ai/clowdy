import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';

import { StatusDot } from './StatusDot';
import styles from './WorkProgressPill.module.css';

import type { WorkPlan } from '@clowdy/protocol';
import type { CSSProperties } from 'react';

export interface WorkPlanProgress {
    completed: number;
    total: number;
    currentStep?: string;
}

/** Summarizes a work-plan checklist as completed/total step counts plus the active step label. */
export function workPlanProgress(plan: WorkPlan | undefined): WorkPlanProgress | undefined {
    if (!plan?.steps.length) return undefined;
    const completed = plan.steps.filter(step => step.status === 'completed').length;
    const current = plan.steps.find(step => step.status === 'in_progress');
    return {
        completed,
        total: plan.steps.length,
        ...(current && { currentStep: current.activeTitle ?? current.title }),
    };
}

/** Formats the accessible label and tooltip text for an active work-progress pill. */
export function workProgressLabel(fallbackStatus: string, progress: WorkPlanProgress): string {
    const counts = m.desktop_conversation_work_progress_completed({
        completed: progress.completed,
        total: progress.total,
    });
    return `${progress.currentStep ?? fallbackStatus}, ${counts}`;
}

export interface WorkProgressPillProps {
    completed: number;
    total: number;
    live?: boolean;
    ring?: boolean;
    className?: string;
}

/** Compact pill showing completed/total work-plan step counts beside a green status dot, with a circular progress border. */
export function WorkProgressPill({ completed, total, live = false, ring = false, className }: WorkProgressPillProps) {
    const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((completed / total) * 1000) / 10)) : 0;

    return (
        <span
            className={cn(styles.pill, className)}
            style={{ '--work-progress': `${percent}%` } as CSSProperties}
            data-work-progress=""
            data-ring={ring || undefined}
        >
            <span className={styles.count}>{`${completed}/${total}`}</span>
            <StatusDot
                size="sm"
                status={live && !ring ? 'running' : undefined}
                tone="success"
                className={ring ? styles.ring : undefined}
            />
        </span>
    );
}
