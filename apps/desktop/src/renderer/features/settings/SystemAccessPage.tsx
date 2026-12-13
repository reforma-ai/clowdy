import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import type { SystemAccessKind, SystemAccessStatus } from '../../../shared/bridge';

const accessLabels = {
    allowed: m.desktop_settings_access_allowed,
    denied: m.desktop_settings_access_denied,
    restricted: m.desktop_settings_access_restricted,
    'not-determined': m.desktop_settings_access_not_requested,
    unknown: m.desktop_settings_access_unknown,
} as const;

function AccessTitle({ title, status = 'unknown' }: { title: string; status?: SystemAccessStatus['microphone'] }) {
    const tone =
        status === 'allowed' ? 'success' : status === 'denied' || status === 'restricted' ? 'danger' : 'neutral';

    return (
        <Box as="span" direction="row" align="center" gap="sm" wrap>
            <span>{title}</span>
            <Chip tone={tone} shape="pill">
                {accessLabels[status]()}
            </Chip>
        </Box>
    );
}
const issues = {
    accessibility: m.desktop_settings_access_issue_accessibility,
    screen: m.desktop_settings_access_issue_screen,
    window: m.desktop_settings_access_issue_window,
    helper: m.desktop_settings_access_issue_helper,
    other: m.desktop_settings_access_issue_other,
} as const;

export function SystemAccessPage() {
    const [status, setStatus] = useState<SystemAccessStatus | null>(null);
    const bridge = window.desktop?.systemAccess;
    useEffect(() => {
        let current = 0;
        const refresh = () => {
            const request = ++current;
            void bridge?.status().then(
                value => {
                    if (request === current) setStatus(value);
                },
                () => {
                    if (request === current) setStatus(null);
                }
            );
        };
        refresh();
        window.addEventListener('focus', refresh);
        return () => {
            current++;
            window.removeEventListener('focus', refresh);
        };
    }, [bridge]);

    if (window.desktop?.platform !== 'darwin') {
        return (
            <SettingsLayout.Page
                description={m.desktop_settings_extra_system_access_information_is_available_on_macos()}
            />
        );
    }

    const open = (kind: SystemAccessKind) => {
        void bridge?.open(kind).catch(() => toast.error({ message: m.desktop_settings_access_open_failed() }));
    };
    return (
        <SettingsLayout.Page
            description={bridge ? m.desktop_settings_access_macos_desc() : m.desktop_settings_access_update_desc()}
        >
            <SettingsLayout.Section
                title={m.desktop_settings_copy_computer_control()}
                description={m.desktop_settings_extra_the_computer_helper_may_have_a_different_access_state_from_clowdy_screen_recording_status_may_not_update_until_clowdy_restarts()}
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title={
                            <AccessTitle
                                title={m.desktop_settings_copy_accessibility()}
                                status={status?.accessibility}
                            />
                        }
                        description={m.desktop_settings_extra_lets_computer_control_interact_with_apps()}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            aria-label={m.desktop_settings_access_open_accessibility()}
                            isDisabled={!bridge}
                            onPress={() => open('accessibility')}
                        >
                            {m.desktop_settings_copy_open()}
                        </Button>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={
                            <AccessTitle title={m.desktop_settings_copy_screen_recording()} status={status?.screen} />
                        }
                        description={m.desktop_settings_extra_lets_computer_control_capture_screenshots()}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            aria-label={m.desktop_settings_access_open_screen()}
                            isDisabled={!bridge}
                            onPress={() => open('screen')}
                        >
                            {m.desktop_settings_copy_open()}
                        </Button>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {status?.computerIssue && (
                <SettingsLayout.Section
                    title={m.desktop_settings_copy_most_recent_computer_control_issue()}
                    description={issues[status.computerIssue]()}
                >
                    {(status.computerIssue === 'accessibility' || status.computerIssue === 'screen') && (
                        <SettingsLayout.Card>
                            <SettingsLayout.Row
                                title={m.desktop_settings_copy_check_access()}
                                description={m.desktop_settings_extra_open_macos_settings_for_the_computer_helper()}
                            >
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    aria-label={m.desktop_settings_access_open_system()}
                                    onPress={() => open(status.computerIssue === 'screen' ? 'screen' : 'accessibility')}
                                >
                                    {m.desktop_settings_copy_open()}
                                </Button>
                            </SettingsLayout.Row>
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            )}
            <SettingsLayout.Section title={m.desktop_settings_copy_other_access()}>
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title={<AccessTitle title={m.desktop_settings_copy_microphone()} status={status?.microphone} />}
                        description={m.desktop_settings_extra_lets_voice_dictation_record_audio_on_this_computer()}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            aria-label={m.desktop_settings_access_open_mic()}
                            isDisabled={!bridge || status?.microphone === undefined}
                            onPress={() => open('microphone')}
                        >
                            {m.desktop_settings_copy_open()}
                        </Button>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={<AccessTitle title={m.desktop_notifications()} />}
                        description={m.desktop_settings_extra_allow_system_notifications_for_agent_activity_test_delivery_in_notifications_settings()}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            aria-label={m.desktop_settings_access_open_notifications()}
                            isDisabled={!bridge}
                            onPress={() => open('notifications')}
                        >
                            {m.desktop_settings_copy_open()}
                        </Button>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={<AccessTitle title={m.desktop_settings_copy_full_disk_access()} />}
                        description={m.desktop_settings_extra_may_be_needed_to_import_safari_data()}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            aria-label={m.desktop_settings_access_open_disk()}
                            isDisabled={!bridge}
                            onPress={() => open('disk')}
                        >
                            {m.desktop_settings_copy_open()}
                        </Button>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}
