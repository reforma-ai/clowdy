import { Collapsible, CollapsibleTrigger } from '@clowdy/components/Collapsible';
import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Robot2 } from '@clowdy/icons/14';
import { shownRunStatus } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { RUN_STATUS_VIEW } from '../../shared/runStatus';
import { useOptionalProjectState } from '../../stores/hooks';
import { PriorityMark } from '../tasks/taskPriority';
import { ComposerBanner, ComposerBannerHeader, ComposerBannerList, ComposerBannerStatus } from './ComposerBanner';
import styles from './ComposerBanner.module.css';
import { agentRowLabel, summaryWork } from './runningAgentRows';

import type { Run, WorkPlan, WorkPlanStep } from '@clowdy/protocol';

const labels: Record<WorkPlanStep['status'], () => string> = {
    completed: m.desktop_conversation_done,
    in_progress: m.desktop_conversation_in_progress,
    pending: m.desktop_conversation_pending,
    cancelled: m.desktop_status_cancelled,
};

/** A provider's checklist and the latest agent activity observed by Clowdy during this run. */
export const WorkProgressBanner = observer(function WorkProgressBanner({ run, plan }: { run: Run; plan: WorkPlan }) {
    const project = useOptionalProjectState();
    const chat = run.chatId && project?.chats.get(run.chatId);
    const activity = project && chat ? summaryWork(project, chat).rows : [];
    const latest = activity.reduce<(typeof activity)[number] | undefined>((latest, row) => {
        const at = activityAt(row);
        return at >= (run.activeSince ?? run.createdAt) && (!latest || at > activityAt(latest)) ? row : latest;
    }, undefined);
    const completed = plan.steps.filter(step => step.status === 'completed').length;
    const current = plan.steps.find(step => step.status === 'in_progress');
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
                                        aria-current={status === 'in_progress' ? 'step' : undefined}
                                    >
                                        {title}
                                    </Text>
                                </GridListItem>
                            ))}
                        </ComposerBannerList>
                    </>
                )}
            </Collapsible>
            {latest && (
                <ComposerBannerStatus
                    icon={<Robot2 />}
                    detail={
                        latest.run?.status === 'succeeded'
                            ? m.desktop_conversation_done()
                            : latest.run
                              ? RUN_STATUS_VIEW[shownRunStatus(latest.run)].label
                              : m.desktop_status_queued()
                    }
                >
                    {latest.kind === 'thread' ? latest.chat.title : agentRowLabel(latest.run)}
                </ComposerBannerStatus>
            )}
        </ComposerBanner>
    );
});

function activityAt(row: { createdAt: number; run?: Run }) {
    return row.run?.finishedAt ?? row.run?.activeSince ?? row.createdAt;
}
