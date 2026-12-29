import { Button } from '@clowdy/components/Button';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { LinkButton } from '../../shared/LinkButton';
import { reasonOf } from '../remote/remoteActions';

import type { BackendsBridge } from '../../bridge/backends';

/** Opens a page of the backend's web administration: in the browser, or in Settings when the app itself is the web one. */
export function ManageAdministration({
    bridge,
    connectionId,
    label,
    inApp = false,
    rounded = false,
    disabled = false,
    disabledReason,
}: {
    bridge: BackendsBridge;
    connectionId: string;
    label: string;
    inApp?: boolean;
    rounded?: boolean;
    disabled?: boolean;
    /** Why the action is unavailable, shown while it is disabled. */
    disabledReason?: string;
}) {
    const [pending, setPending] = useState(false);
    async function open() {
        setPending(true);
        try {
            await bridge.openAdministration(connectionId);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setPending(false);
        }
    }
    const Action = inApp ? Button : LinkButton;

    return (
        <Action
            size="sm"
            rounded={rounded}
            isDisabled={disabled}
            disabledReason={disabled ? disabledReason : undefined}
            isPending={pending}
            onPress={() => void open()}
        >
            {label}
        </Action>
    );
}
