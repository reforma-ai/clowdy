import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useProjectUi } from '../../stores';
import styles from './ChatSummary.module.css';
import { restingItems } from './LastRunBanner';
import { SummaryLastRun, useLastRunPlate } from './LastRunPlate';
import { chatProgress } from './progress';
import { RunningAgents } from './RunningAgents';
import { SummaryBranchLists } from './SummaryBranchLists';
import { SummaryChanges } from './SummaryChanges';
import { WorkspaceMenuButton } from './SummaryEnvironment';
import { SummaryGroup } from './SummaryRow';
import { SummaryServers } from './SummaryServers';
import { TasksBanner } from './TasksBanner';
import { type SummaryGit, summaryGitState } from './useSummaryGit';
import { WorkProgressBanner } from './WorkProgressBanner';

import type { Chat, GitChanges, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * What the summary holds, in the popover while it is open and in the column while it stands, in one format (`SummaryGroup` and `SummaryRow`): the place's environment, everything the place has
 * changed (the last run's among it) and the pull requests of the branch, the tasks and work in progress, and finally the context window (the same work data the plates
 * above the message box have, which the person may switch off there in Settings > Chat, and which the popover holds all the same).
 * The Git reads and lists stay mounted when the selected chat changes within the same checkout.
 * The servers group ends the list, and reads the place's preview servers for as long as it is drawn.
 */
export function SummaryContent({
    chat,
    run,
    stream,
    git,
    pickerKey,
}: {
    chat: Chat | undefined;
    run: Run | undefined;
    stream: RunStream | undefined;
    git: SummaryGit;
    pickerKey: string;
}) {
    const project = useProjectState();
    const ui = useProjectUi();
    const progress = chat ? chatProgress(project.tasksOfChat(chat.id), project.statuses) : undefined;
    const workPlan = run?.workPlan?.steps.length ? run.workPlan : undefined;
    const lastRun = useLastRunPlate(chat, run, restingItems(run, stream));
    const changes = useSummaryChanges(git);
    const { folder, workspace } = git.place;
    const checkout = JSON.stringify([folder.id, workspace?.id]);

    return (
        <div className={styles.blocks} data-summary-content tabIndex={-1}>
            {!ui.groupByWorktree && (
                <SummaryGroup
                    title={m.desktop_conversation_workspace()}
                    summary={
                        <WorkspaceMenuButton
                            key={pickerKey}
                            git={git}
                            pending={summaryGitState(git).kind === 'pending'}
                        />
                    }
                    children={null}
                />
            )}
            <SummaryChanges git={git} chatId={chat?.id} pickerKey={pickerKey} />
            {chat && run && workPlan && (
                <WorkProgressBanner key={`work-progress:${run.id}`} run={run} plan={workPlan} />
            )}
            {progress && chat && <TasksBanner key={`tasks:${chat.id}`} progress={progress} />}
            {chat && <RunningAgents key={`agents:${chat.id}`} chat={chat} />}
            {chat && lastRun && (
                <SummaryLastRun key={JSON.stringify([chat.id, lastRun.scope])} chat={chat} lastRun={lastRun} />
            )}
            <SummaryBranchLists key={`branch:${checkout}`} git={git} changes={changes} />
            <SummaryServers place={git.place} />
        </div>
    );
}

function useSummaryChanges(git: SummaryGit) {
    const transport = usePlaceTransport();
    const project = useProjectState();
    const state = summaryGitState(git);
    const base = state.kind === 'repository' ? state.status.base : undefined;
    const mergeBase = base?.state === 'ready' ? base.mergeBase : undefined;
    const generation = git.facts?.generation;
    const { folder, workspace } = git.place;
    const head = state.kind === 'repository' ? state.status.head : undefined;
    const headKey = head?.kind === 'detached' ? head.commit : head?.name;
    const key = JSON.stringify([project.id, folder.id, workspace?.id, head?.kind, headKey, base?.state, mergeBase]);
    const [read, setRead] = useState<{ transport: typeof transport; key: string; changes: GitChanges | null }>();
    useEffect(() => {
        if (!base) return;
        let active = true;
        const place = { folderId: folder.id, ...(workspace && { workspaceId: workspace.id }) };
        transport
            .getGitChanges(project.id, place, 'all')
            .then(changes => {
                if (active) setRead({ transport, key, changes });
            })
            .catch(() => {
                if (active)
                    setRead(previous =>
                        previous?.transport === transport && previous.key === key && previous.changes
                            ? previous
                            : { transport, key, changes: null }
                    );
            });
        return () => {
            active = false;
        };
    }, [transport, project.id, folder.id, workspace?.id, key, generation]);
    const answer = read?.transport === transport && read.key === key ? read.changes : undefined;
    return answer &&
        answer.isRepository &&
        answer.baseState === base?.state &&
        (base?.state !== 'ready' || answer.from === mergeBase)
        ? answer
        : answer === undefined
          ? undefined
          : null;
}
