import { Chip } from '@clowdy/components/Chip';
import { Collapsible, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { shownRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { use, useState } from 'react';

import { WORK_PLAN_STATUS_VIEW, WorkStepNumber, workPlanProgress } from '../../shared';
import { PriorityMark } from '../tasks/taskPriority';
import { ComposerBanner, ComposerBannerHeader, ComposerBannerList } from './ComposerBanner';
import styles from './ComposerBanner.module.css';
import { SummaryGroup } from './SummaryRow';
import { ComposerBannerVariantContext } from './summaryContext';

import type { Run, WorkPlan } from '@clowdy/protocol';

/** A provider's work-progress checklist for the current or latest finished turn. */
export const WorkProgressBanner = observer(function WorkProgressBanner({ run, plan }: { run: Run; plan: WorkPlan }) {
    const [expanded, setExpanded] = useState(false);
    const isPopover = use(ComposerBannerVariantContext) === 'popover';
    const shown = shownRunStatus(run);
    const active = shown === 'running' || shown === 'waiting_background';
    const progress = workPlanProgress(plan) ?? { completed: 0, total: plan.steps.length };
    const { completed, total, currentStep } = progress;
    const title = m.desktop_conversation_work_progress();
    const summary = completed > 0 && completed === total ? m.desktop_conversation_work_progress_all_set() : title;

    const segments = (
        <span
            className={styles.segments}
            data-static={isPopover || undefined}
            data-dense={total > 14 || undefined}
            role="group"
            aria-label={m.desktop_conversation_work_progress_completed({
                completed,
                total,
            })}
            onClick={isPopover ? undefined : () => setExpanded(value => !value)}
        >
            {plan.steps.map(({ id, title, status }, index) => {
                const { label, tone } = WORK_PLAN_STATUS_VIEW[status];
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
                                <Chip shape="pill" tone={tone} className={styles.segmentTipStatus}>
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
        </span>
    );

    const list = (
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
                const { label, tone } = WORK_PLAN_STATUS_VIEW[status];
                const statusLabel = label();
                return (
                    <GridListItem
                        key={`${index}-${id ?? title}`}
                        plateless="always"
                        className={styles.staticStep}
                        textValue={title}
                        aria-label={`${title}, ${statusLabel}`}
                        align={description ? 'start' : undefined}
                        stacked={Boolean(description)}
                        icon={<WorkStepNumber number={index + 1} />}
                        description={
                            description ? (
                                <Text
                                    slot="description"
                                    variant="xs"
                                    color="secondary"
                                    className={styles.stepDescription}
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
    );

    if (isPopover) {
        return (
            <SummaryGroup title={title} summary={segments} label={title} collapseId="workProgress">
                <Collapsible as="Fragment" defaultOpen>
                    {list}
                </Collapsible>
            </SummaryGroup>
        );
    }

    return (
        <ComposerBanner role="group" aria-label={title}>
            <Collapsible as="Fragment" open={expanded} onOpenChange={setExpanded}>
                {({ state }) => (
                    <>
                        <CollapsibleTrigger asChild>
                            <ComposerBannerHeader expanded={state.isExpanded} action={segments}>
                                {(active && currentStep) || summary}
                            </ComposerBannerHeader>
                        </CollapsibleTrigger>
                        {list}
                    </>
                )}
            </Collapsible>
        </ComposerBanner>
    );
});
