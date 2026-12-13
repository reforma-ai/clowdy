import { useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState } from '../../stores';
import styles from './ChatSummary.module.css';
import { SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { restingItems } from './LastRunBanner';
import { useLastRunPlate } from './LastRunPlate';
import { chatProgress } from './progress';
import { RunningAgents } from './RunningAgents';
import { summaryWork } from './runningAgentRows';
import { SummaryPullRequests } from './SummaryBlocks';
import { SummaryBranchLists } from './SummaryBranchLists';
import { SummaryChanges } from './SummaryChanges';
import { SummaryServers } from './SummaryServers';
import { TasksBanner } from './TasksBanner';
import { type SummaryGit, summaryGitState, useSummaryGit } from './useSummaryGit';

import type { Chat, GitChanges, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The status blocks a chat has something to show in right now, and the progress of its tasks. The last run's changes are read through the stream's items only while the run rests
 * (`restingItems`), so a streamed chunk draws nothing here.
 */
function useBlocksToShow(chat: Chat, run: Run | undefined, stream: RunStream | undefined) {
    const project = useProjectState();
    const work = summaryWork(project, chat);
    const progress = chatProgress(project.tasksOfChat(chat.id), project.statuses);
    const lastRun = useLastRunPlate(chat, run, restingItems(run, stream));
    const shown: Record<SummaryBlock, boolean> = {
        agents: work.rows.length > 0 || work.background.length > 0,
        changes: lastRun !== undefined,
        tasks: progress !== undefined,
    };

    return { blocks: SUMMARY_BLOCKS.filter(block => shown[block]), progress, lastRun };
}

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
}: {
    chat: Chat;
    run: Run | undefined;
    stream: RunStream | undefined;
}) {
    const { blocks, progress, lastRun } = useBlocksToShow(chat, run, stream);
    const git = useSummaryGit(chat);
    const changes = useSummaryChanges(git, 'branch');
    const allChanges = useSummaryChanges(git, 'all');
    const { folder, workspace } = git.place;
    const checkout = JSON.stringify([folder.id, workspace?.id]);
    const commits = useRef<HTMLDivElement>(null);

    return (
        <div className={styles.blocks} data-summary-content tabIndex={-1}>
            <SummaryChanges
                chat={chat}
                git={git}
                lastRun={lastRun}
                branchChanges={changes}
                onCommits={() => commits.current?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
            />
            <SummaryPullRequests key={JSON.stringify([checkout, git.branch])} git={git} />
            {blocks.includes('tasks') && progress && <TasksBanner key={chat.id} progress={progress} />}
            <RunningAgents key={chat.id} chat={chat} />
            <SummaryBranchLists key={checkout} git={git} changes={allChanges} commitsRef={commits} />
            <SummaryServers place={git.place} />
        </div>
    );
}

function useSummaryChanges(git: SummaryGit, scope: 'branch' | 'all') {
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
        if (!base || (scope === 'branch' && base.state !== 'ready')) return;
        let active = true;
        const place = { folderId: folder.id, ...(workspace && { workspaceId: workspace.id }) };
        transport
            .getGitChanges(project.id, place, scope)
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
    }, [transport, project.id, folder.id, workspace?.id, key, generation, scope]);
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
