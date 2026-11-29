import { useProjectState } from '../../stores';
import styles from './ChatSummary.module.css';
import { SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { restingItems } from './LastRunBanner';
import { useLastRunPlate } from './LastRunPlate';
import { chatProgress } from './progress';
import { RunningAgents } from './RunningAgents';
import { workInProgress } from './runningAgentRows';
import { SummaryContext, SummaryPullRequests } from './SummaryBlocks';
import { SummaryChanges } from './SummaryChanges';
import { SummaryEnvironment } from './SummaryEnvironment';
import { TasksBanner } from './TasksBanner';
import { useSummaryGit } from './useSummaryGit';

import type { Chat, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The status blocks a chat has something to show in right now, and the progress of its tasks. The last run's changes are read through the stream's items only while the run rests
 * (`restingItems`), so a streamed chunk draws nothing here.
 */
function useBlocksToShow(chat: Chat, run: Run | undefined, stream: RunStream | undefined) {
    const project = useProjectState();
    const work = workInProgress(project, chat);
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
 * What the summary holds, in the popover while it is open and in the column while it stands, in one format (`SummaryGroup` and `SummaryRow`): the place's environment, the context window, one group of everything the place has
 * changed (the last run's among it) and the pull requests of the branch, then the work in progress and the tasks of the chat while they have something to show (the same data the plates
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

    return (
        <div className={styles.blocks}>
            <SummaryEnvironment git={git} />
            <SummaryContext chat={chat} run={run} />
            <SummaryChanges chat={chat} git={git} lastRun={lastRun} />
            <SummaryPullRequests git={git} />
            {blocks.includes('agents') && <RunningAgents chat={chat} />}
            {blocks.includes('tasks') && progress && <TasksBanner key={chat.id} progress={progress} />}
        </div>
    );
}
