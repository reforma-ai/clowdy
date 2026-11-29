import { Button } from '@clowdy/components/Button';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Summary } from '@clowdy/icons/14';

import { useProjectState } from '../../stores';
import styles from './ChatSummary.module.css';
import { ComposerBannerVariantContext } from './ComposerBanner';
import { SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { LastRunBanner, restingItems } from './LastRunBanner';
import { useLastRunPlate } from './LastRunPlate';
import { chatProgress } from './progress';
import { RunningAgents } from './RunningAgents';
import { workInProgress } from './runningAgentRows';
import { TasksBanner } from './TasksBanner';

import type { Chat, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The blocks a chat has something to show in right now, and the progress of its tasks. The changes are read through the stream's items only while the run rests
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
 * The summary of a chat: a button at the end of the chat header that opens a popover with every status block the chat has something to show (the same components that
 * stand above the message box, which the person may switch off there in Settings > Chat, and which the popover holds all the same). A press toggles the popover, Escape or
 * a press outside shuts it. The button is drawn only while some block has something to show: a running agent or background command, the changes of the last run, the
 * tasks. Without a block to show there is no button, and an open popover goes with it. `run` and `stream` are the chat's, as the page reads them.
 */
export function ChatSummary({
    chat,
    run,
    stream,
}: {
    chat: Chat;
    run: Run | undefined;
    stream: RunStream | undefined;
}) {
    const { blocks, progress } = useBlocksToShow(chat, run, stream);

    if (blocks.length === 0) return null;

    // The trigger keeps its own open state, so a popover that went with the button comes back shut.
    return (
        <PopoverTrigger>
            <Button variant="filling" size="sm" iconOnly aria-label="Chat summary" tooltip="Chat summary">
                <Summary />
            </Button>
            <Popover placement="bottom end" spacing="xs" width={320} aria-label="Chat summary">
                <PopoverScroll maxHeight="min(70vh, 34rem)">
                    <ComposerBannerVariantContext value="popover">
                        <div className={styles.blocks}>
                            {blocks.includes('agents') && <RunningAgents chat={chat} />}
                            {blocks.includes('changes') && <LastRunBanner chat={chat} run={run} stream={stream} />}
                            {blocks.includes('tasks') && progress && <TasksBanner key={chat.id} progress={progress} />}
                        </div>
                    </ComposerBannerVariantContext>
                </PopoverScroll>
            </Popover>
        </PopoverTrigger>
    );
}
