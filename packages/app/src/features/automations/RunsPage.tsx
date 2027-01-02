import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { GridList, GridListHeader, GridListItem, GridListSection, ListBoxItem } from '@clowdy/components/List';
import { PanelEmptyState, PanelLoadingState } from '@clowdy/components/Panel';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { MergeInto } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { formatDuration, formatFullTime } from '../../shared/time';
import { titleWhenCut } from '../../shared/titleWhenCut';
import { useNow } from '../../shared/useNow';
import { formatAgo } from '../tasks/taskView';
import styles from './Automations.module.css';
import { useAutomations } from './context';
import { FailedState, PageNote, SectionHead, StateIcon } from './parts';
import { SectionTabs } from './SectionTabs';
import { RUN_STATES, runLine, runTriggerText, shownState } from './text';

import type { AutomationRunFilter, AutomationRunListItem } from '@clowdy/protocol';
import type { RunsList } from './AutomationsStore';

type StateFilter = 'all' | AutomationRunFilter;

const STATE_FILTERS: readonly { id: StateFilter; label: () => string }[] = [
    { id: 'all', label: m.automation_filter_all_states },
    { id: 'active', label: m.automation_filter_active },
    { id: 'waiting', label: m.automation_state_waiting_user },
    { id: 'finished', label: m.automation_filter_finished },
    { id: 'failed', label: m.automation_state_failed },
];

const SECTIONS: Record<AutomationRunFilter, () => string> = {
    active: m.automation_filter_active,
    waiting: m.automation_state_waiting_user,
    finished: m.automation_history,
    failed: m.automation_state_failed,
};

/** The main page of the section: what works and waits now, then what has ended. */
export const RunsPage = observer(function RunsPage({ automationId }: { automationId?: string }) {
    const { store, go } = useAutomations();
    const [state, setState] = useState<StateFilter>('all');
    const lists = (state === 'all' ? (['active', 'finished'] as const) : [state]).map(filter =>
        store.runsOf(filter, automationId)
    );
    const key = `${state}:${automationId ?? ''}`;
    useEffect(() => {
        const stops = lists.map(list => store.followRuns(list));
        return () => stops.forEach(stop => stop());
        // The lists are those of the key.
    }, [store, key]);

    const shown = lists.filter(list => list.runs.length > 0);
    const isLoading = lists.some(list => list.state === 'loading');
    const failed = lists.find(list => list.failure);
    const isFiltered = state !== 'all' || automationId !== undefined;
    const automations = [
        { id: 'all', name: m.automation_filter_all_automations() },
        ...store.automations.map(({ id, name }) => ({ id, name })),
    ];
    if (automationId && !automations.some(({ id }) => id === automationId))
        automations.push({ id: automationId, name: lists[0]?.runs[0]?.automation.name ?? m.automation_deleted() });

    return (
        <>
            <SectionHead>
                <SectionTabs page="runs" />
                <div className={styles.filters}>
                    <Select
                        size="sm"
                        aria-label={m.automation_filter_automation()}
                        className={styles.filter}
                        items={automations}
                        selectedKey={automationId ?? 'all'}
                        onSelectionChange={(id: string) =>
                            go({ page: 'runs', ...(id !== 'all' && { automationId: id }) })
                        }
                    >
                        {({ id, name }) => <ListBoxItem id={id}>{name}</ListBoxItem>}
                    </Select>
                    <Select
                        size="sm"
                        aria-label={m.automation_filter_state()}
                        className={styles.filter}
                        items={STATE_FILTERS}
                        selectedKey={state}
                        onSelectionChange={(id: StateFilter) => setState(id)}
                    >
                        {({ id, label }) => <ListBoxItem id={id}>{label()}</ListBoxItem>}
                    </Select>
                </div>
            </SectionHead>
            {failed?.failure && shown.length > 0 && (
                <PageNote
                    title={failed.failure.kind === 'away' ? m.automation_cloud_away() : m.automation_load_failed()}
                />
            )}
            {failed?.failure && shown.length === 0 ? (
                <FailedState failure={failed.failure} onRetry={() => lists.forEach(list => void list.read())} />
            ) : isLoading && shown.length === 0 ? (
                <PanelLoadingState label={m.automation_loading_runs()} />
            ) : shown.length === 0 ? (
                isFiltered ? (
                    <PanelEmptyState label={m.automation_no_runs_found()} />
                ) : (
                    <PanelEmptyState
                        title={m.automation_no_runs()}
                        description={m.automation_no_runs_description()}
                        action={
                            <Button variant="filled" color="secondary" onPress={() => go({ page: 'list' })}>
                                {m.automation_open_automations()}
                            </Button>
                        }
                    />
                )
            ) : (
                <Scrollable className={styles.scroll} contentClass={styles.column} edgeFade>
                    <GridList
                        size="lg"
                        aria-label={m.automation_runs()}
                        className={styles.rows}
                        onAction={id => go({ page: 'run', runId: String(id) })}
                    >
                        {shown.map(list => (
                            <GridListSection
                                key={list.query.filter}
                                id={list.query.filter}
                                aria-label={SECTIONS[list.query.filter!]()}
                            >
                                <GridListHeader>{SECTIONS[list.query.filter!]()}</GridListHeader>
                                {list.runs.map(run => (
                                    <RunRow key={run.id} run={run} />
                                ))}
                            </GridListSection>
                        ))}
                    </GridList>
                    {lists.map(list => (
                        <MoreRuns key={list.query.filter} list={list} />
                    ))}
                </Scrollable>
            )}
        </>
    );
});

