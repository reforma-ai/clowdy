import { useCallback, useEffect, useRef, useState } from 'react';

import type { AutomationDevice } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from '../backends/backendsStore';

export interface AutomationReadinessState {
    device?: AutomationDevice;
    isChecking: boolean;
    hasFailed: boolean;
    check: () => void;
}

/** Asks Cloud whether one device of an Organization is ready for automations, and for a Space of it when one is named. `folder`: only the folder the work is in counts, empty for the first one. Only an admin gets an answer. */
export function useAutomationReadiness(
    backends: Backends,
    connection: BackendConnection | undefined,
    { teamId, machineId, spaceId, folder }: { teamId: string; machineId: string; spaceId?: string; folder?: string }
): AutomationReadinessState {
    const connectionId = connection?.id;
    const [device, setDevice] = useState<AutomationDevice>();
    const [isChecking, setChecking] = useState(true);
    const [hasFailed, setFailed] = useState(false);
    const generation = useRef(0);

    const check = useCallback(() => {
        const current = ++generation.current;
        if (!connectionId) return;
        const query = new URLSearchParams({
            machineId,
            ...(spaceId && { spaceId }),
            ...(folder !== undefined && { folder }),
        });
        setChecking(true);
        setFailed(false);
        backends
            .request<{ devices: AutomationDevice[] }>(
                connectionId,
                'GET',
                `/v1/organizations/${encodeURIComponent(teamId)}/automation-devices?${query}`
            )
            .then(
                ({ devices }) => {
                    if (current !== generation.current) return;
                    setDevice(devices[0]);
                    setFailed(!devices[0]);
                    setChecking(false);
                },
                () => {
                    if (current !== generation.current) return;
                    setFailed(true);
                    setChecking(false);
                }
            );
    }, [backends, connectionId, teamId, machineId, spaceId, folder]);

    useEffect(() => {
        setDevice(undefined);
        check();
        return () => {
            ++generation.current;
        };
    }, [check]);

    return { device, isChecking, hasFailed, check };
}
