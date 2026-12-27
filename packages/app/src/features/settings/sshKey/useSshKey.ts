import { toast } from '@clowdy/components/Toast';
import { errorMessage } from '@clowdy/lib';
import { useCallback, useEffect, useRef, useState } from 'react';

import { isUnknownRequest, TransportError } from '../../../daemon/transport';

import type { SshKeySetup, SshKeyType } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

/** The SSH key of the machine behind `transport`. `isOutdated`: its daemon is from before keys were shown. */
export function useSshKey(transport: Transport, type?: SshKeyType) {
    const [setup, setSetup] = useState<SshKeySetup>();
    const [failure, setFailure] = useState<unknown>();
    const [isCreating, setCreating] = useState(false);
    // The newest request wins: a slow read never puts back what a create has changed.
    const latest = useRef(0);
    // No read starts while a key is made: it would answer that there is none, and win.
    const creating = useRef(false);

    const run = useCallback(async (ask: () => Promise<SshKeySetup>, onFailure: (error: unknown) => void) => {
        const request = ++latest.current;
        try {
            const answer = await ask();
            if (request !== latest.current) return;
            setSetup(answer);
            setFailure(undefined);
        } catch (error) {
            if (request === latest.current) onFailure(error);
        }
    }, []);

    const refresh = useCallback(() => {
        if (!creating.current) void run(() => transport.getSshKey(type), setFailure);
    }, [run, transport, type]);

    useEffect(() => {
        setSetup(undefined);
        setFailure(undefined);
        setCreating(false);
        creating.current = false;
        refresh();
        window.addEventListener('focus', refresh);

        return () => {
            latest.current++;
            window.removeEventListener('focus', refresh);
        };
    }, [refresh]);

    const create = async () => {
        setCreating(true);
        creating.current = true;
        const request = latest.current + 1;
        await run(
            () => transport.createSshKey(type),
            error => toast.error({ message: errorMessage(error) })
        );
        // Another device was chosen meanwhile, and its key may be on its way.
        if (request !== latest.current) return;
        creating.current = false;
        setCreating(false);
    };

    return {
        setup,
        // A read that fails later leaves the key that was read.
        error: failure !== undefined && !setup ? errorMessage(failure) : undefined,
        // A daemon asked with no relay in between has no such page.
        isOutdated:
            !setup && (isUnknownRequest(failure) || (failure instanceof TransportError && failure.status === 404)),
        isCreating,
        create: () => void create(),
        refresh,
    };
}
