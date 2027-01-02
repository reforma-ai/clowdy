import { toast } from '@clowdy/components/Toast';
import { errorMessage } from '@clowdy/lib';
import { useCallback, useEffect, useRef, useState } from 'react';

import { isUnknownRequest, TransportError } from '../../../daemon/transport';

import type { SshKeySetup, SshKeyType, SshPublicKey } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

/** The SSH key of the machine behind `transport`. `isOutdated`: its daemon is from before keys were shown. */
export function useSshKey(transport: Transport, type?: SshKeyType) {
    const [setup, setSetup] = useState<SshKeySetup>();
    const [failure, setFailure] = useState<unknown>();
    const [isCreating, setCreating] = useState(false);
    // The newest request wins: a slow read never puts back what a write has changed.
    const latest = useRef(0);
    const writing = useRef(false);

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
        if (!writing.current) void run(() => transport.getSshKey(type), setFailure);
    }, [run, transport, type]);

    useEffect(() => {
        setSetup(undefined);
        setFailure(undefined);
        setCreating(false);
        writing.current = false;
        refresh();
        window.addEventListener('focus', refresh);

        return () => {
            latest.current++;
            window.removeEventListener('focus', refresh);
        };
    }, [refresh]);

    const create = async () => {
        setCreating(true);
        writing.current = true;
        const request = latest.current + 1;
        await run(
            () => transport.createSshKey(type),
            error => toast.error({ message: errorMessage(error) })
        );
        // Another device was chosen meanwhile, and its key may be on its way.
        if (request !== latest.current) return;
        writing.current = false;
        setCreating(false);
    };

    const rotate = async ({ path, publicKey }: SshPublicKey) => {
        writing.current = true;
        const request = ++latest.current;
        try {
            const answer = await transport.rotateSshKey({ type, path, publicKey });
            if (request === latest.current) {
                setSetup(answer);
                setFailure(undefined);
            }
        } catch (error) {
            // The key may already have changed if the reply was lost or another client rotated it.
            if (request === latest.current) {
                writing.current = false;
                refresh();
            }
            throw error;
        } finally {
            if (request === latest.current) writing.current = false;
        }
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
        rotate,
        refresh,
    };
}
