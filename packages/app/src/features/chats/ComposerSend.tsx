import { Button } from '@clowdy/components/Button';
import { Hotkey, tooltipWithHotkey } from '@clowdy/components/Hotkey';
import { Menu, MenuItem } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { SendBold, StopBold } from '@clowdy/icons/16';
import { usesScreenKeyboard } from '@clowdy/lib/screenKeyboard';
import { useEffect, useRef, useState } from 'react';

import { ComposerButtonRing } from '../../shared/ComposerButtonRing';
import { sendMode } from './busyEnter';

import type { QueuedMessageMode } from '@clowdy/protocol';

/** What the button says it does with a message for a busy orchestrator. */
const WAITS: Record<QueuedMessageMode, string> = {
    get steer() {
        return m.desktop_conversation_steer_the_current_turn();
    },
    get queue() {
        return m.desktop_conversation_add_to_queue();
    },
};

/** The two ways a message can go to a busy orchestrator, as the menu of Send lists them. */
const CHOICES: ReadonlyArray<{ mode: QueuedMessageMode; label: string }> = [
    {
        mode: 'steer',
        get label() {
            return m.desktop_settings_copy_steer();
        },
    },
    {
        mode: 'queue',
        get label() {
            return m.desktop_conversation_add_to_queue();
        },
    },
];

export interface ComposerSendProps {
    /** What the button is called, for a screen reader and its tooltip: `Send` unless the message box is an edit frame's. */
    label?: string;
    /** Show the action in the button when it will start a separate chat. */
    showLabel?: boolean;
    /** Guidance for retrying an earlier message. */
    tooltipHint?: string;
    /** There is a message to send. */
    canSend: boolean;
    /** It cannot go yet (a file is still uploading, or failed): Send stays off. The caller says why. */
    blocked?: boolean;
    /** The message is on its way: the button spins and takes no press. */
    isPending?: boolean;
    /** The orchestrator is working: an empty field offers Stop where Send would be. */
    running: boolean;
    /** How a message waits for the busy orchestrator when it is sent the way Enter sends it; absent while the orchestrator takes it at once. */
    waits?: QueuedMessageMode;
    isStopping: boolean;
    /** A press sends the way Enter does; a pick from the menu says how the message waits. */
    onSend: (mode?: QueuedMessageMode) => void;
    onStop: () => void;
}

/**
 * The round button at the end of the composer: Send, or Stop while the orchestrator works and nothing is typed. While a message would wait for the busy
 * orchestrator, a right click or a long touch opens a menu that sends it either way, whatever Enter does.
 */
export function ComposerSend({
    label = m.desktop_conversation_send(),
    showLabel = false,
    tooltipHint,
    canSend,
    blocked = false,
    isPending = false,
    running,
    waits,
    isStopping,
    onSend,
    onStop,
}: ComposerSendProps) {
    const stop = running && !canSend && !isPending;
    const pending = isPending || (stop && isStopping);
    const name = stop ? m.desktop_conversation_stop() : label;
    // A retry goes the way the message was first sent, so it has nothing to choose.
    const hasChoice = waits !== undefined && canSend && !blocked && !isPending && !showLabel && !tooltipHint;
    const button = useRef<HTMLButtonElement>(null);
    const [menuOpen, setMenuOpen] = useState(false);

    // The turn can end, or the message go, under an open menu; it must not come back with the next one.
    useEffect(() => {
        if (!hasChoice) setMenuOpen(false);
    }, [hasChoice]);

    const choose = (mode: QueuedMessageMode) => {
        setMenuOpen(false);
        onSend(mode);
    };

    return (
        <>
            <Button
                ref={button}
                color="primary"
                size="sm"
                iconOnly={!showLabel}
                rounded
                isDisabled={!stop && !pending && (!canSend || blocked)}
                isPending={pending}
                spinnerPlacement="none"
                aria-label={name}
                tooltip={
                    stop
                        ? name
                        : showLabel
                          ? tooltipHint
                          : (tooltipHint ?? tooltipWithHotkey(waits ? WAITS[waits] : label, 'enter'))
                }
                tooltipDisabled={menuOpen}
                onMouseDown={event => {
                    // Keep the editor focused: the on-screen keyboard cannot move Send before the click, and the menu gives the focus back to the words.
                    const opensMenu = hasChoice && (event.button === 2 || event.ctrlKey);
                    if (opensMenu || (!stop && event.button === 0 && usesScreenKeyboard())) event.preventDefault();
                }}
                onContextMenu={event => {
                    if (!hasChoice) return;
                    event.preventDefault();
                    setMenuOpen(true);
                }}
                onPress={() => (stop ? onStop() : onSend())}
            >
                {(pending || stop) && <ComposerButtonRing />}
                {stop ? <StopBold /> : showLabel ? name : !pending && <SendBold />}
            </Button>
            {menuOpen && hasChoice && (
                <Popover triggerRef={button} isOpen onOpenChange={setMenuOpen} placement="top end">
                    {/* The wrapper only listens: a menu has no key handler of its own, and would take Cmd/Ctrl+Enter for a press on the focused row. */}
                    <div
                        onKeyDownCapture={event => {
                            if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
                            event.preventDefault();
                            event.stopPropagation();
                            choose(sendMode(waits, true));
                        }}
                    >
                        {/* The row Enter sends with has the focus, so Enter does here what it does in the message box. */}
                        <Menu aria-label={label} autoFocus={waits === CHOICES[0].mode ? 'first' : 'last'}>
                            {CHOICES.map(choice => (
                                <MenuItem
                                    key={choice.mode}
                                    id={choice.mode}
                                    text={choice.label}
                                    endAffix={
                                        usesScreenKeyboard() ? undefined : (
                                            <Hotkey hotkey={choice.mode === waits ? 'enter' : 'mod+enter'} />
                                        )
                                    }
                                    onAction={() => choose(choice.mode)}
                                />
                            ))}
                        </Menu>
                    </div>
                </Popover>
            )}
        </>
    );
}
