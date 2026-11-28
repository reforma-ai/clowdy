import { Button } from '@clowdy/components/Button';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Summary } from '@clowdy/icons/14';
import { useState } from 'react';

import { useProjectState } from '../../stores';
import styles from './ChatSummary.module.css';
import { ComposerBannerVariantContext } from './ComposerBanner';
import { composerBannerPreferences, SUMMARY_BLOCKS, type SummaryBlock } from './composerBannerPreferences';
import { LastRunBanner, restingItems } from './LastRunBanner';
import { useLastRunPlate } from './LastRunPlate';
import { chatProgress } from './progress';
import { RunningAgents } from './RunningAgents';
import { workInProgress } from './runningAgentRows';
import { TasksBanner } from './TasksBanner';

import type { Chat, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The blocks a chat has something to show in right now, among those the person put in the summary, and the progress of its tasks. Each is read only when its place is the
 * summary, and the changes through the stream's items only while the run rests (`restingItems`), so a streamed chunk draws nothing here.
 */
function useBlocksInSummary(chat: Chat, run: Run | undefined, stream: RunStream | undefined) {
    const project = useProjectState();
    const places = composerBannerPreferences;
    const work = places.placeOf('agents') === 'summary' ? workInProgress(project, chat) : undefined;
    const progress =
        places.placeOf('tasks') === 'summary'
            ? chatProgress(project.tasksOfChat(chat.id), project.statuses)
            : undefined;
    // `items` is nothing unless the changes are in the summary, and `useLastRunPlate` reads nothing without them.
    const changes = useLastRunPlate(
        chat,
        run,
        places.placeOf('changes') === 'summary' ? restingItems(run, stream) : undefined
    );
    const shown: Record<SummaryBlock, boolean> = {
        agents: work !== undefined && (work.rows.length > 0 || work.background.length > 0),
        changes: changes !== undefined,
        tasks: progress !== undefined,
    };

    return { blocks: SUMMARY_BLOCKS.filter(block => shown[block]), progress };
}

/**
 * The summary of a chat: a button at the end of the chat header that opens a popover with the status blocks the person put in the summary (Settings > Chat), the same
 * components that stand above the message box for a block placed there, and each in one place only. A press toggles the popover, Escape or a press outside shuts it.
 * The button is drawn only while some block in the summary has something to show: a running agent or background command, the changes of the last run, the tasks. Without
 * a block to show there is no button, and an open popover goes with it. `run` and `stream` are the chat's, as the page reads them.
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
    const { blocks, progress } = useBlocksInSummary(chat, run, stream);
    const [isOpen, setOpen] = useState(false);

    if (blocks.length === 0) return null;

    return (
        <PopoverTrigger isOpen={isOpen} onOpenChange={setOpen}>
            <Button
                variant="filling"
                size="sm"
                iconOnly
                aria-label="Chat summary"
                tooltip="Chat summary"
                isPressed={isOpen}
            >
                <Summary />
            </Button>
            <Popover
                placement="bottom end"
                spacing="xs"
                width={320}
                className={styles.popover}
                aria-label="Chat summary"
            >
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
