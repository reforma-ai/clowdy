import { toast } from '@clowdy/components/Toast';

import { displayError } from '../../shared/i18nDaemon';

import type { CommandResult } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';
import type { RootStore } from '../../stores';

/** Sends a command and tells the person when the daemon refused it. */
export async function perform(root: RootStore, input: CommandInput, daemonId?: string): Promise<CommandResult> {
    const result = daemonId ? await root.command(input, daemonId) : await root.command(input);

    if (!result.ok) toast.error({ message: displayError(result.error) });
    else if (input.type === 'chat.send' || input.type === 'chat.sendQueued') {
        window.dispatchEvent(new Event('clowdy:message-sent'));
    }

    return result;
}
