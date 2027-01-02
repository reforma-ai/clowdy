import { Chip } from '@clowdy/components/Chip';
import { Text } from '@clowdy/components/Text';

import { AutomationReadiness, problemOf, readinessLabel, useAutomationReadiness } from '../../automationDevices';

import type { BackendConnection } from '../../../bridge/backends';
import type { Backends } from '../../backends/backendsStore';

interface DeviceProps {
    backends: Backends;
    connection: BackendConnection;
    teamId: string;
    machineId: string;
}

/** What the row already says by itself: who may use the device, and how it is connected. */
const SAID_BY_ROW = ['not_open', 'offline', 'remote_off'];

/** One device of the list: ready, or the first thing that is missing. */
export function DeviceReadinessSummary({ backends, connection, teamId, machineId }: DeviceProps) {
    const { device } = useAutomationReadiness(backends, connection, { teamId, machineId });
    if (!device) return null;
    const problem = problemOf(device.readiness);
    if (!problem)
        return (
            <Chip size="xs" tone="success">
                {readinessLabel(device.readiness)}
            </Chip>
        );
    if (SAID_BY_ROW.includes(problem.reason)) return null;
    return (
        <Text variant="sm" color={problem.answer === 'no' ? 'warning' : 'secondary'}>
            {problem.text}
        </Text>
    );
}

export function DeviceReadinessDetails({ backends, connection, teamId, machineId }: DeviceProps) {
    return <AutomationReadiness {...useAutomationReadiness(backends, connection, { teamId, machineId })} />;
}
