import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Desktop } from '@clowdy/icons/14';
import { useState } from 'react';

import { useRootStore } from '../../stores';
import { isConnected } from '../backends/backendsView';
import { openConnectMachineDialog } from '../backends/RemoteControlDialogs';
import { reasonOf } from '../remote/remoteActions';
import { InvitationCard } from './InvitationCard';
import styles from './Screen.module.css';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from '../backends/backendsStore';

interface DeviceAttachment {
    machine: BackendMachineView;
    connection: BackendConnection;
    error?: string;
}

export function FirstDevice({ store, space }: { store: Backends; space: { backendId: string; spaceId: string } }) {
    const root = useRootStore();
    const [attachment, setAttachment] = useState<DeviceAttachment>();

    const attach = async (machine: BackendMachineView, connection: BackendConnection) => {
        if (connection.backendId !== space.backendId) return;
        setAttachment({ machine, connection });

        try {
            const current = store.connectionOf(connection.id);
            if (
                !current ||
                !isConnected(current) ||
                current.user?.id !== connection.user?.id ||
                current.backendId !== space.backendId
            ) {
                throw new Error(m.desktop_connections_backend_connection_unavailable());
            }
            if (machine.ownerUserId === connection.user?.id && !machine.spaceIds?.includes(space.spaceId)) {
                await store.request(connection.id, 'POST', `/v1/machines/${encodeURIComponent(machine.id)}/spaces`, {
                    spaceId: space.spaceId,
                    granted: true,
                });
                await store.refreshDirectory(connection);
            }
            if (machine.online && machine.workspace?.access !== 'none') {
                await root.openEnrolledDaemon({
                    connectionId: connection.id,
                    machineId: machine.id,
                    backendId: space.backendId,
                });
            }
            setAttachment(undefined);
        } catch (error) {
            setAttachment({ machine, connection, error: reasonOf(error) });
        }
    };

    const connect = () => {
        openConnectMachineDialog({
            store,
            connectionId: store.connectionOfBackend(space.backendId)?.id,
            initialTab: 'desktop',
            onConnected: (machine, connection) => void attach(machine, connection),
        });
    };

    return (
        <PanelEmptyState
            className={styles.empty}
            icon={<Desktop size={28} aria-hidden />}
            title={m.desktop_first_device_title()}
            description={m.desktop_first_device_instructions({
                access: m.desktop_connections_remote_access(),
                settings: `${m.desktop_workspace_settings()} → ${m.desktop_machines()} → ${m.desktop_connections_this_device()}`,
            })}
            action={
                <>
                    {attachment?.error && (
                        <Text role="alert" color="danger">
                            {attachment.error}
                        </Text>
                    )}
                    <Button
                        color="primary"
                        isPending={!!attachment && !attachment.error}
                        onPress={attachment ? () => void attach(attachment.machine, attachment.connection) : connect}
                    >
                        {attachment?.error ? m.web_try_again() : m.desktop_connections_connect_machine()}
                    </Button>
                    <InvitationCard />
                </>
            }
        />
    );
}
