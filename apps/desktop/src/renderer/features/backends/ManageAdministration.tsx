import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { reasonOf } from '../remote/remoteActions';

import type { BackendsBridge } from '../../../shared/backends';

export function ManageAdministration({
    bridge,
    connectionId,
    scope,
    label,
    disabled = false,
}: {
    bridge: BackendsBridge;
    connectionId: string;
    scope?: { organizationId: string; spaceId?: string };
    label: string;
    disabled?: boolean;
}) {
    const [pending, setPending] = useState(false);
    async function open() {
        setPending(true);
        try {
            await bridge.openAdministration(connectionId, scope);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setPending(false);
        }
    }
    return (
        <Button
            variant="filling"
            color="secondary"
            size="sm"
            isDisabled={disabled}
            isPending={pending}
            onPress={() => void open()}
        >
            {label}
        </Button>
    );
}
