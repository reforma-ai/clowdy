import { Button } from '@clowdy/components/Button';
import { Popover } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Summary } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import styles from './ChatSummary.module.css';
import { SummaryContext } from './SummaryBlocks';
import { SummaryContent } from './SummaryContent';
import { summaryColumnPreferences } from './summaryColumnPreferences';
import { CloseSummaryContext, ComposerBannerVariantContext } from './summaryContext';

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
    summaryRoom = false,
    summaryInColumn = false,
}: {
    chat: Chat;
    run: Run | undefined;
    stream: RunStream | undefined;
    summaryRoom?: boolean;
    summaryInColumn?: boolean;
}) {
    const [open, setOpen] = useState(false);
    const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);

    // A resize can move the summary from a popover to a column. Keep the trigger mounted,
    // and discard the old popover state so it does not reopen on the next resize.
    useEffect(() => {
        if (summaryRoom) setOpen(false);
    }, [summaryRoom]);

    return (
        <>
            <Button
                ref={triggerRef}
                variant="filling"
                size="sm"
                iconOnly
                aria-label="Chat summary"
                tooltip="Chat summary"
                aria-pressed={summaryRoom ? summaryInColumn : undefined}
                aria-haspopup={summaryRoom ? undefined : 'dialog'}
                aria-expanded={summaryRoom ? undefined : open}
                onPress={() => {
                    if (summaryRoom) summaryColumnPreferences.setEnabled(!summaryInColumn);
                    else setOpen(value => !value);
                }}
            >
                <Summary />
            </Button>
            <Popover
                triggerRef={triggerRef}
                isOpen={!summaryRoom && open}
                onOpenChange={setOpen}
                placement="bottom end"
                spacing="xs"
                width={360}
                aria-label="Chat summary"
            >
                <div className={styles.popover}>
                    <CloseSummaryContext value={() => setOpen(false)}>
                        <ComposerBannerVariantContext value="popover">
                            <Scrollable className={styles.scroll}>
                                <SummaryContent chat={chat} run={run} stream={stream} />
                            </Scrollable>
                            {run?.context && run.context.size > 0 && (
                                <div className={styles.footer}>
                                    <SummaryContext chat={chat} run={run} />
                                </div>
                            )}
                        </ComposerBannerVariantContext>
                    </CloseSummaryContext>
                </div>
            </Popover>
        </>
    );
}
