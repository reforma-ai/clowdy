import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { useEffect } from 'react';

import { type BackendConnection, isBuiltinConnection } from '../../../shared/backends';
import { EnvironmentsPage } from '../remote/EnvironmentsPage';
import styles from './Backends.module.css';
import { backends } from './backendsStore';
import { connectionNextStep, connectionStatus, isThisComputer } from './backendsView';
import { MachineRow } from './MachineRow';
import { PairMachine } from './PairMachine';
import { Waiting } from './Waiting';

import type { Backends } from './backendsStore';

const DESCRIPTION = 'Manage the computers that run Clowdy and its agents';

/** How often the list is read again while the page is open: no push stream exists. */
export const MACHINES_POLL_MS = 10_000;

/** Reads the machines now and every `MACHINES_POLL_MS` while the page is open and the window is visible. */
export function useMachinesPolling(store: Backends, intervalMs = MACHINES_POLL_MS): void {
    useEffect(() => {
        let timer: ReturnType<typeof setInterval> | undefined;
        const tick = () => {
            if (document.visibilityState !== 'hidden') void store.refresh();
        };
        const onVisibility = () => {
            if (document.visibilityState === 'visible') tick();
        };

        tick();
        timer = setInterval(tick, intervalMs);
        document.addEventListener('visibilitychange', onVisibility);

        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, [store, intervalMs]);
}

function BackendMachines({ store, connection }: { store: Backends; connection: BackendConnection }) {
    const directory = store.directories.get(connection.id);
    const { memberships } = store.worker;
    const machines = directory?.machines ?? [];

    return (
        <div className={styles.list}>
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title={connection.name}
                    description={
                        isBuiltinConnection(connection)
                            ? connection.kind === 'local'
                                ? 'Local backend'
                                : 'Hosted backend'
                            : `${connection.kind === 'local' ? 'Local backend' : 'Hosted backend'}: ${connection.url}${connection.ssh ? ` via SSH ${connection.ssh.host}` : ''}`
                    }
                />
                <SettingsLayout.Row
                    title={connection.user?.name ?? 'Account unavailable'}
                    description={connection.user?.id ?? connectionNextStep(connection) ?? 'Account unavailable'}
                />
            </SettingsLayout.Card>
            <PairMachine
                key={`${connection.backendId}:${connection.user?.id}:${connection.networkUrl}`}
                store={store}
                connection={connection}
            />
            {!directory && <Waiting />}
            {directory?.error && (
                <Text variant="sm" color="danger" role="alert">
                    {directory.error}
                </Text>
            )}
            {directory && machines.length === 0 && !directory.error && (
                <SettingsLayout.EmptyCard label="No machines yet" />
            )}
            {machines.map(machine => (
                <section key={machine.id} aria-label={machine.name}>
                    <MachineRow
                        store={store}
                        connection={connection}
                        machine={machine}
                        teams={directory?.teams ?? []}
                        isThisComputer={isThisComputer(machine, connection.backendId, memberships)}
                        now={store.now}
                    />
                </section>
            ))}
        </div>
    );
}

/**
 * Settings > Machines: for each connected backend, the machines the person can see, and the ways to
 * add one. Personal machines are only ever the person's own. The page reads the lists again every few seconds while it is open.
 */
export function MachinesPage() {
    const hasLocalMachine = backends.connected.some(
        connection =>
            connection.kind === 'local' &&
            backends.directories
                .get(connection.id)
                ?.machines.some(machine => isThisComputer(machine, connection.backendId, backends.worker.memberships))
    );
    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            <EnvironmentsPage hideLocal={hasLocalMachine} />
            <BackendMachineSections />
        </SettingsLayout.Page>
    );
}

function BackendMachineSections() {
    const { bridge, loaded, readFailed, connected, connections, workerFailed } = backends;

    useMachinesPolling(backends);

    if (!bridge) {
        return (
            <>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Machines are unavailable"
                        description="This version of Clowdy can't connect to Clowdy Cloud or self-hosted servers"
                    />
                </SettingsLayout.Card>
            </>
        );
    }

    if (!loaded) {
        return (
            <>
                {readFailed ? (
                    <Text variant="sm" color="danger" role="alert">
                        Couldn't read your connections
                    </Text>
                ) : (
                    <Waiting />
                )}
            </>
        );
    }

    return (
        <>
            {connections
                .filter(connection => connection.status !== 'connected')
                .map(connection => (
                    <SettingsLayout.Card key={connection.id}>
                        <SettingsLayout.Row
                            title={connection.name}
                            description={[connectionStatus(connection).label, connectionNextStep(connection)]
                                .filter(Boolean)
                                .join(': ')}
                        />
                        {connection.detail && (
                            <SettingsLayout.Block>
                                <Text variant="sm" color="danger">
                                    {connection.detail}
                                </Text>
                            </SettingsLayout.Block>
                        )}
                    </SettingsLayout.Card>
                ))}
            {workerFailed && (
                <Text variant="sm" color="danger" role="alert">
                    Couldn't ask the daemon which backends this computer is a machine of
                </Text>
            )}
            {connected.length === 0 ? (
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Not connected"
                        description="Sign in to Clowdy Cloud or connect a server in Settings > Clowdy Cloud to see its machines"
                    />
                </SettingsLayout.Card>
            ) : (
                connected.map(connection => (
                    <BackendMachines key={connection.id} store={backends} connection={connection} />
                ))
            )}
        </>
    );
}
