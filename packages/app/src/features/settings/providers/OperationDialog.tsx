import { Button } from '@clowdy/components/Button';
import { Dialog } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useMemo } from 'react';

import { TerminalHost } from '../../terminal/TerminalHost';
import { TerminalSession } from '../../terminal/TerminalsStore';
import { useTerminalsStore } from '../../terminal/useTerminalsStore';
import styles from './OperationDialog.module.css';

import type { AgentMaintenance } from '@clowdy/protocol';

export interface OperationDialogProps {
    /** The name of the dialog, one for each thing the app installs or updates. */
    name: string;
    /** `Install Claude Code`. */
    title: string;
    /** From the press until the end: the command on its way, or the daemon says it runs. */
    running: boolean;
    isOpen: boolean;
    onOpenChange: (isOpen: boolean) => void;
    /** The operation as the daemon says it: its terminal, or else what it printed. Nothing until the daemon has taken the command. */
    maintenance: AgentMaintenance | undefined;
    instruction?: string;
    onRetry?: () => void;
}

/**
 * The window of an install or an update: the terminal the daemon runs it in, which the person watches, and the installer's own words when it failed. Without a terminal
 * (the daemon has none for it) the text it printed. A provider's card and the GitHub card draw the same one.
 */
export function OperationDialog({
    name,
    title,
    running,
    isOpen,
    onOpenChange,
    maintenance,
    instruction,
    onRetry,
}: OperationDialogProps) {
    const terminals = useTerminalsStore();
    const terminalInfo = maintenance?.terminal;
    // The step a program names itself. Where it names none, the message is the end of the log, which is in view already.
    const step =
        maintenance?.state === 'running' &&
        maintenance.log &&
        maintenance.message &&
        !maintenance.log.replace(/\s+/g, ' ').includes(maintenance.message.replace(/^…/, '').trim())
            ? maintenance.message
            : undefined;
    const terminal = useMemo(() => (terminalInfo ? new TerminalSession(terminalInfo) : undefined), [terminalInfo?.id]);

    useEffect(
        () => () => {
            terminal?.view?.dispose();
            if (terminal) terminal.view = undefined;
        },
        [terminal]
    );

    return (
        <Dialog
            name={name}
            width={720}
            isOpen={isOpen}
            onCancel={() => onOpenChange(false)}
            shadow
            closeButton
            closeOnEscape
            clickOut
        >
            <DialogLayout
                title={
                    <span className={styles.operationStatus}>
                        {title}
                        {running && !instruction && <Spinner size="xs" aria-hidden="true" />}
                    </span>
                }
                actions={
                    maintenance?.state === 'failed' &&
                    onRetry && (
                        <Button size="sm" variant="filled" onPress={onRetry}>
                            {m.desktop_try_again()}
                        </Button>
                    )
                }
            >
                {instruction && (
                    <Text variant="sm" color="secondary">
                        {instruction}
                    </Text>
                )}
                <div className={styles.operationTerminal}>
                    <div className={styles.operationOutput}>
                        {terminal ? (
                            <TerminalHost session={terminal} onGone={() => terminals.forget(terminal)} />
                        ) : (
                            <>
                                {step && (
                                    <Text variant="sm" color="secondary" role="status">
                                        {step}
                                    </Text>
                                )}
                                <Text variant="sm" color="secondary" wrap="anywhere" className={styles.updateLog}>
                                    {maintenance?.log || maintenance?.message || m.desktop_agent_starting()}
                                </Text>
                            </>
                        )}
                        {maintenance &&
                            maintenance.state !== 'running' &&
                            maintenance.message &&
                            (terminal || maintenance.log) && (
                                <Text
                                    variant="sm"
                                    color={maintenance.state === 'failed' ? 'danger' : 'secondary'}
                                    whitespace="pre-wrap"
                                    wrap="anywhere"
                                >
                                    {maintenance.message}
                                </Text>
                            )}
                    </div>
                </div>
            </DialogLayout>
        </Dialog>
    );
}
