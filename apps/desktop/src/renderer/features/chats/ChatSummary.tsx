import { Button } from '@clowdy/components/Button';
import { Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
import { Summary } from '@clowdy/icons/14';

import { SummaryContent } from './SummaryContent';
import { ComposerBannerVariantContext } from './summaryContext';

import type { Chat, Run } from '@clowdy/protocol';
import type { RunStream } from '../../stores';

/**
 * The summary of a chat: a button at the end of the chat header that opens a popover with where the chat works (the environment: folder, branch, worktree), how full its context
 * window is, what it has changed, the pull requests of its branch, and every status block it has something to show (running agents and background commands, the changes of the last
 * run, the tasks). A press toggles the popover, Escape or a press outside shuts it. The button is drawn for every chat and thread, whether or not a block has something to show: the
 * blocks the popover always holds say why they have nothing, in words. `run` and `stream` are the chat's, as the page reads them.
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
    return (
        <PopoverTrigger>
            <Button variant="filling" size="sm" iconOnly aria-label="Chat summary" tooltip="Chat summary">
                <Summary />
            </Button>
            <Popover placement="bottom end" spacing="xs" width={360} aria-label="Chat summary">
                <PopoverScroll maxHeight="min(70vh, 34rem)">
                    <ComposerBannerVariantContext value="popover">
                        <SummaryContent chat={chat} run={run} stream={stream} />
                    </ComposerBannerVariantContext>
                </PopoverScroll>
            </Popover>
        </PopoverTrigger>
    );
}
