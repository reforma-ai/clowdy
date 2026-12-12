import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { reasonOf } from '../remote/remoteActions';

import type { ReactNode } from 'react';
import type { BackendsBridge } from '../../../shared/backends';

/** Opens a page of the backend's web administration in the browser. Bordered, so it reads as a button among the row's text. */
export function ManageAdministration({
    bridge,
    connectionId,
    scope,
    label,
    iconRight,
    rounded = false,
    disabled = false,
    disabledReason,
}: {
    bridge: BackendsBridge;
    connectionId: string;
    scope?: { organizationId: string; spaceId?: string };
    label: string;
    iconRight?: ReactNode;
    rounded?: boolean;
    disabled?: boolean;
    /** Why the action is unavailable, shown while it is disabled. */
    disabledReason?: string;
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
            variant="bordered"
            color="secondary"
            size="sm"
            rounded={rounded}
            isDisabled={disabled}
            disabledReason={disabled ? disabledReason : undefined}
            isPending={pending}
            onPress={() => void open()}
        >
            {label}
            {iconRight}
        </Button>
    );
}
