import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Plus } from '@clowdy/icons/14';

import { EnvironmentCard } from './EnvironmentCard';
import { openEnvironmentDialog } from './EnvironmentDialog';
import styles from './EnvironmentsPage.module.css';
import { remoteEnvironments } from './remoteStore';

/** Add machine, the main action of the Machines page: the window puts it at the end of the title's line. Nothing where the app cannot connect to a server. */
export function AddEnvironmentButton() {
    const { bridge } = remoteEnvironments;

    if (!bridge) return null;

    return (
        <Button variant="filled" color="contrast" size="sm" onPress={() => openEnvironmentDialog({ bridge })}>
            <Plus />
            Add machine
        </Button>
    );
}

/**
 * Saved SSH remote servers on Settings > Machines. Each server connects independently without switching or reloading the window.
 */
export function EnvironmentsPage() {
    const { bridge, state, readFailed, environments } = remoteEnvironments;

    if (!bridge) {
        return (
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title="Remote environments are unavailable"
                    description="This version of Clowdy can't connect to a server"
                />
            </SettingsLayout.Card>
        );
    }

    if (!state) {
        return (
            <Text variant="sm" color="secondary" role="status">
                {readFailed ? "Couldn't read the environments" : 'Loading…'}
            </Text>
        );
    }

    if (environments.length === 0) return null;

    return (
        <SettingsLayout.Section title="SSH machines">
            <div className={styles.list}>
                {environments.map(environment => (
                    <EnvironmentCard
                        key={environment.id}
                        bridge={bridge}
                        environment={environment}
                        status={remoteEnvironments.statusOf(environment.id)}
                        isInstalling={state.installingId === environment.id}
                        isUpdating={state.updatingId === environment.id}
                        updateResult={state.updateResult?.id === environment.id ? state.updateResult : undefined}
                        isInstallationRunning={state.installingId !== undefined || state.updatingId !== undefined}
                    />
                ))}
            </div>
        </SettingsLayout.Section>
    );
}
