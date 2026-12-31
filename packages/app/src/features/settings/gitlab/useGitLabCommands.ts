import { toast } from '@clowdy/components/Toast';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { daemonGitLab, useTargetTransport } from '../../../stores/daemonScope';

/**
 * The commands of the GitLab block, as `useGitHubCommands` sends GitHub's: each reports a refusal as a toast and is `pending` from the press until the setup was read again. Adding a host is the
 * exception: its refusal is the daemon's words under the field, so `addHost` answers them instead of a toast.
 */
export function useGitLabCommands() {
    const root = useRootStore();
    const gitlab = daemonGitLab(root, useTargetTransport());
    const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
    const isMounted = useRef(true);
    const [signInError, setSignInError] = useState<string>();

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    const settle = useCallback((key: string) => {
        if (!isMounted.current) return;

        setPending(keys => {
            const rest = new Set(keys);

            rest.delete(key);

            return rest;
        });
    }, []);

    const send = useCallback(
        async (key: string, command?: () => Promise<void>): Promise<boolean> => {
            setPending(keys => new Set(keys).add(key));
            if (key.startsWith('signIn')) setSignInError(undefined);

            let ok = true;

            try {
                await command?.();
            } catch (error) {
                ok = false;
                if (key.startsWith('signIn')) setSignInError(error instanceof Error ? error.message : String(error));
                toast.error({ message: error instanceof Error ? error.message : String(error) });
            }

            // Also after a refusal: the state it answers for (a sign-in that already runs) is the one to show.
            await gitlab.refresh();
            settle(key);

            return ok;
        },
        [gitlab, settle]
    );

    return {
        pending,
        signInError,
        install: (_tool: 'glab') => send('install:glab', () => gitlab.install()),
        signIn: (host: string) => send(`signIn:${host}`, () => gitlab.signIn(host)),
        cancelSignIn: () => send('cancelSignIn', () => gitlab.cancelSignIn()),
        removeHost: (host: string) => send(`remove:${host}`, () => gitlab.removeHost(host)),
        /** Adds a self-managed host: nothing when the daemon took it, else its reason. */
        async addHost(host: string): Promise<string | undefined> {
            setPending(keys => new Set(keys).add('addHost'));

            try {
                await gitlab.addHost(host);

                return undefined;
            } catch (error) {
                return error instanceof Error ? error.message : String(error);
            } finally {
                settle('addHost');
            }
        },
        /** Reads `glab` and the logins again. */
        check: () => send('check'),
    };
}

export type GitLabCommands = ReturnType<typeof useGitLabCommands>;
