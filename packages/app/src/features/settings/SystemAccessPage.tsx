import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';

import { ComputerControlIssueSection, SystemAccessRow, useSystemAccessStatus } from './SystemAccessControls';

export function SystemAccessPage() {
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
        <SettingsLayout.Page
            description={bridge ? m.desktop_settings_access_macos_desc() : m.desktop_settings_access_update_desc()}
        >
            <SettingsLayout.Section
                searchId="system-access.computer-control"
                title={m.desktop_settings_copy_computer_control()}
                description={m.desktop_settings_extra_the_computer_helper_may_have_a_different_access_state_from_clowdy_screen_recording_status_may_not_update_until_clowdy_restarts()}
            >
                <SettingsLayout.Card divided>
                    <SystemAccessRow kind="accessibility" status={status} />
                    <SystemAccessRow kind="screen" status={status} />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {status?.computerIssue && <ComputerControlIssueSection issue={status.computerIssue} />}
            <SettingsLayout.Section
                title={m.desktop_settings_copy_other_access()}
                searchId="system-access.other-access"
            >
                <SettingsLayout.Card divided>
                    <SystemAccessRow kind="microphone" status={status} />
                    <SystemAccessRow kind="notifications" status={status} />
                    <SystemAccessRow kind="disk" status={status} />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}
