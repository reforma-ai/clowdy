import { useEffect, useRef, useState } from 'react';

import { useProjectState, useRootStore } from '../../stores';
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
import { summaryGitState, useSummaryGit } from './useSummaryGit';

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
 * The git groups are the only readers of the place's git, so nothing is read while neither the popover nor the column is drawn, and a reopened one draws the last answer the facts kept at once.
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
    const root = useRootStore();
    const project = useProjectState();
    const state = summaryGitState(git);
    const base = state.kind === 'repository' && state.status.base.state === 'ready' ? state.status.base : undefined;
    const generation = git.facts?.generation;
    const { folder, workspace } = git.place;
    const head = state.kind === 'repository' ? state.status.head : undefined;
    const headKey = head?.kind === 'detached' ? head.commit : head?.name;
    const key = JSON.stringify([project.id, folder.id, workspace?.id, head?.kind, headKey, base?.mergeBase]);
    const [read, setRead] = useState<{ key: string; changes: GitChanges | null }>();
    useEffect(() => {
        if (!base) return;
        let active = true;
        const place = { folderId: folder.id, ...(workspace && { workspaceId: workspace.id }) };
        root.transport
            .getGitChanges(project.id, place, 'branch')
            .then(changes => {
                if (active) setRead({ key, changes });
            })
            .catch(() => {
                if (active)
                    setRead(previous =>
                        previous?.key === key && previous.changes ? previous : { key, changes: null }
                    );
            });
        return () => {
            active = false;
        };
    }, [root, project.id, folder.id, workspace?.id, key, generation]);
    const answer = read?.key === key ? read.changes : undefined;
    const changes =
        answer && answer.isRepository && answer.baseState === 'ready' && answer.from === base?.mergeBase
            ? answer
            : answer === undefined
              ? undefined
              : null;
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
            <SummaryPullRequests key={`${chat.id}/${folder.id}/${workspace?.id ?? ''}/${git.branch ?? ''}`} git={git} />
            {blocks.includes('tasks') && progress && <TasksBanner key={chat.id} progress={progress} />}
            <RunningAgents chat={chat} />
            <SummaryBranchLists git={git} changes={changes} commitsRef={commits} />
            <SummaryServers place={git.place} />
        </div>
    );
}
