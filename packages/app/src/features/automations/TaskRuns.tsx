import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { formatFullTime } from '../../shared/time';
import { useNow } from '../../shared/useNow';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { Section } from '../tasks/DetailSections';
import sections from '../tasks/DetailSections.module.css';
import { formatAgo } from '../tasks/taskView';
import styles from './Automations.module.css';
import { automationsOf } from './AutomationsStore';
import { StateIcon } from './parts';
import { RUN_STATES, runLine, shownState } from './text';

/** The automation runs about a task, on its page: the newest few, and the rest when asked. Nothing for a task without any. */
export const TaskRuns = observer(function TaskRuns({ taskId }: { taskId: string }) {
    const root = useRootStore();
    const ui = useProjectUi();
    const store = automationsOf(root, useProjectState().id);
    const list = store?.runsOfTask(taskId);
    const now = useNow();
    useEffect(() => {
        if (!store || !list) return;
        const stops = [store.watch('numbers'), store.followRuns(list)];
        return () => stops.forEach(stop => stop());
    }, [store, list]);
    if (!list || list.runs.length === 0) return null;

    return (
        <Section title={m.automation_task_runs()}>
            <GridList
                aria-label={m.automation_task_runs()}
                className={sections.rows}
                onAction={id => ui.openAutomations({ page: 'run', runId: String(id) })}
            >
                {list.runs.map(run => {
                    const state = shownState(run);
                    const at = run.finishedAt ?? run.createdAt;
                    return (
                        <GridListItem
                            key={run.id}
                            id={run.id}
                            text={run.automation.name}
                            textValue={[run.automation.name, RUN_STATES[state].label(), runLine(run)].join(', ')}
                            description={RUN_STATES[state].label()}
                            icon={<StateIcon state={state} />}
                            endAffix={
                                <Text variant="sm" color="secondary" whitespace="nowrap" title={formatFullTime(at)}>
                                    {formatAgo(at, now)}
                                </Text>
                            }
                        />
                    );
                })}
            </GridList>
            {list.hasMore && (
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
            )}
        </Section>
    );
});
