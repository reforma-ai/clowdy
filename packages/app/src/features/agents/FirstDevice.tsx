import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem } from '@clowdy/components/List';
import { PanelEmptyState } from '@clowdy/components/Panel';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Desktop } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { enrolledDaemonId } from '../../bridge/daemons';
import { useRootStore } from '../../stores';
import { AutomationsButton } from '../automations/AutomationsButton';
import { isConnected } from '../backends/backendsView';
import { DeviceIcon } from '../backends/DeviceIcon';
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

export const FirstDevice = observer(function FirstDevice({
    store,
    space,
}: {
    store: Backends;
    space?: { backendId: string; spaceId: string };
}) {
    const root = useRootStore();
    const [attachment, setAttachment] = useState<DeviceAttachment>();
    const connection = space ? store.connectionOfBackend(space.backendId) : store.activeRemote;
    const candidates =
        space && connection
            ? root
                  .machinesExceptThis(connection)
                  .filter(
                      machine =>
                          machine.accountEnabled !== false &&
                          (machine.workspace?.access === 'owner' ||
                              (machine.workspace?.access === 'member' &&
                                  Boolean(
                                      root.organizationIdOfSpace(space) &&
                                          machine.usableTeamIds?.includes(root.organizationIdOfSpace(space)!)
                                  )))
                  )
            : [];

    useEffect(() => {
        if (!connection || !isConnected(connection)) return;
        let active = true;
        let timer: ReturnType<typeof setTimeout>;
        const refresh = async () => {
            if (document.visibilityState === 'visible') await store.refreshDirectory(connection);
            if (active) timer = setTimeout(refresh, 5000);
        };
        timer = setTimeout(refresh, 5000);
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [connection, store]);

    const attach = async (machine: BackendMachineView, connection: BackendConnection) => {
        if (!space || connection.backendId !== space.backendId || machine.workspace?.access === 'none') return;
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
            if (machine.online) {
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
            connectionId: connection?.id,
            initialTab: 'desktop',
            closeWhenDeviceEnrolled: true,
            onConnected: (machine, connection) => void attach(machine, connection),
        });
    };

    const useExisting = Boolean(connection && candidates.length > 0 && !attachment);
    return (
        <PanelEmptyState
            className={styles.empty}
            icon={<Desktop size={28} aria-hidden />}
            title={useExisting ? m.desktop_choose_device_for_this_space() : m.desktop_first_device_title()}
            description={
                useExisting
                    ? undefined
                    : m.desktop_first_device_instructions({
                          access: m.desktop_connections_remote_access(),
                          settings: `${m.desktop_workspace_settings()} → ${m.desktop_machines()} → ${m.desktop_connections_this_device()}`,
                      })
            }
            action={
                <>
                    {attachment?.error && (
                        <Text role="alert" color="danger">
                            {attachment.error}
                        </Text>
                    )}
                    {useExisting && connection ? (
                        <GridList aria-label={m.desktop_choose_device_for_this_space()} selectionMode="none">
                            {candidates.map(machine => (
                                <GridListItem
                                    key={machine.id}
                                    id={machine.id}
                                    textValue={machine.name}
                                    icon={<DeviceIcon daemonId={enrolledDaemonId(connection.id, machine.id)} />}
                                    onAction={() => void attach(machine, connection)}
                                >
                                    {machine.name}
                                </GridListItem>
                            ))}
                        </GridList>
                    ) : (
                        <Button
                            color="primary"
                            isPending={!!attachment && !attachment.error}
                            onPress={
                                attachment ? () => void attach(attachment.machine, attachment.connection) : connect
                            }
                        >
                            {attachment?.error ? m.web_try_again() : m.desktop_connections_connect_machine()}
                        </Button>
                    )}
                    {space && <AutomationsButton size="md" />}
                    <InvitationCard />
                </>
            }
        />
    );
});
