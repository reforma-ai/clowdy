import { Button } from '@clowdy/components/Button';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { TerminalHost } from '../../terminal/TerminalHost';
import { useTerminalsStore } from '../../terminal/useTerminalsStore';
import styles from './SignInTerminal.module.css';

import type { AgentInfo } from '@clowdy/protocol';
import type { TerminalSession } from '../../terminal/TerminalsStore';
import type { useAgentCommands } from './useAgentCommands';

/**
 * The sign-in terminal in a dialog (`TerminalHost`, the one the Terminal tab draws): the daemon opened it on the selected host and typed the login command, which
 * replaced the shell, so the terminal ends when the login does and the card then reads the sign-in again. What is on the screen when it ends stays until the person closes it. Closing a
 * terminal that still runs ends the login, as Cancel does for one the card runs.
 */
export default observer(function SignInTerminal({
    agent,
    session,
    commands,
    onClose,
    onSuccess,
    onRetry,
}: {
    agent: AgentInfo;
    session: TerminalSession;
    commands: ReturnType<typeof useAgentCommands>;
    onClose?: () => void;
    onSuccess?: () => void;
    onRetry?: () => void;
}) {
    const store = useTerminalsStore();
    const running = session.isRunning;
    const wasRunning = useRef(running);

    useEffect(() => {
        // The command ended while the card was looking: whoever signed in is not known until the account is read again.
        if (wasRunning.current && !running)
            void commands.refresh().then(() => {
                if (session.info.exitCode === 0) onSuccess?.();
            });

        wasRunning.current = running;
    }, [running, commands]);

    return (
        <Dialog
            name={`provider-terminal-${agent.id}`}
            width={720}
            isOpen
            onOpenChange={open => {
                if (!open) {
                    void store.close(session);
                    onClose?.();
                }
            }}
            shadow
            closeOnEscape
        >
            <DialogLayout
                title={m.desktop_sign_in_to_name({ name: agent.name })}
                actions={
                    <>
                        {!running && session.info.exitCode !== 0 && onRetry && (
                            <Button size="sm" variant="filled" color="contrast" onPress={onRetry}>
                                {m.desktop_try_again()}
                            </Button>
                        )}
                        <Button
                            variant="bordered"
                            size="sm"
                            onPress={() => {
                                void store.close(session);
                                onClose?.();
                            }}
                        >
                            {running ? m.common_cancel() : m.common_close()}
                        </Button>
                    </>
                }
            >
                <Text variant="sm" color="secondary" role="status">
                    {running
                        ? m.desktop_settings_provider_finish_sign_in_terminal({ name: agent.name })
                        : m.desktop_settings_provider_sign_in_ended()}
                </Text>
                <div className={styles.screen}>
                    <TerminalHost session={session} onGone={() => store.forget(session)} />
                </div>
            </DialogLayout>
        </Dialog>
    );
});
