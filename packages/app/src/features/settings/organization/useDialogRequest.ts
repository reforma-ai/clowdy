import { useModalContext } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useRef, useState } from 'react';

import type { WebAuthBridge } from '../../../bridge/webAuth';

/** Runs the request of a dialog, one at a time. The dialog stays open while it runs, and says why it failed; one that has no session any more closes, and a toast says the request did not go through. */
export function useDialogRequest(webAuth: WebAuthBridge) {
    const { modal } = useModalContext();
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const running = useRef(false);

    const run = async (action: () => Promise<void>): Promise<void> => {
        if (running.current) return;
        running.current = true;
        setPending(true);
        setError('');
        modal.setDismissable(false);
        try {
            await action();
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) {
                webAuth.onAccountChange();
                toast.error({ message: m.web_couldn_t_complete_this_request() });
                modal.cancel();
                return;
            }
            setError(cause instanceof Error ? cause.message : m.web_couldn_t_complete_this_request());
        } finally {
            running.current = false;
            setPending(false);
            modal.setDismissable(true);
        }
    };

    return { pending, error, run };
}
