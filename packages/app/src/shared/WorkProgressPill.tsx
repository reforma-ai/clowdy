import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { Text } from '@clowdy/components/Text';
import { Tooltip, type TooltipProps } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { cn } from '@clowdy/lib';

import { StatusDot } from './StatusDot';
import styles from './WorkProgressPill.module.css';

import type { WorkPlan, WorkPlanStep } from '@clowdy/protocol';
import type { CSSProperties, ReactNode } from 'react';
import type { StatusTone } from './runStatus';

export const WORK_PLAN_STATUS_VIEW: Record<WorkPlanStep['status'], { label: () => string; tone: ChipTone }> = {
    completed: { label: m.desktop_conversation_done, tone: 'success' },
    in_progress: { label: m.desktop_conversation_in_progress, tone: 'accent' },
    pending: { label: m.desktop_conversation_pending, tone: 'neutral' },
    cancelled: { label: m.desktop_status_cancelled, tone: 'neutral' },
};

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
export function workProgressLabel(statusLabel: string, progress: WorkPlanProgress, preferCurrentStep = false): string {
    const counts = m.desktop_conversation_work_progress_completed({
        completed: progress.completed,
        total: progress.total,
    });
    return `${preferCurrentStep ? (progress.currentStep ?? statusLabel) : statusLabel}, ${counts}`;
}

export interface WorkProgressPillProps {
    completed: number;
    total: number;
    tone?: StatusTone;
    borderTone?: StatusTone;
    live?: boolean;
    ring?: boolean;
    className?: string;
}

/** Compact pill showing completed/total work-plan step counts beside a status dot, with a circular progress border. */
export function WorkProgressPill({
    completed,
    total,
    tone = 'success',
    borderTone = tone,
    live = false,
    ring = false,
    className,
}: WorkProgressPillProps) {
    const percent = total > 0 ? Math.min(100, Math.max(0, Math.round((completed / total) * 1000) / 10)) : 0;

    return (
        <span
            className={cn(styles.pill, className)}
            style={{ '--work-progress': `${percent}%` } as CSSProperties}
            data-work-progress=""
            data-tone={tone}
            data-border-tone={borderTone}
            data-ring={ring || undefined}
        >
            <span className={styles.count}>{`${completed}/${total}`}</span>
            <StatusDot
                size="sm"
                status={live && !ring ? 'running' : undefined}
                tone={tone}
                className={ring ? styles.ring : undefined}
            />
        </span>
    );
}

/** Floating white card showing every step of a work plan with its status chip. */
export function WorkProgressCard({ plan, status }: { plan: WorkPlan; status?: { label: string; tone: StatusTone } }) {
    const completed = plan.steps.filter(step => step.status === 'completed').length;

    return (
        <div className={styles.card}>
            <div className={styles.cardHeader}>
                <Text variant="xs" weight="medium">
                    {m.desktop_conversation_work_progress()}
                </Text>
                <div className={styles.cardMeta}>
                    {status && (
                        <Chip shape="pill" tone={status.tone} className={styles.cardChip}>
                            {status.label}
                        </Chip>
                    )}
                    <Text variant="xs" color="secondary">
                        {m.desktop_conversation_work_progress_completed({ completed, total: plan.steps.length })}
                    </Text>
                </div>
            </div>
            {plan.explanation && (
                <Text variant="xs" color="secondary" className={styles.cardExplanation}>
                    {plan.explanation}
                </Text>
            )}
            <ul className={styles.cardSteps}>
                {plan.steps.map(({ id, title, status }, index) => {
                    const { label, tone } = WORK_PLAN_STATUS_VIEW[status];
                    return (
                        <li key={`${index}-${id ?? title}`} className={styles.cardStep}>
                            <Text as="span" variant="xs" className={styles.cardStepTitle}>
                                {title}
                            </Text>
                            <Chip shape="pill" tone={tone} className={styles.cardChip}>
                                {label()}
                            </Chip>
                        </li>
                    );
                })}
            </ul>
        </div>
    );
}

/** Shows the full step-list card when a work plan exists, or falls back to the plain status tooltip. */
export function WorkProgressTooltip({
    label,
    plan,
    status,
    placement,
    nonInteractiveTrigger,
    children,
}: {
    label: string;
    plan?: WorkPlan;
    status?: { label: string; tone: StatusTone };
    placement?: TooltipProps['placement'];
    nonInteractiveTrigger?: boolean;
    children: ReactNode;
}) {
    const hasPlan = Boolean(plan?.steps.length);

    return (
        <Tooltip
            content={hasPlan ? <WorkProgressCard plan={plan!} status={status} /> : label}
            placement={placement}
            nonInteractiveTrigger={nonInteractiveTrigger}
            className={hasPlan ? styles.cardTooltip : undefined}
        >
            {children}
        </Tooltip>
    );
}
