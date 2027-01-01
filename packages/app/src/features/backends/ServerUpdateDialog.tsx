import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { AttentionCircle, AttentionTriangle, CircleCheck } from '@clowdy/icons/14';
import { useEffect, useId, useRef, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './ServerUpdateDialog.module.css';

import type { AlertColor } from '@clowdy/components/Alert';
import type { ServerUpdateOperation } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { ServerUpdateRequest } from './ServerAutoUpdateMenu';

const POLL_INTERVAL = 2000;
const RECONNECT_TIMEOUT = 60_000;

interface ServerUpdateDialogProps {
    request: ServerUpdateRequest;
    version: number;
    statusOnly?: boolean;
    operation?: ServerUpdateOperation;
}

export function openServerUpdateDialog(targetKey: string, props: ServerUpdateDialogProps) {
    openFormDialog({
        name: `server-update:${targetKey}`,
        reuseExisting: false,
        width: 420,
        layer: 'confirm',
        ariaLabel: m.desktop_connections_update_server(),
        component: <ServerUpdateDialog {...props} />,
    });
}

function ServerUpdateDialog({ request, version, operation, statusOnly }: ServerUpdateDialogProps) {
    const { modal } = useModalContext();
    const start = useRef<Promise<ServerUpdateOperation> | undefined>(undefined);
    const [attempt, setAttempt] = useState(0);
    const [result, setResult] = useState(operation);
    const [error, setError] = useState<{ detail?: string }>();
    const [reconnecting, setReconnecting] = useState(false);
    const [detailsOpen, setDetailsOpen] = useState(false);
    const logId = useId();

    useEffect(() => {
        let disposed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let connectionLostAt: number | undefined;

        const check = async (id: string) => {
            try {
                const status = await request.check(statusOnly);
                if (disposed) return;
                if (!status.supported) {
                    setError({ detail: status.reason });
                    return;
                }
                if (status.operation?.id !== id) {
                    setError({});
                    return;
                }
                setResult(status.operation);
                setReconnecting(false);
                connectionLostAt = undefined;
                if (status.operation.status !== 'running') return;
            } catch (failure) {
                if (disposed) return;
                connectionLostAt ??= Date.now();
                if (Date.now() - connectionLostAt >= RECONNECT_TIMEOUT) {
                    setError({ detail: reasonOf(failure) });
                    return;
                }
                setReconnecting(true);
            }
            timer = setTimeout(() => void check(id), POLL_INTERVAL);
        };

        const initial = attempt === 0 ? operation : undefined;
        start.current ??= initial ? Promise.resolve(initial) : request.apply(version);
        void start.current.then(
            next => {
                if (disposed) return;
                setResult(next);
                if (next.status === 'running') void check(next.id);
            },
            failure => {
                if (!disposed) setError({ detail: reasonOf(failure) });
            }
        );
        return () => {
            disposed = true;
            clearTimeout(timer);
        };
    }, [request, version, operation, statusOnly, attempt]);

    const retry = () => {
        start.current = undefined;
        setError(undefined);
        setResult(undefined);
        setReconnecting(false);
        setDetailsOpen(false);
        setAttempt(n => n + 1);
    };

    const running = !error && (!result || result.status === 'running');
    const waiting = running && result?.phase === 'waiting-for-idle';
    const failed = Boolean(error) || result?.status === 'failed';
    const busy = !failed && result?.status === 'busy';
    const succeeded = !failed && result?.status === 'successful';
    // Older updaters also use "busy" for a held installer lock, so only report active chats when the log confirms it.
    const activeChats =
        busy && /^clowdy-server: upgrade refused: [1-9]\d* run\(s\) are active\b/m.test(result.output ?? '');
    const errorDetail = error?.detail ?? result?.detail;

    let alertColor: AlertColor | undefined;
    let alertIcon: ReactNode = <Spinner size="xs" aria-hidden="true" />;
    let alertTitle = m.desktop_connections_updating_server();
    let alertDescription: string | undefined;

    if (failed) {
        alertColor = 'danger';
        alertIcon = <AttentionCircle />;
        alertTitle =
            error && result
                ? m.desktop_connections_server_update_result_unavailable()
                : m.desktop_connections_server_update_failed();
        alertDescription = errorDetail;
    } else if (busy) {
        alertColor = 'warning';
        alertIcon = <AttentionTriangle />;
        alertTitle = m.desktop_connections_server_update_busy_title();
        alertDescription = activeChats
            ? m.desktop_connections_server_update_active_chats()
            : m.desktop_connections_server_update_busy();
    } else if (succeeded) {
        alertColor = 'success';
        alertIcon = <CircleCheck />;
        alertTitle = m.desktop_connections_server_updated({ version });
    } else if (reconnecting) {
        alertTitle = m.desktop_connections_server_update_reconnecting();
    } else if (waiting) {
        alertColor = 'success';
        alertIcon = <CircleCheck />;
        alertTitle = m.desktop_connections_server_update_scheduled();
        alertDescription = m.desktop_connections_server_update_waiting_for_idle();
    }

    const output = failed ? (result?.output ?? '') : [result?.detail, result?.output].filter(Boolean).join('\n\n');
    const showLiveOutput = running && !waiting;
    const showOutput = showLiveOutput || detailsOpen;
    const canRetry = busy || (failed && !(error && result));

    return (
        <DialogLayout
            title={m.desktop_connections_update_server()}
            className={styles.dialog}
            actions={
                <>
                    <Button variant="filled" onPress={() => modal.close(false)}>
                        {m.common_close()}
                    </Button>
                    {canRetry && (
                        <Button variant="filled" color="contrast" onPress={retry}>
                            {m.desktop_try_again()}
                        </Button>
                    )}
                </>
            }
        >
            <Alert color={alertColor} role={failed ? 'alert' : 'status'}>
                <AlertIcon>{alertIcon}</AlertIcon>
                <AlertTitle>{alertTitle}</AlertTitle>
                {alertDescription && (
                    <AlertDescription className={failed ? styles.errorDetail : undefined}>
                        {alertDescription}
                    </AlertDescription>
                )}
            </Alert>
            {output && (
                <div className={styles.details}>
                    {!showLiveOutput && (
                        <Button
                            variant="inline"
                            color="secondary"
                            size="xs"
                            aria-expanded={detailsOpen}
                            aria-controls={logId}
                            onPress={() => setDetailsOpen(open => !open)}
                        >
                            <ChevronDown className="chevron next" aria-expanded={detailsOpen} aria-hidden />
                            <Text variant="sm" color="inherit">
                                {m.desktop_workspace_details()}
                            </Text>
                        </Button>
                    )}
                    <div id={logId} className={styles.log} hidden={!showOutput}>
                        {showOutput && (
                            <Text
                                as="pre"
                                variant="code"
                                className={styles.output}
                                aria-label={m.desktop_connections_server_update_output()}
                                role="region"
                                onFocus={() => setDetailsOpen(true)}
                                tabIndex={0}
                            >
                                {output}
                            </Text>
                        )}
                    </div>
                </div>
            )}
        </DialogLayout>
    );
}
