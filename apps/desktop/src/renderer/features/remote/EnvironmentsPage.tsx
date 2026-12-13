import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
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
            {m.desktop_connections_add_machine()}
        </Button>
    );
}

/**
 * Saved SSH remote servers on Settings > Connections. Each server connects independently without switching or reloading the window.
 */
export function EnvironmentsPage() {
    const { bridge, state, readFailed, environments } = remoteEnvironments;

    if (!bridge) {
        return (
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title={m.desktop_connections_remote_environments_are_unavailable()}
                    description={m.desktop_connections_this_version_of_clowdy_can_t_connect_to_a_server()}
                />
            </SettingsLayout.Card>
        );
    }

    if (!state) {
        return (
            <Text variant="sm" color="secondary" role="status">
                {readFailed
                    ? m.desktop_connections_couldn_t_read_the_environments()
                    : m.desktop_settings_copy_loading()}
            </Text>
        );
    }

    if (environments.length === 0) return null;

    return (
        <SettingsLayout.Section title={m.desktop_connections_ssh_machines()}>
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
