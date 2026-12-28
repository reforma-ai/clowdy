import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';

import { SshKeysSettings } from '../sshKeys/SshKeysSettings';
import { ComputerControlIssueSection, SystemAccessRow, useSystemAccessStatus } from './SystemAccessControls';

/** Settings > Security: what of this Mac other devices may use, and what macOS lets Clowdy use. */
export function SecurityPage() {
    const status = useSystemAccessStatus();
    const bridge = window.desktop?.systemAccess;

    if (window.desktop?.platform !== 'darwin') {
        return (
            <SettingsLayout.Page
                description={m.desktop_settings_extra_system_access_information_is_available_on_macos()}
            />
        );
    }

    return (
        <SettingsLayout.Page description={bridge ? undefined : m.desktop_settings_access_update_desc()}>
            <SshKeysSettings />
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
}
