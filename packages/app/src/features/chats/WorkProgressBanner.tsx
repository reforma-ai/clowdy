import { Chip, type ChipTone } from '@clowdy/components/Chip';
import { Collapsible, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { shownRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { PriorityMark } from '../tasks/taskPriority';
import { ComposerBanner, ComposerBannerHeader, ComposerBannerList } from './ComposerBanner';
import styles from './ComposerBanner.module.css';

import type { Run, WorkPlan, WorkPlanStep } from '@clowdy/protocol';

const STATUS_VIEW: Record<WorkPlanStep['status'], { label: () => string; tone: ChipTone }> = {
    completed: { label: m.desktop_conversation_done, tone: 'success' },
    in_progress: { label: m.desktop_conversation_in_progress, tone: 'accent' },
    pending: { label: m.desktop_conversation_pending, tone: 'neutral' },
    cancelled: { label: m.desktop_status_cancelled, tone: 'neutral' },
};

/** A provider's work-progress checklist for the current or latest finished turn. */
export const WorkProgressBanner = observer(function WorkProgressBanner({ run, plan }: { run: Run; plan: WorkPlan }) {
    const [expanded, setExpanded] = useState(false);
    const shown = shownRunStatus(run);
    const active = shown === 'running' || shown === 'waiting_background';
    const completed = plan.steps.filter(step => step.status === 'completed').length;
    const current = active ? plan.steps.find(step => step.status === 'in_progress') : undefined;
    const title = m.desktop_conversation_work_progress();
    const summary =
        completed > 0 && completed === plan.steps.length ? m.desktop_conversation_work_progress_all_set() : title;

    return (
        <ComposerBanner className={styles.workProgress} role="group" aria-label={title}>
            <Collapsible as="Fragment" open={expanded} onOpenChange={setExpanded}>
                {({ state }) => (
                    <>
                        <CollapsibleTrigger asChild>
                            <ComposerBannerHeader
                                expanded={state.isExpanded}
                                action={
                                    <div
                                        className={styles.segments}
                                        role="group"
                                        aria-label={m.desktop_conversation_work_progress_completed({
                                            completed,
                                            total: plan.steps.length,
                                        })}
                                        onClick={() => setExpanded(value => !value)}
                                    >
                                        {plan.steps.map(({ id, title, status }, index) => {
                                            const { label, tone } = STATUS_VIEW[status];
                                            const statusLabel = label();
                                            return (
                                                <Tooltip
                                                    key={`${index}-${id ?? title}`}
                                                    delay={150}
                                                    warmUp
                                                    placement="top"
                                                    nonInteractiveTrigger
                                                    content={
                                                        <span className={styles.segmentTip}>
                                                            <span>{title}</span>
                                                            <Chip
                                                                shape="pill"
                                                                tone={tone}
                                                                className={styles.segmentTipStatus}
                                                            >
                                                                {statusLabel}
                                                            </Chip>
                                                        </span>
                                                    }
                                                >
                                                    <span
                                                        className={styles.segmentHit}
                                                        role="img"
                                                        data-status={status}
                                                        aria-label={`${title}, ${statusLabel}`}
                                                    >
                                                        <span className={styles.segment} aria-hidden />
                                                    </span>
                                                </Tooltip>
                                            );
                                        })}
                                    </div>
                                }
                            >
                                {current ? (current.activeTitle ?? current.title) : summary}
                            </ComposerBannerHeader>
                        </CollapsibleTrigger>
                        <ComposerBannerList
                            label={title}
                            interactive={false}
                            header={
                                plan.explanation ? (
                                    <Text variant="xs" color="secondary">
                                        {plan.explanation}
                                    </Text>
                                ) : undefined
                            }
                        >
                            {plan.steps.map(({ id, title, status, priority, description }, index) => {
                                const { label, tone } = STATUS_VIEW[status];
                                const statusLabel = label();
                                return (
                                    <GridListItem
                                        key={`${index}-${id ?? title}`}
                                        plateless="always"
                                        className={styles.staticStep}
                                        textValue={title}
                                        aria-label={`${title}, ${statusLabel}`}
                                        stacked={Boolean(description)}
                                        description={
                                            description ? (
                                                <Text
                                                    slot="description"
                                                    variant="xs"
                                                    color="secondary"
                                                    truncate
                                                    title={description}
                                                >
                                                    {description}
                                                </Text>
                                            ) : undefined
                                        }
                                        endAffix={
                                            <Chip shape="pill" tone={tone}>
                                                {statusLabel}
                                            </Chip>
                                        }
                                    >
                                        <Text slot="label" variant="xs" className={styles.stepTitle}>
                                            <Text
                                                variant="xs"
                                                truncate
                                                className={styles.stepTitleText}
                                                title={title}
                                                aria-current={active && status === 'in_progress' ? 'step' : undefined}
                                            >
                                                {title}
                                            </Text>
                                            {priority && <PriorityMark priority={priority} />}
                                        </Text>
                                    </GridListItem>
                                );
                            })}
                        </ComposerBannerList>
                    </>
                )}
            </Collapsible>
        </ComposerBanner>
    );
});
