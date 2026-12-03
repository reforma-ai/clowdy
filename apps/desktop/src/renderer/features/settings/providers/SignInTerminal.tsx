import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { cn } from '@clowdy/lib';
import { useEffect, useRef } from 'react';

import { TerminalHost } from '../../terminal/TerminalHost';
import { useTerminalsStore } from '../../terminal/useTerminalsStore';
import styles from './SignInTerminal.module.css';

import type { AgentInfo } from '@clowdy/protocol';
import type { TerminalSession } from '../../terminal/TerminalsStore';
import type { useAgentCommands } from './useAgentCommands';

/**
 * The terminal a sign-in runs in, inside the agent's card (`TerminalHost`, the one the Terminal tab draws): the daemon opened it on the selected host and typed the login command, which
 * replaced the shell, so the terminal ends when the login does and the card then reads the sign-in again. What is on the screen when it ends stays until the person closes it. Closing a
 * terminal that still runs ends the login, as Cancel does for one the card runs.
 */
export default function SignInTerminal({
    agent,
    session,
    commands,
    className,
}: {
    agent: AgentInfo;
    session: TerminalSession;
    commands: ReturnType<typeof useAgentCommands>;
    className?: string;
}) {
    const store = useTerminalsStore();
    const running = session.isRunning;
    const wasRunning = useRef(running);

    useEffect(() => {
        // The command ended while the card was looking: whoever signed in is not known until the account is read again.
        if (wasRunning.current && !running) void commands.rescan();

        wasRunning.current = running;
    }, [running, commands]);

    return (
        <div className={cn(styles.plate, className)}>
            <div className={styles.head}>
                <Text variant="sm" weight="medium" role="status">
                    {running ? `Finish signing in to ${agent.name} in the terminal` : 'The sign-in ended'}
                </Text>
                <Button variant="bordered" size="sm" onPress={() => void store.close(session)}>
                    {running ? 'Cancel' : 'Close'}
                </Button>
            </div>
            <div className={styles.screen}>
                <TerminalHost session={session} onGone={() => store.forget(session)} />
            </div>
        </div>
    );
}
