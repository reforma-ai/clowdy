import { useEffect, useState } from 'react';

import type { BackendSignInPending, BackendsBridge } from '../../../shared/backends';

/** The sign-in waiting for the browser, with the code to type there; null when none waits. */
export function useSignInPending(bridge: BackendsBridge | undefined): BackendSignInPending | null {
    const [pending, setPending] = useState<BackendSignInPending | null>(null);

    useEffect(() => {
        if (!bridge) {
            setPending(null);
            return;
        }
        let live = true;
        const stop = bridge.onSignInChange(next => setPending(next));

        void bridge
            .pendingSignIn()
            .then(current => {
                if (live) setPending(current);
            })
            .catch(() => undefined);

        return () => {
            live = false;
            stop();
        };
    }, [bridge]);

    return pending;
}
