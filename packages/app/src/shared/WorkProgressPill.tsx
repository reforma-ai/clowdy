import { Button } from '@clowdy/components/Button';
import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { RowControls } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { Tooltip, type TooltipProps } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { cn, useMediaQuery } from '@clowdy/lib';
import { useCompactScreen } from '@clowdy/lib/compactScreen';
import { useEffect, useRef, useState } from 'react';
import { Dialog } from 'react-aria-components';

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

/** Whether a run status tone may show the compact progress pill (warning/accent stay plain dots so they do not read as still running). */
export const showsWorkProgressForTone = (tone: StatusTone): boolean => tone !== 'warning' && tone !== 'accent';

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
    dot?: boolean;
    live?: boolean;
    ring?: boolean;
    className?: string;
}

/** Compact pill showing completed/total work-plan step counts, optionally beside a status dot, with a circular progress border: green while work goes on, gray otherwise. */
export function WorkProgressPill({
    completed,
    total,
    tone = 'success',
    dot = true,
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
            data-ring={ring || undefined}
        >
            <span className={styles.count}>{`${completed}/${total}`}</span>
            {dot && (
                <StatusDot
                    size="sm"
                    status={live && !ring ? 'running' : undefined}
                    tone={tone}
                    className={ring ? styles.ring : undefined}
                />
            )}
        </span>
    );
}

/** Numbered squircle badge shown at the start of a work-progress step row, matching ask-user option markers. */
export function WorkStepNumber({ number }: { number: number }) {
    return (
        <span className={styles.stepNumber} aria-hidden>
            {number}
        </span>
    );
}

/** Floating white card showing every step of a work plan with its status chip. */
export function WorkProgressCard({ plan }: { plan: WorkPlan }) {
    const completed = plan.steps.filter(step => step.status === 'completed').length;

    return (
        <div className={styles.card}>
            <div className={styles.cardHeader}>
                <Text variant="xs" weight="medium">
                    {m.desktop_conversation_work_progress()}
                </Text>
                <Text variant="xs" color="secondary">
                    {m.desktop_conversation_work_progress_completed({ completed, total: plan.steps.length })}
                </Text>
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
                            <span className={styles.cardStepLead}>
                                <WorkStepNumber number={index + 1} />
                                <Text as="span" variant="xs" className={styles.cardStepTitle}>
                                    {title}
                                </Text>
                            </span>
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

/** Shows the full step-list card on hover (desktop) or tap in a popover (mobile and touch), falling back to the plain status tooltip when there is no work plan. */
export function WorkProgressTooltip({
    label,
    plan,
    placement,
    children,
}: {
    label: string;
    plan?: WorkPlan;
    placement?: TooltipProps['placement'];
    children: ReactNode;
}) {
    const hasPlan = Boolean(plan?.steps.length);
    const isCompact = useCompactScreen();
    const isTouchPointer = useMediaQuery('(hover: none), (pointer: coarse)');
    const tapCard = hasPlan && (isCompact || isTouchPointer);
    const [open, setOpen] = useState(false);
    const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);

    useEffect(() => {
        if (!tapCard && open) setOpen(false);
    }, [tapCard, open]);

    if (tapCard) {
        return (
            <RowControls className={styles.triggerControls}>
                <Button
                    ref={triggerRef}
                    variant="transparent"
                    color="secondary"
                    size="unset"
                    preventFocusOnPress
                    className={styles.triggerButton}
                    aria-label={label}
                    aria-haspopup="dialog"
                    aria-expanded={open}
                    data-open={open || undefined}
                    onPress={() => setOpen(current => !current)}
                >
                    {children}
                </Button>
                {open && (
                    <Popover
                        triggerRef={triggerRef}
                        isOpen={open}
                        onOpenChange={setOpen}
                        shouldCloseOnInteractOutside={element => !triggerRef.current?.contains(element)}
                        placement={placement}
                        offset={6}
                        spacing="none"
                        className={styles.cardPopover}
                    >
                        <Dialog className={styles.cardDialog} aria-label={m.desktop_conversation_work_progress()}>
                            <WorkProgressCard plan={plan!} />
                        </Dialog>
                    </Popover>
                )}
            </RowControls>
        );
    }

    return (
        <Tooltip
            content={hasPlan ? <WorkProgressCard plan={plan!} /> : label}
            placement={placement}
            className={hasPlan ? styles.cardTooltip : undefined}
        >
            {children}
        </Tooltip>
    );
}
