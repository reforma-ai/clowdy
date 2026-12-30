import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import * as m from '@clowdy/i18n/messages';
import { SendBold, StopBold } from '@clowdy/icons/16';
import { usesScreenKeyboard } from '@clowdy/lib/screenKeyboard';

import { ComposerButtonRing } from '../../shared/ComposerButtonRing';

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
    onSend: () => void;
    onStop: () => void;
}

/** The round button at the end of the composer: Send, or Stop while the orchestrator works and nothing is typed. */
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

    return (
        <Button
            color="primary"
            size="sm"
            iconOnly={!showLabel}
            rounded
            isDisabled={!stop && !pending && (!canSend || blocked)}
            isPending={pending}
            spinnerPlacement="none"
            aria-label={name}
            tooltip={
                stop || showLabel ? name : (tooltipHint ?? tooltipWithHotkey(waits ? WAITS[waits] : label, 'enter'))
            }
            onMouseDown={event => {
                // Keep the editor focused so the on-screen keyboard cannot move Send before the click.
                if (!stop && event.button === 0 && usesScreenKeyboard()) event.preventDefault();
            }}
            onPress={stop ? onStop : onSend}
        >
            {(pending || stop) && <ComposerButtonRing />}
            {stop ? <StopBold /> : showLabel ? name : !pending && <SendBold />}
        </Button>
    );
}
