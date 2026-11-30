import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Plus } from '@clowdy/icons/14';

import { CopyField } from './CopyField';
import { EnvironmentCard, LocalCard } from './EnvironmentCard';
import { openEnvironmentDialog } from './EnvironmentDialog';
import styles from './EnvironmentsPage.module.css';
import { remoteEnvironments } from './remoteStore';
import { installCommandOf, STATUS_COMMAND, setupTargetOf } from './remoteView';
import { reopeningSettings } from './reopenSettings';

import type { RemoteEnvironment } from '../../../shared/remote';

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

/**
 * How a server is set up, in the order it is done: the commands to copy. The install command is the one for `target`, with its port and key, when an environment is waiting for its
 * server; otherwise it has `user@host` to fill in.
 */
function ServerSetup({ target }: { target: RemoteEnvironment | undefined }) {
    return (
        <SettingsLayout.Section
            title="How to set up a server"
            description="The server runs on your Linux host and keeps working when this app is closed"
        >
            <SettingsLayout.Card divided>
                <SettingsLayout.Block className={styles.step}>
                    <Text variant="sm" color="secondary">
                        <a
                            href="https://github.com/reforma-ai/clowdy/blob/next/apps/daemon/server/README.md#install"
                            target="_blank"
                            rel="noreferrer"
                        >
                            Manual server setup instructions
                        </a>
                    </Text>
                    <Text variant="sm" weight="medium">
                        1. Install it from a Clowdy checkout
                    </Text>
                    <Text variant="sm" color="secondary">
                        {target
                            ? `Run this on a computer that has the checkout. It has the login, the port and the key of ${target.name}`
                            : 'Run this on a computer that has the checkout, with the login you use for SSH'}
                    </Text>
                    <CopyField
                        label="Install command"
                        value={target ? installCommandOf(target) : './clowdy server install user@host'}
                    />
                </SettingsLayout.Block>
                <SettingsLayout.Block className={styles.step}>
                    <Text variant="sm" weight="medium">
                        2. Check that it runs
                    </Text>
                    <Text variant="sm" color="secondary">
                        Run this on the server, from a new login or by its full path, since ~/.local/bin may not be on
                        the PATH yet
                    </Text>
                    <CopyField label="Status command" value={STATUS_COMMAND} />
                </SettingsLayout.Block>
                <SettingsLayout.Block className={styles.step}>
                    <Text variant="sm" weight="medium">
                        3. Sign in a coding agent on the server
                    </Text>
                    <Text variant="sm" color="secondary">
                        The server needs a coding agent signed in on it, such as Claude Code or Codex, before you can
                        start chats from the app
                    </Text>
                </SettingsLayout.Block>
                <SettingsLayout.Block className={styles.step}>
                    <Text variant="sm" weight="medium">
                        4. Add it here and connect
                    </Text>
                    <Text variant="sm" color="secondary">
                        Clowdy uses your SSH keys and never asks for a password. It needs Linux with systemd, such as
                        Ubuntu 22.04 or Debian 12 and newer.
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
                description="The window works on one environment at a time. The server listens on its own computer, and Clowdy reaches it through an SSH tunnel."
            >
                <div className={styles.list}>
                    <LocalCard bridge={reopening} isActive={state.activeId === null} />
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
            <ServerSetup target={setupTargetOf(environments, id => remoteEnvironments.statusOf(id))} />
        </SettingsLayout.Page>
    );
}
