import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { Play } from '@clowdy/icons/12';
import { createContext, use, useState } from 'react';

import { StreamLinksContext } from '../StreamLinks';

/** Which commands an agent marked as runnable can be run from a text. */
export interface RunnableCommands {
    /** Only in what an agent wrote in the chat, never in what a person typed or pasted. */
    allowed: boolean;
    /** The code of a fence the text never closed (`unclosedFence`): the message stopped, or still arrives, in the middle of it. */
    unclosed?: string;
}

export const RunnableCommandsContext = createContext<RunnableCommands>({ allowed: false });

/** Runs the command of a block in the Terminal tab, in the place of the chat it stands in. Draws nothing where that cannot be done (a phone has no such tab). */
export function RunCommandButton({ command }: { command: string }) {
    const { onRunCommand, machineContentUnavailable } = use(StreamLinksContext);
    const [isStarting, setIsStarting] = useState(false);

    if (!onRunCommand || machineContentUnavailable) return null;

    const run = async () => {
        setIsStarting(true);

        try {
            await onRunCommand(command);
        } finally {
            setIsStarting(false);
        }
    };

    return (
        <Button
            data-code-run
            size="xs"
            variant="ghost"
            color="secondary"
            iconOnly
            isDisabled={isStarting}
            tooltip={m.desktop_conversation_run_in_terminal()}
            aria-label={m.desktop_conversation_run_in_terminal()}
            onPress={() => void run()}
        >
            <Play size={14} aria-hidden="true" />
        </Button>
    );
}
