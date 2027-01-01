import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';

import { useOptionalRootStore } from '../../stores';
import { SshKeysSettings } from '../sshKeys/SshKeysSettings';
import { sshKeySharing } from '../sshKeys/sshKeySharing';
import { ComputerControlIssueSection, SystemAccessRow, useSystemAccessStatus } from './SystemAccessControls';
import { SshKeySection } from './sshKey/SshKeyCard';

/** Settings > Security: SSH keys shared from this Mac or phone, the SSH key on the chosen device, and macOS permissions. */
export const SecurityPage = observer(function SecurityPage() {
    const root = useOptionalRootStore();
    const status = useSystemAccessStatus();
    const bridge = window.desktop?.systemAccess;
    const deviceSshKey = root ? <SshKeySection /> : null;

    if (window.desktop?.platform !== 'darwin') {
        if (sshKeySharing.bridge || deviceSshKey) {
            const isUnsupported = sshKeySharing.bridge && sshKeySharing.state?.supported === false;
            return (
                <SettingsLayout.Page description={isUnsupported ? m.desktop_ssh_share_phone_unsupported() : undefined}>
                    <SshKeysSettings />
                    {deviceSshKey}
                </SettingsLayout.Page>
            );
        }
        return (
            <SettingsLayout.Page
                description={m.desktop_settings_extra_system_access_information_is_available_on_macos()}
            />
        );
    }

    return (
        <SettingsLayout.Page description={bridge ? undefined : m.desktop_settings_access_update_desc()}>
            <SshKeysSettings />
            {deviceSshKey}
            <SettingsLayout.Section
                searchId="system-access"
                title={m.desktop_settings_macos_permissions()}
                description={m.desktop_settings_extra_the_computer_helper_may_have_a_different_access_state_from_clowdy_screen_recording_status_may_not_update_until_clowdy_restarts()}
            >
                <SettingsLayout.Card>
                    <SystemAccessRow kind="accessibility" status={status} />
                    <SystemAccessRow kind="screen" status={status} />
                    <SystemAccessRow kind="microphone" status={status} />
                    <SystemAccessRow kind="notifications" status={status} />
                    <SystemAccessRow kind="disk" status={status} />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {status?.computerIssue && <ComputerControlIssueSection issue={status.computerIssue} />}
        </SettingsLayout.Page>
    );
});
