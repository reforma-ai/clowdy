import { Button } from '@clowdy/components/Button';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import { useRootStore } from '../../stores';
import { perform } from './commands';

/**
 * What a chat whose worktree could not be prepared offers, in the setup card: the same turn again, and, where only a setup command failed, the agent without
 * it. A refusal is the usual toast. The device takes both back with the failure, so a press that went through needs no word.
 */
export function WorkspaceSetupActions({ chatId, canContinue }: { chatId: string; canContinue: boolean }) {
    const root = useRootStore();
    const [pending, setPending] = useState<'retry' | 'continue'>();

    const run = async (action: 'retry' | 'continue') => {
        setPending(action);

        try {
            await perform(root, {
                type: 'chat.retrySetup',
                chatId,
                ...(action === 'continue' && { skipFailed: true as const }),
            });
        } finally {
            setPending(undefined);
        }
    };

    return (
        <>
            <Button
                size="sm"
                color="contrast"
                isPending={pending === 'retry'}
                isDisabled={pending === 'continue'}
                onPress={() => void run('retry')}
            >
                {m.desktop_try_again()}
            </Button>
            {canContinue && (
                <Button
                    size="sm"
                    variant="bordered"
                    isPending={pending === 'continue'}
                    isDisabled={pending === 'retry'}
                    onPress={() => void run('continue')}
                >
                    {m.desktop_worktree_step_continue_anyway()}
                </Button>
            )}
        </>
    );
}