const MoreRuns = observer(function MoreRuns({ list }: { list: RunsList }) {
    if (!list.hasMore) return null;
    return (
        <Button
            size="sm"
            variant="filled"
            color="secondary"
            className={styles.more}
            isPending={list.isLoadingMore}
            onPress={() => void list.loadMore()}
        >
            {m.automation_show_more()}
        </Button>
    );
});

function RunRow({ run }: { run: AutomationRunListItem }) {
    const { openTask } = useAutomations();
    const { task } = run;
    const taskName = task ? `${task.key} ${task.title}` : '';
    const now = useNow();
    const state = shownState(run);
    const line = runLine(run);
    const at = run.finishedAt ?? run.createdAt;
    const fact = run.workMs > 0 ? m.automation_run_took({ time: formatDuration(run.workMs) }) : runTriggerText(run);
    return (
        <GridListItem
            id={run.id}
            textValue={[run.automation.name, taskName, RUN_STATES[state].label(), line].filter(Boolean).join(', ')}
            icon={<StateIcon state={state} />}
            className={styles.row}
        >
            <span className={styles.runRow}>
                <span className={styles.words}>
                    <Text variant="sm" weight="medium" truncate onPointerEnter={titleWhenCut(run.automation.name)}>
                        {run.automation.name}
                        {task && <span className={styles.taskWord}>{`, ${task.key}`}</span>}
                    </Text>
                    <Text
                        variant="sm"
                        color={state === 'waiting_user' ? 'accent' : state === 'failed' ? 'danger' : 'secondary'}
                        truncate
                        onPointerEnter={titleWhenCut(line)}
                    >
                        {line}
                    </Text>
                </span>
                {task && (
                    <Chip
                        className={cn(styles.still, styles.taskChip)}
                        aria-label={
                            task.deleted
                                ? m.automation_run_task_deleted({ task: taskName })
                                : openTask
                                  ? m.automation_run_open_task({ task: taskName })
                                  : taskName
                        }
                        tooltip={task.deleted ? m.automation_run_task_deleted({ task: task.title }) : task.title}
                        onPress={task.deleted || !openTask ? undefined : () => openTask(task.id)}
                    >
                        {task.key}
                    </Chip>
                )}
                {run.pullRequests.map(({ number, url, text }) => (
                    <Chip key={url ?? text} icon={<MergeInto />} className={styles.still}>
                        {`#${number}`}
                    </Chip>
                ))}
                <span className={styles.runMeta}>
                    <Text variant="sm" color="secondary" title={formatFullTime(at)} whitespace="nowrap">
                        {formatAgo(at, now)}
                    </Text>
                    <Text variant="sm" color="secondary" truncate onPointerEnter={titleWhenCut(fact)}>
                        {fact}
                    </Text>
                </span>
            </span>
        </GridListItem>
    );
}
