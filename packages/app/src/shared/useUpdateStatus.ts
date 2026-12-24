import { useEffect, useState } from 'react';

import type { UpdateStatus } from '../bridge/bridge';

/** Undefined while reading the desktop, null when unavailable, otherwise the current update status. */
export function useUpdateStatus(): UpdateStatus | null | undefined {
    const [status, setStatus] = useState<UpdateStatus | null>();

    useEffect(() => {
        const desktop = window.desktop;
        if (!desktop?.getUpdateStatus) {
            setStatus(null);
            return;
        }

        let current = true;
        let pushed = false;
        const stop = desktop.onUpdateStatus?.(next => {
            pushed = true;
            if (current) setStatus(next);
        });
        desktop.getUpdateStatus().then(
            answer => current && !pushed && setStatus(answer),
            () => current && !pushed && setStatus(null)
        );

        return () => {
            current = false;
            stop?.();
        };
    }, []);

    return status;
}
