import { useProjectState } from '../../stores';
import styles from './ChatSummary.module.css';
import { SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { LastRunBanner, restingItems } from './LastRunBanner';
import { useLastRunPlate } from './LastRunPlate';
import { chatProgress } from './progress';
import { RunningAgents } from './RunningAgents';
import { workInProgress } from './runningAgentRows';
import {
    SummaryChanges,
    SummaryContext,
    SummaryEnvironment,
    SummaryPullRequests,
    useOpenChanges,
} from './SummaryBlocks';
import { TasksBanner } from './TasksBanner';
import { useSummaryGit } from './useSummaryGit';

import type { Chat, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The status blocks a chat has something to show in right now, and the progress of its tasks. The changes are read through the stream's items only while the run rests
 * (`restingItems`), so a streamed chunk draws nothing here.
 */
function useBlocksToShow(chat: Chat, run: Run | undefined, stream: RunStream | undefined) {
    const project = useProjectState();
    const work = workInProgress(project, chat);
    const progress = chatProgress(project.tasksOfChat(chat.id), project.statuses);
    const changes = useLastRunPlate(chat, run, restingItems(run, stream));
    const shown: Record<SummaryBlock, boolean> = {
        agents: work.rows.length > 0 || work.background.length > 0,
        changes: changes !== undefined,
        tasks: progress !== undefined,
    };

    return { blocks: SUMMARY_BLOCKS.filter(block => shown[block]), progress };
}

/**
 * What the popover holds, drawn only while it is open: the place's environment, the context window, the changes and the pull requests of the branch, then every status block the
 * chat has something to show (the same components that stand above the message box, which the person may switch off there in Settings > Chat, and which the popover holds all the same).
 * The git blocks are the only readers of the place's git, so nothing is read while the popover is shut, and a reopened one draws the last answer the facts kept at once.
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
    const { blocks, progress } = useBlocksToShow(chat, run, stream);
    const git = useSummaryGit(chat);
    const openChanges = useOpenChanges();

    return (
        <div className={styles.blocks}>
            <SummaryEnvironment git={git} />
            <SummaryContext chat={chat} run={run} />
            <SummaryChanges git={git} onOpen={openChanges} />
            <SummaryPullRequests git={git} />
            {blocks.includes('agents') && <RunningAgents chat={chat} />}
            {blocks.includes('changes') && <LastRunBanner chat={chat} run={run} stream={stream} />}
            {blocks.includes('tasks') && progress && <TasksBanner key={chat.id} progress={progress} />}
        </div>
    );
}
