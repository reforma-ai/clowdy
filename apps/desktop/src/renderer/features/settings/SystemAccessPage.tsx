import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import { useEffect, useState } from 'react';

import type { SystemAccessKind, SystemAccessStatus } from '../../../shared/bridge';

const accessLabels = {
    allowed: 'Allowed',
    denied: 'Denied',
    restricted: 'Restricted',
    'not-determined': 'Not requested',
    unknown: 'Unknown',
} as const;

function AccessTitle({ title, status = 'unknown' }: { title: string; status?: SystemAccessStatus['microphone'] }) {
    const tone =
        status === 'allowed' ? 'success' : status === 'denied' || status === 'restricted' ? 'danger' : 'neutral';

    return (
        <Box as="span" direction="row" align="center" gap="sm" wrap>
            <span>{title}</span>
            <Chip tone={tone} shape="pill">
                {accessLabels[status]}
            </Chip>
        </Box>
    );
}
const issues = {
    accessibility: 'The computer helper could not use Accessibility',
    screen: 'The computer helper could not use Screen Recording',
    window: 'An app window could not be read. Try again or use a screenshot',
    helper: 'The computer helper stopped or could not start. Try again',
    other: 'Computer control could not complete an action. Try again',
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
        return <SettingsLayout.Page description="System access information is available on macOS" />;
    }

    const open = (kind: SystemAccessKind) => {
        void bridge?.open(kind).catch(() => toast.error({ message: 'Couldn’t open System Settings' }));
    };
    return (
        <SettingsLayout.Page
            description={bridge ? 'Manage macOS access used by Clowdy' : 'Update the app to manage system access'}
        >
            <SettingsLayout.Section
                title="Computer control"
                description="The computer helper may have a different access state from Clowdy. Screen Recording status may not update until Clowdy restarts."
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title={<AccessTitle title="Accessibility" status={status?.accessibility} />}
                        description="Lets computer control interact with apps"
                    >
                        <Button size="sm" variant="ghost" isDisabled={!bridge} onPress={() => open('accessibility')}>
                            Open Accessibility settings
                        </Button>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={<AccessTitle title="Screen Recording" status={status?.screen} />}
                        description="Lets computer control capture screenshots"
                    >
                        <Button size="sm" variant="ghost" isDisabled={!bridge} onPress={() => open('screen')}>
                            Open Screen Recording settings
                        </Button>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {status?.computerIssue && (
                <SettingsLayout.Section
                    title="Most recent computer control issue"
                    description={issues[status.computerIssue]}
                >
                    {(status.computerIssue === 'accessibility' || status.computerIssue === 'screen') && (
                        <SettingsLayout.Card>
                            <SettingsLayout.Row
                                title="Check access"
                                description="Open macOS settings for the computer helper"
                            >
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    onPress={() => open(status.computerIssue === 'screen' ? 'screen' : 'accessibility')}
                                >
                                    Open system settings
                                </Button>
                            </SettingsLayout.Row>
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            )}
            <SettingsLayout.Section title="Other access">
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title={<AccessTitle title="Microphone" status={status?.microphone} />}
                        description="Lets voice dictation record audio on this computer"
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            isDisabled={!bridge || status?.microphone === undefined}
                            onPress={() => open('microphone')}
                        >
                            Open Microphone settings
                        </Button>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={<AccessTitle title="Notifications" />}
                        description="Allow system notifications for agent activity; test delivery in Notifications settings"
                    >
                        <Button size="sm" variant="ghost" isDisabled={!bridge} onPress={() => open('notifications')}>
                            Open notification settings
                        </Button>
                    </SettingsLayout.Row>
                    <SettingsLayout.Row
                        title={<AccessTitle title="Full Disk Access" />}
                        description="May be needed to import Safari data"
                    >
                        <Button size="sm" variant="ghost" isDisabled={!bridge} onPress={() => open('disk')}>
                            Open Full Disk Access settings
                        </Button>
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}
