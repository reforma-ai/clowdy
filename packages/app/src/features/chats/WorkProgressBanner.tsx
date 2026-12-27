import { Chip } from '@clowdy/components/Chip';
import { Collapsible, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { shownRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { use, useState } from 'react';

import {
    RUN_STATUS_VIEW,
    WORK_PLAN_STATUS_VIEW,
    WorkProgressPill,
    WorkProgressTooltip,
    workPlanProgress,
    workProgressLabel,
} from '../../shared';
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
    const tone = shown === 'succeeded' ? 'success' : RUN_STATUS_VIEW[shown].tone;
    const statusLabel =
        shown === 'waiting_background'
            ? m.desktop_conversation_waiting_for_background_work()
            : RUN_STATUS_VIEW[shown].label;
    const pillLabel = workProgressLabel(statusLabel, progress, active);

    const pill = <WorkProgressPill completed={completed} total={total} tone={tone} live={shown === 'running'} />;

    const indicator = isPopover ? (
        <span className={styles.workProgressStatic} role="img" aria-label={pillLabel}>
            {pill}
        </span>
    ) : (
        <WorkProgressTooltip
            label={pillLabel}
            plan={expanded ? undefined : plan}
            status={!active ? { label: statusLabel, tone } : undefined}
            placement="top"
            nonInteractiveTrigger
        >
            <span
                className={styles.workProgressAction}
                role="img"
                aria-label={pillLabel}
                onClick={() => setExpanded(value => !value)}
            >
                {pill}
            </span>
        </WorkProgressTooltip>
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
                        stacked={Boolean(description)}
                        description={
                            description ? (
                                <Text slot="description" variant="xs" color="secondary" truncate title={description}>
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
            <SummaryGroup title={title} summary={indicator} label={title}>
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
                            <ComposerBannerHeader expanded={state.isExpanded} action={indicator}>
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
