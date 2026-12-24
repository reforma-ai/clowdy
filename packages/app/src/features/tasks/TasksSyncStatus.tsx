import { Button } from '@clowdy/components/Button';
import { Popover, PopoverTrigger } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Cloud } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import styles from './TasksHeader.module.css';

import type { BackendTaskSource } from '../backends/taskSource';

/** Changes that reach the backend sooner than this are not worth a sign. */
export const SYNC_SIGN_DELAY_MS = 1500;

/** Whether the board is out of date or has changes that wait for the backend. Nothing while everything is saved there. */
export const TasksSyncStatus = observer(function TasksSyncStatus({ source }: { source: BackendTaskSource }) {
    const { offline, waitingChanges } = source;
    const isWaiting = waitingChanges > 0;
    const [isSlow, setIsSlow] = useState(false);

    useEffect(() => {
        if (!isWaiting) {
            setIsSlow(false);
            return;
        }

        const timer = setTimeout(() => setIsSlow(true), SYNC_SIGN_DELAY_MS);

        return () => clearTimeout(timer);
    }, [isWaiting]);

    if (!offline && !(isWaiting && isSlow)) return null;

    const waiting = isWaiting && m.desktop_connections_changes_waiting({ count: waitingChanges });

    return (
        <PopoverTrigger>
            <Button
                size="sm"
                variant="ghost"
                color="secondary"
                data-sync-status={offline ? 'offline' : 'waiting'}
                aria-label={[offline && m.desktop_connections_offline_title(), waiting].filter(Boolean).join(', ')}
            >
                {offline ? <Cloud /> : <Spinner size="xxs" aria-hidden="true" />}
                <span className={styles.label}>
                    {offline ? m.desktop_connections_offline_title() : m.desktop_connections_syncing()}
                </span>
                {isWaiting && <span>{waitingChanges}</span>}
            </Button>
            <Popover placement="bottom end" spacing="md" width={280} aria-label={m.desktop_connections_offline_title()}>
                <div className={styles.display}>
                    {waiting && <Text variant="sm">{waiting}</Text>}
                    {offline && (
                        <>
                            <Text variant="sm" color="secondary">
                                {offline}
                            </Text>
                            <Text variant="sm" color="secondary">
                                {m.desktop_connections_offline_hint()}
                            </Text>
                        </>
                    )}
                    <Button size="sm" variant="bordered" onPress={() => void source.reconnect()}>
                        {m.common_retry()}
                    </Button>
                </div>
            </Popover>
        </PopoverTrigger>
    );
});
