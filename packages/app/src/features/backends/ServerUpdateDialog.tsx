import { Modal } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useRef, useState } from 'react';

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
        width: 600,
        closeButton: true,
        closeOnEscape: true,
        clickOut: true,
        component: <ServerUpdateDialog {...props} />,
    });
}

function ServerUpdateDialog({ request, version, operation, statusOnly }: ServerUpdateDialogProps) {
    const start = useRef<Promise<ServerUpdateOperation> | undefined>(undefined);
    const [result, setResult] = useState(operation);
    const [error, setError] = useState<string>();
    const [reconnecting, setReconnecting] = useState(false);

    useEffect(() => {
        let disposed = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let connectionLostAt: number | undefined;

        const check = async (id: string) => {
            try {
                const status = await request.check(statusOnly);
                if (disposed) return;
                if (!status.supported) {
                    setError(status.reason);
                    return;
                }
                if (status.operation?.id !== id) {
                    setError(m.desktop_connections_server_update_result_unavailable());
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
                    setError(reasonOf(failure));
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
                if (!disposed) setError(reasonOf(failure));
            }
        );
        return () => {
            disposed = true;
            clearTimeout(timer);
        };
    }, [request, version, operation, statusOnly]);

    const running = !error && (!result || result.status === 'running');
    const failed = Boolean(error) || result?.status === 'failed' || result?.status === 'busy';
    const message =
        error ??
        result?.detail ??
        (reconnecting
            ? m.desktop_connections_server_update_reconnecting()
            : result?.status === 'busy'
              ? m.desktop_connections_server_update_busy()
              : result?.status === 'failed'
                ? m.desktop_connections_server_update_failed()
                : result?.status === 'successful'
                  ? m.desktop_connections_server_updated({ version })
                  : m.desktop_connections_updating_server());

    return (
        <DialogLayout title={m.desktop_connections_update_server()}>
            <div className={styles.status} role={failed ? 'alert' : 'status'}>
                {running && <Spinner size="xs" aria-hidden="true" />}
                <Text color={failed ? 'danger' : 'secondary'} wrap="anywhere">
                    {message}
                </Text>
            </div>
            {result?.output && (
                <Text
                    as="pre"
                    variant="code"
                    className={styles.output}
                    aria-label={m.desktop_connections_server_update_output()}
                    tabIndex={0}
                >
                    {result.output}
                </Text>
            )}
        </DialogLayout>
    );
}
