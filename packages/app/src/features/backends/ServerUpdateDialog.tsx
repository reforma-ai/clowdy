import { Button } from '@clowdy/components/Button';
import { Modal } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/8';
import { useEffect, useId, useRef, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './ServerUpdateDialog.module.css';

import type { ServerUpdateOperation } from '@clowdy/protocol';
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
    Modal.create({
        name: `server-update:${targetKey}`,
        reuseExisting: false,
        width: 420,
        closeButton: true,
        closeOnEscape: true,
        clickOut: true,
        component: <ServerUpdateDialog {...props} />,
    });
}

function ServerUpdateDialog({ request, version, operation, statusOnly }: ServerUpdateDialogProps) {
    const start = useRef<Promise<ServerUpdateOperation> | undefined>(undefined);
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

        start.current ??= operation ? Promise.resolve(operation) : request.apply(version);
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
    }, [request, version, operation, statusOnly]);

    const running = !error && (!result || result.status === 'running');
    const waiting = running && result?.phase === 'waiting-for-idle';
    const failed = Boolean(error) || result?.status === 'failed';
    // Older updaters also use "busy" for a held installer lock, so only report active chats when the log confirms it.
    const activeChats =
        result?.status === 'busy' &&
        /^clowdy-server: upgrade refused: [1-9]\d* run\(s\) are active\b/m.test(result.output ?? '');
    let message = m.desktop_connections_updating_server();
    if (failed) {
        message =
            error && result
                ? m.desktop_connections_server_update_result_unavailable()
                : m.desktop_connections_server_update_failed();
    } else if (activeChats) {
        message = m.desktop_connections_server_update_active_chats();
    } else if (result?.status === 'busy') {
        message = m.desktop_connections_server_update_busy();
    } else if (result?.status === 'successful') {
        message = m.desktop_connections_server_updated({ version });
    } else if (reconnecting) {
        message = m.desktop_connections_server_update_reconnecting();
    } else if (waiting) {
        message = m.desktop_connections_server_update_waiting_for_idle();
    }
    const output = [error?.detail ?? result?.detail, result?.output].filter(Boolean).join('\n\n');
    const showLiveOutput = running && !waiting;
    const showOutput = showLiveOutput || detailsOpen;

    return (
        <DialogLayout title={m.desktop_connections_update_server()} className={styles.dialog}>
            <div className={styles.status} role={failed ? 'alert' : 'status'}>
                {running && (!waiting || reconnecting) && <Spinner size="xs" aria-hidden="true" />}
                <Text variant="sm" color="secondary" wrap="anywhere">
                    {message}
                </Text>
            </div>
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
