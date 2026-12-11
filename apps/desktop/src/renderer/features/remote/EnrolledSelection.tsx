import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';

import { reasonOf } from './remoteActions';
import { remoteEnvironments } from './remoteStore';
import { statusView, thisComputerName } from './remoteView';

/** Enrolled identity and recovery controls, with no SSH host or installation flow. */
export function EnrolledSelection({ compact = false, onOpen }: { compact?: boolean; onOpen?: () => void }) {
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
