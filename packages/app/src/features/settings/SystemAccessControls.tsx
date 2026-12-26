import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import type { SystemAccessKind, SystemAccessStatus } from '../../bridge/bridge';

export type AccessState = NonNullable<SystemAccessStatus['microphone']>;

const ACCESS_LABELS = {
    allowed: m.desktop_settings_access_allowed,
    denied: m.desktop_settings_access_denied,
    restricted: m.desktop_settings_access_restricted,
    'not-determined': m.desktop_settings_access_not_requested,
    unknown: m.desktop_settings_access_unknown,
} as const;

const COMPUTER_ISSUES = {
    accessibility: m.desktop_settings_access_issue_accessibility,
    screen: m.desktop_settings_access_issue_screen,
    window: m.desktop_settings_access_issue_window,
    helper: m.desktop_settings_access_issue_helper,
    other: m.desktop_settings_access_issue_other,
} as const;

const ACCESS_ROWS: Record<
    SystemAccessKind,
    {
        title: () => string;
        description: () => string;
        openLabel: () => string;
    }
> = {
    accessibility: {
        title: m.desktop_settings_copy_accessibility,
        description: m.desktop_settings_extra_lets_computer_control_interact_with_apps,
        openLabel: m.desktop_settings_access_open_accessibility,
    },
    screen: {
        title: m.desktop_settings_copy_screen_recording,
        description: m.desktop_settings_extra_lets_computer_control_capture_screenshots,
        openLabel: m.desktop_settings_access_open_screen,
    },
    microphone: {
        title: m.desktop_settings_copy_microphone,
        description: m.desktop_settings_extra_lets_voice_dictation_record_audio_on_this_computer,
        openLabel: m.desktop_settings_access_open_mic,
    },
    notifications: {
        title: m.desktop_notifications,
        description:
            m.desktop_settings_extra_allow_system_notifications_for_agent_activity_test_delivery_in_notifications_settings,
        openLabel: m.desktop_settings_access_open_notifications,
    },
    disk: {
        title: m.desktop_settings_copy_full_disk_access,
        description: m.desktop_settings_extra_may_be_needed_to_import_safari_data,
        openLabel: m.desktop_settings_access_open_disk,
    },
};

/** Reads macOS system access permissions on mount and whenever the window regains focus. */
export function useSystemAccessStatus(): SystemAccessStatus | null {
    const [status, setStatus] = useState<SystemAccessStatus | null>(null);
    const bridge = window.desktop?.platform === 'darwin' ? window.desktop.systemAccess : undefined;

    useEffect(() => {
        if (!bridge) {
            setStatus(null);
            return;
        }
        let current = 0;
        const refresh = () => {
            const request = ++current;
            void bridge.status().then(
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

    return status;
}

/** Opens the corresponding macOS System Settings pane for a permission kind. */
export function openSystemAccess(kind: SystemAccessKind): void {
    const bridge = window.desktop?.systemAccess;
    if (!bridge) return;
    void bridge.open(kind).catch(() => toast.error({ message: m.desktop_settings_access_open_failed() }));
}

function resolveAccessState(
    kind: SystemAccessKind,
    status: SystemAccessStatus | null | undefined,
    statusOverride?: AccessState
): AccessState {
    if (statusOverride !== undefined) return statusOverride;
    if (kind === 'accessibility') {
        if (status?.accessibility === 'allowed') return 'allowed';
        if (status?.computerIssue === 'accessibility') return 'denied';
        return status?.accessibility ?? 'unknown';
    }
    if (kind === 'screen') {
        if (status?.screen === 'allowed') return 'allowed';
        if (status?.computerIssue === 'screen') return 'denied';
        return status?.screen ?? 'unknown';
    }
    if (kind === 'microphone') return status?.microphone ?? 'unknown';
    return 'unknown';
}

/** Renders a permission row title alongside its colored status pill. */
export function AccessTitle({ title, status = 'unknown' }: { title: string; status?: AccessState }) {
    const tone =
        status === 'allowed' ? 'success' : status === 'denied' || status === 'restricted' ? 'danger' : 'neutral';

    return (
        <Box as="span" direction="row" align="center" gap="sm" wrap>
            <span>{title}</span>
            <Chip tone={tone} shape="pill">
                {ACCESS_LABELS[status]()}
            </Chip>
        </Box>
    );
}

/** Settings row for one macOS system permission with status badge and an Open button. */
export function SystemAccessRow({
    kind,
    status,
    statusOverride,
}: {
    kind: SystemAccessKind;
    status?: SystemAccessStatus | null;
    statusOverride?: AccessState;
}) {
    const bridge = window.desktop?.systemAccess;
    const config = ACCESS_ROWS[kind];
    const resolved = resolveAccessState(kind, status, statusOverride);
    const isDisabled = !bridge || (kind === 'microphone' && status?.microphone === undefined);

    return (
        <SettingsLayout.Row
            searchId={`system-access.${kind}`}
            title={<AccessTitle title={config.title()} status={resolved} />}
            description={config.description()}
        >
            <Button
                size="sm"
                variant="ghost"
                aria-label={config.openLabel()}
                isDisabled={isDisabled}
                onPress={() => openSystemAccess(kind)}
            >
                {m.desktop_settings_copy_open()}
            </Button>
        </SettingsLayout.Row>
    );
}

/** Self-contained `SystemAccessRow` that subscribes to macOS permission state on its own. */
export function ConnectedSystemAccessRow({
    kind,
    statusOverride,
}: {
    kind: SystemAccessKind;
    statusOverride?: AccessState;
}) {
    const status = useSystemAccessStatus();

    return <SystemAccessRow kind={kind} status={status} statusOverride={statusOverride} />;
}

/** Conditional section explaining the latest computer-helper access or window issue. */
export function ComputerControlIssueSection({ issue }: { issue: NonNullable<SystemAccessStatus['computerIssue']> }) {
    const bridge = window.desktop?.systemAccess;

    return (
        <SettingsLayout.Section
            title={m.desktop_settings_copy_most_recent_computer_control_issue()}
            description={COMPUTER_ISSUES[issue]()}
        >
            {(issue === 'accessibility' || issue === 'screen') && (
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title={m.desktop_settings_copy_check_access()}
                        description={m.desktop_settings_extra_open_macos_settings_for_the_computer_helper()}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            aria-label={m.desktop_settings_access_open_system()}
                            isDisabled={!bridge}
                            onPress={() => openSystemAccess(issue)}
                        >
                            {m.desktop_settings_copy_open()}
                        </Button>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            )}
        </SettingsLayout.Section>
    );
}
