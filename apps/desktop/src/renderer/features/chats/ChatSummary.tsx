import { Button } from '@clowdy/components/Button';
import { Popover } from '@clowdy/components/Popover';
import { Scrollable } from '@clowdy/components/Scrollable';
import { Summary } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { commandTooltip, hotkeys, useCommands, useHotkeyScope } from '../../hotkeys';
import styles from './ChatSummary.module.css';
import { CHAT_SUMMARY_COMMAND, CHAT_SUMMARY_SCOPE, chatSummaryCommands } from './chatSummaryCommands';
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
    const popoverRef = useRef<HTMLDivElement>(null);
    const previousFocus = useRef<HTMLElement | null>(null);
    const triggerRef = useRef<HTMLButtonElement | HTMLAnchorElement | null>(null);

    const toggle = (keyboard = false) => {
        if (summaryRoom) {
            summaryColumnPreferences.setEnabled(!summaryInColumn);
        } else if (open) {
            setOpen(false);
            if (keyboard) {
                const previous = previousFocus.current;
                setTimeout(() => previous?.isConnected && previous.focus(), 0);
            }
        } else {
            previousFocus.current =
                keyboard && document.activeElement instanceof HTMLElement ? document.activeElement : null;
            setOpen(true);
        }
    };

    useHotkeyScope(CHAT_SUMMARY_SCOPE);
    useCommands(
        CHAT_SUMMARY_SCOPE,
        chatSummaryCommands(
            () => toggle(true),
            () => {
                if (triggerRef.current?.closest('[data-covered]')) return false;
                const active = document.activeElement;
                // On Windows keep this chord for editors and terminals, even when a chat is visible.
                if (
                    hotkeys.family === 'win' &&
                    !active?.closest('[data-chat-composer]') &&
                    active?.closest(
                        'input, textarea, select, [contenteditable], [role="textbox"], [role="combobox"], .xterm'
                    )
                )
                    return false;
                const overlays = document.querySelectorAll(
                    '[data-modal-overlay], [data-modal-clickout-layer], [role="dialog"], [role="alertdialog"]'
                );
                return [...overlays].every(
                    overlay => open && popoverRef.current && overlay.contains(popoverRef.current)
                );
            }
        )
    );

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
                tooltip={commandTooltip('Chat summary', CHAT_SUMMARY_COMMAND) ?? 'Chat summary'}
                aria-pressed={summaryRoom ? summaryInColumn : undefined}
                aria-haspopup={summaryRoom ? undefined : 'dialog'}
                aria-expanded={summaryRoom ? undefined : open}
                onPress={() => toggle()}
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
                <div ref={popoverRef} className={styles.popover}>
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
