import { toast } from '@clowdy/components/Toast';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { daemonGitHub, useTargetTransport } from '../../../stores/daemonScope';
import {
    acceptOperation,
    currentOperation,
    dropOperation,
    operationWatch,
    showOperation,
} from '../providers/operationWatch';

import type { GitHubToolId } from '@clowdy/protocol';

/**
 * The commands the GitHub cards send. Each reports a refusal as a toast, and is `pending` from the press until the setup was read again, so a button never jumps back before the
 * new state arrives. `install` answers whether the daemon took the command.
 */
export function useGitHubCommands() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const github = daemonGitHub(root, transport);
    const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
    const isMounted = useRef(true);
    const [signInError, setSignInError] = useState<string>();

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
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
            await github.refresh();

            if (isMounted.current) {
                setPending(keys => {
                    const rest = new Set(keys);

                    rest.delete(key);

                    return rest;
                });
            }

            return ok;
        },
        [github]
    );

    return {
        pending,
        signInError,
        install: (tool: GitHubToolId) => send(`install:${tool}`, () => github.install(tool)),
        async installGitOnly() {
            const git = github.setup?.git;
            const id = 'github:git';
            if (!git || currentOperation(root, id, transport)) return;
            const subject = { id, name: git.name };
            const watch = operationWatch(root, subject, 'install', transport);
            showOperation(watch, subject, false);
            if (await send('install:git', () => github.install('git'))) {
                acceptOperation(
                    root,
                    id,
                    watch,
                    () => ({
                        subject: github.setup?.git,
                        ready: github.status === 'ready',
                    }),
                    transport
                );
            } else {
                dropOperation(root, id, watch, transport);
            }
        },
        signIn: () => send('signIn', () => github.signIn()),
        cancelSignIn: () => send('cancelSignIn', () => github.cancelSignIn()),
        /** Reads the programs and the login again. */
        check: () => send('check'),
    };
}

export type GitHubCommands = ReturnType<typeof useGitHubCommands>;
