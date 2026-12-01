import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { useProjectState, useRootStore } from '../../stores';
import styles from './ChatSummary.module.css';
import { SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { restingItems } from './LastRunBanner';
import { useLastRunPlate } from './LastRunPlate';
import { chatProgress } from './progress';
import { RunningAgents } from './RunningAgents';
import { summaryWork } from './runningAgentRows';
import { SummaryBranchLists } from './SummaryBranchLists';
import { SummaryChanges } from './SummaryChanges';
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
    const key = `${project.id}/${folder.id}/${workspace?.id ?? ''}/${base?.mergeBase ?? ''}/${generation ?? ''}`;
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
                if (active) setRead({ key, changes: null });
            });
        return () => {
            active = false;
        };
    }, [root, project.id, folder.id, workspace?.id, key]);
    const answer = read?.key === key ? read.changes : undefined;
    const changes =
        answer && answer.isRepository && answer.baseState === 'ready' && answer.from === base?.mergeBase
            ? answer
            : answer === undefined
              ? undefined
              : null;
    const [commitsOpen, setCommitsOpen] = useState(true);
    const [filesOpen, setFilesOpen] = useState(true);
    const commits = useRef<HTMLDivElement>(null);
    const files = useRef<HTMLDivElement>(null);
    const [scrollTarget, setScrollTarget] = useState<{ section: 'commits' | 'files' }>();

    // The target's height changes when it expands; measure it only after React has committed the rows.
    useLayoutEffect(() => {
        if (!scrollTarget) return;
        const target = scrollTarget.section === 'commits' ? commits.current : files.current;
        target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    }, [scrollTarget]);

    return (
        <div className={styles.blocks}>
            <SummaryChanges
                chat={chat}
                git={git}
                lastRun={lastRun}
                branchChanges={changes}
                onCommits={() => {
                    setCommitsOpen(true);
                    setScrollTarget({ section: 'commits' });
                }}
                onFiles={() => {
                    setFilesOpen(true);
                    setScrollTarget({ section: 'files' });
                }}
            />
            {blocks.includes('tasks') && progress && <TasksBanner key={chat.id} progress={progress} />}
            {blocks.includes('agents') && <RunningAgents chat={chat} />}
            <SummaryBranchLists
                git={git}
                changes={changes}
                commitsRef={commits}
                filesRef={files}
                commitsOpen={commitsOpen}
                setCommitsOpen={setCommitsOpen}
                filesOpen={filesOpen}
                setFilesOpen={setFilesOpen}
            />
        </div>
    );
}
