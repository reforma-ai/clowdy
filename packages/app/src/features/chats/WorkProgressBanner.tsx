import { Collapsible, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { shownRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { PriorityMark } from '../tasks/taskPriority';
import { ComposerBanner, ComposerBannerHeader, ComposerBannerList } from './ComposerBanner';
import styles from './ComposerBanner.module.css';

import type { Run, WorkPlan, WorkPlanStep } from '@clowdy/protocol';

const labels: Record<WorkPlanStep['status'], () => string> = {
    completed: m.desktop_conversation_done,
    in_progress: m.desktop_conversation_in_progress,
    pending: m.desktop_conversation_pending,
    cancelled: m.desktop_status_cancelled,
};

/** A provider's work-progress checklist for the current or latest finished turn. */
export const WorkProgressBanner = observer(function WorkProgressBanner({ run, plan }: { run: Run; plan: WorkPlan }) {
    const shown = shownRunStatus(run);
    const active = shown === 'running' || shown === 'waiting_background';
    const completed = plan.steps.filter(step => step.status === 'completed').length;
    const current = active ? plan.steps.find(step => step.status === 'in_progress') : undefined;
    const title = m.desktop_conversation_work_progress();

    return (
        <ComposerBanner role="group" aria-label={title}>
            <Collapsible as="Fragment" defaultOpen={false}>
                {({ state }) => (
                    <>
                        <CollapsibleTrigger asChild>
                            <ComposerBannerHeader
                                expanded={state.isExpanded}
                                summary={
                                    <Text variant="xs" color="secondary">
                                        {m.desktop_conversation_work_progress_completed({
                                            completed,
                                            total: plan.steps.length,
                                        })}
                                    </Text>
                                }
                            >
                                {current ? (current.activeTitle ?? current.title) : title}
                            </ComposerBannerHeader>
                        </CollapsibleTrigger>
                        <ComposerBannerList
                            label={title}
                            header={
                                plan.explanation ? (
                                    <Text variant="xs" color="secondary">
                                        {plan.explanation}
                                    </Text>
                                ) : undefined
                            }
                        >
                            {plan.steps.map(({ id, title, status, priority, description }, index) => (
                                <GridListItem
                                    key={`${index}-${id ?? title}`}
                                    textValue={title}
                                    aria-label={`${title}, ${labels[status]()}`}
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
                                        <span className={styles.stepEnd}>
                                            {priority && <PriorityMark priority={priority} />}
                                            <Text
                                                variant="xs"
                                                color={status === 'in_progress' ? 'primary' : 'secondary'}
                                            >
                                                {labels[status]()}
                                            </Text>
                                        </span>
                                    }
                                >
                                    <Text
                                        slot="label"
                                        variant="xs"
                                        truncate
                                        title={title}
                                        aria-current={active && status === 'in_progress' ? 'step' : undefined}
                                    >
                                        {title}
                                    </Text>
                                </GridListItem>
                            ))}
                        </ComposerBannerList>
                    </>
                )}
            </Collapsible>
        </ComposerBanner>
    );
});
