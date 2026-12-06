import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Plus } from '@clowdy/icons/14';

import { EnvironmentCard, LocalCard } from './EnvironmentCard';
import { openEnvironmentDialog } from './EnvironmentDialog';
import styles from './EnvironmentsPage.module.css';
import { remoteEnvironments } from './remoteStore';
import { reopeningSettings } from './reopenSettings';

const DESCRIPTION = 'Run Clowdy on a Linux server you control, and pick up your chats and work from any computer';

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
            Add remote server
        </Button>
    );
}

function ServerSetup() {
    return (
        <SettingsLayout.Section title="Set up a server" description="The server keeps working when this app is closed">
            <SettingsLayout.Card>
                <SettingsLayout.Block className={styles.step}>
                    <Text variant="sm" color="secondary">
                        Connect to a Linux server over SSH and install Clowdy from the app, or set it up manually for a
                        direct connection on a trusted network. The server needs glibc, systemd, tar and git. SSH needs
                        a key that works without a prompt.
                    </Text>
                    <Text variant="sm" color="secondary">
                        Install and sign in to your coding agent separately on the server
                    </Text>
                    <Text as="div" variant="sm">
                        <Button
                            variant="inline"
                            color="primary"
                            size="sm"
                            href="https://github.com/reforma-ai/clowdy/blob/next/apps/daemon/server/README.md#install"
                            target="_blank"
                            rel="noreferrer"
                        >
                            Manual server setup guide
                        </Button>
                    </Text>
                </SettingsLayout.Block>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

/**
 * Settings > Environments: where Clowdy runs. This computer is always the first, and the remote servers the person added follow, each with its connection's state and the next step
 * when it is not up. The window works on one at a time; connecting or disconnecting reloads it on the other daemon. In a build without the remote bridge the page says so.
 */
export function EnvironmentsPage() {
    const { bridge, state, readFailed, environments } = remoteEnvironments;

    if (!bridge) {
        return (
            <SettingsLayout.Page description={DESCRIPTION}>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Remote environments are unavailable"
                        description="This version of Clowdy can't connect to a server"
                    />
                </SettingsLayout.Card>
            </SettingsLayout.Page>
        );
    }

    if (!state) {
        return (
            <SettingsLayout.Page description={DESCRIPTION}>
                <Text variant="sm" color="secondary" role="status">
                    {readFailed ? "Couldn't read the environments" : 'Loading…'}
                </Text>
            </SettingsLayout.Page>
        );
    }

    // What changes the active environment reloads the window and shuts Settings; the note it writes first brings this page back once.
    const reopening = reopeningSettings(bridge);

    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            <SettingsLayout.Section
                title="Environments"
                description="Use one environment at a time. Connect to remote servers over SSH or directly."
            >
                <div className={styles.list}>
                    <LocalCard isActive={state.activeId === null} />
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
            <ServerSetup />
        </SettingsLayout.Page>
    );
}
