import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { enrolledDaemonId } from '../../bridge/daemons';
import { openSshKeysDialog } from './SshKeysDialog';
import { sshKeySharing } from './sshKeySharing';
import { useSshSharingUpdate } from './useSshSharingUpdate';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

/** Settings > Cloud & Devices > Remote devices: whether the user's own devices may ask for the SSH keys of this Mac. */
export const SshKeysRow = observer(function SshKeysRow({
    machines,
}: {
    machines: readonly { connection: BackendConnection; machine: BackendMachineView }[];
}) {
    const { bridge, state } = sshKeySharing;
    const { saving, update } = useSshSharingUpdate();

    useEffect(() => {
        if (!bridge) return;
        const read = () => void sshKeySharing.refresh().catch(() => undefined);
        read();
        // Keys are added in another app, which the user then comes back from.
        window.addEventListener('focus', read);
        return () => window.removeEventListener('focus', read);
    }, [bridge]);

    if (!bridge || !state?.supported) return null;

    const outdated = machines.filter(
        ({ connection, machine }) =>
            machine.platform === 'linux' &&
            machine.online &&
            machine.ownerUserId === connection.user?.id &&
            !state.readyDevices.includes(enrolledDaemonId(connection.id, machine.id))
    );

    return (
        <SettingsLayout.Row
            searchId="machines.ssh-keys"
            title={m.desktop_ssh_share()}
            description={m.desktop_ssh_share_description()}
            footer={
                state.enabled &&
                outdated.length > 0 && (
                    <Text variant="sm" color="secondary">
                        {m.desktop_ssh_share_update_devices({
                            devices: outdated.map(({ machine }) => machine.name).join(', '),
                        })}
                    </Text>
                )
            }
        >
            <Button variant="bordered" color="secondary" size="sm" onPress={openSshKeysDialog}>
                {m.desktop_ssh_share_manage()}
            </Button>
            <Switch
                size="sm"
                isSelected={state.enabled}
                isPending={saving === 'enabled'}
                onChange={enabled => void update('enabled', { type: 'enabled', enabled })}
            />
        </SettingsLayout.Row>
    );
});
