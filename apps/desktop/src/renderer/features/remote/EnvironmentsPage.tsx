import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Plus } from '@clowdy/icons/14';

import { EnrolledSelection } from './EnrolledSelection';
import { EnvironmentCard, LocalCard } from './EnvironmentCard';
import { openEnvironmentDialog } from './EnvironmentDialog';
import styles from './EnvironmentsPage.module.css';
import { remoteEnvironments } from './remoteStore';
import { reopeningSettings } from './reopenSettings';

/** Add environment, the main action of the Environments page: the window puts it at the end of the title's line. Nothing where the app cannot connect to a server. */
export function AddEnvironmentButton() {
    const { bridge } = remoteEnvironments;

    if (!bridge) return null;

    return (
        <Button
            variant="filled"
            color="contrast"
            size="sm"
            onPress={() => openEnvironmentDialog({ bridge: reopeningSettings(bridge) })}
        >
            <Plus />
            Add machine
        </Button>
    );
}

/**
 * Settings > Environments: where Clowdy runs. This computer is always the first, and the remote servers the person added follow, each with its connection's state and the next step
 * when it is not up. The window works on one at a time; connecting or disconnecting reloads it on the other daemon. In a build without the remote bridge the page says so.
 */
export function EnvironmentsPage({ hideLocal = false }: { hideLocal?: boolean }) {
    const { bridge, state, readFailed, environments } = remoteEnvironments;

    if (!bridge) {
        return (
            <>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Remote environments are unavailable"
                        description="This version of Clowdy can't connect to a server"
                    />
                </SettingsLayout.Card>
            </>
        );
    }

    if (!state) {
        return (
            <>
                <Text variant="sm" color="secondary" role="status">
                    {readFailed ? "Couldn't read the environments" : 'Loading…'}
                </Text>
            </>
        );
    }

    if (hideLocal && environments.length === 0 && !state.enrolled) return null;

    // What changes the active environment reloads the window and shuts Settings; the note it writes first brings this page back once.
    const reopening = reopeningSettings(bridge);

    return (
        <>
            <EnrolledSelection />
            <SettingsLayout.Section title="Remote servers">
                <div className={styles.list}>
                    {!hideLocal && <LocalCard isActive={!remoteEnvironments.remote} />}
                    {environments.map(environment => (
                        <EnvironmentCard
                            key={environment.id}
                            bridge={reopening}
                            environment={environment}
                            status={remoteEnvironments.statusOf(environment.id)}
                            isActive={state.activeId === environment.id}
                            isInstalling={state.installingId === environment.id}
                            isUpdating={state.updatingId === environment.id}
                            updateResult={state.updateResult?.id === environment.id ? state.updateResult : undefined}
                            isInstallationRunning={state.installingId !== undefined || state.updatingId !== undefined}
                        />
                    ))}
                </div>
            </SettingsLayout.Section>
        </>
    );
}
