import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { backends } from '../backends/backendsStore';
import { openEnrolledWorkspace } from './enrolledActions';
import { reasonOf } from './remoteActions';
import { remoteEnvironments } from './remoteStore';
import { statusView, thisComputerName } from './remoteView';

/** Enrolled identity and recovery controls, with no SSH host or installation flow. */
export function EnrolledSelection({ compact = false, onOpen }: { compact?: boolean; onOpen?: () => void }) {
    const [retrying, setRetrying] = useState(false);
    const { enrolled, environmentName, status, bridge } = remoteEnvironments;
    if (!enrolled) return null;
    const label =
        status.state === 'failed'
            ? 'Unavailable'
            : status.state === 'needs-trust'
              ? 'Unavailable'
              : statusView(status).label;
    const description =
        status.state === 'failed' ? status.message : status.state === 'reconnecting' ? status.reason : label;
    if (compact)
        return (
            <Button variant="filling" size="sm" onPress={onOpen} aria-label={`Working on ${environmentName}: ${label}`}>
                <Text truncate>{environmentName}</Text>
                <Text color="secondary">{label}</Text>
            </Button>
        );
    return (
        <SettingsLayout.Card>
            <SettingsLayout.Row
                title={environmentName ?? 'Enrolled machine'}
                description={`Selected enrolled workspace: ${description}`}
            />
            <SettingsLayout.Block>
                <Text variant="sm" role="status">
                    {status.state === 'failed'
                        ? 'Workspace unavailable; check machine connectivity and your access'
                        : 'Working on the selected enrolled machine'}
                </Text>
                {bridge?.connectEnrolled && status.state === 'failed' && (
                    <Button
                        variant="bordered"
                        isDisabled={retrying}
                        onPress={() => {
                            const connection = backends.connectionOf(enrolled.connectionId);
                            if (
                                !connection ||
                                connection.backendId !== enrolled.backendId ||
                                connection.user?.id !== enrolled.userId
                            ) {
                                toast.error({ message: 'Backend account changed; reopen machine settings' });
                                return;
                            }
                            setRetrying(true);
                            void openEnrolledWorkspace(backends, connection, enrolled.machineId)
                                .catch(error => toast.error({ message: reasonOf(error) }))
                                .finally(() => setRetrying(false));
                        }}
                    >
                        Retry workspace
                    </Button>
                )}
                {bridge && (
                    <Button
                        variant="bordered"
                        onPress={() =>
                            void bridge.disconnect().catch(error => toast.error({ message: reasonOf(error) }))
                        }
                    >
                        {`Use ${thisComputerName()}`}
                    </Button>
                )}
                {onOpen && (
                    <Button variant="bordered" onPress={onOpen}>
                        Open machines
                    </Button>
                )}
            </SettingsLayout.Block>
        </SettingsLayout.Card>
    );
}
