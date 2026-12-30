import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useCallback, useEffect, useRef, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonAgentsState, daemonCommand, daemonRefreshAgents, useTargetTransport } from '../../../stores/daemonScope';
import { terminalsStoreOf } from '../../terminal/useTerminalsStore';

import type { ContextLimit } from '@clowdy/protocol';
import type { CommandInput, Transport } from '../../../daemon/transport';
import type { RootStore } from '../../../stores';

/** How often the agents are fetched while a read that was asked for is on its way, and when the wait is given up. */
const READ_POLL_MS = 1_500;
const READ_GIVE_UP_MS = 30_000;

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * The daemon answers `agents.refresh` before it has read, so the new numbers are not in the answer. Fetches the agents every 1.5 s
 * until `lastRead()` (the time of the last read, which every read moves, a failed one too) is no longer `before`, `isActive()` says
 * the caller is gone, or 30 s have passed.
 */
export async function waitForRead(
    root: RootStore,
    lastRead: () => number | undefined,
    before: number | undefined,
    isActive: () => boolean,
    transport: Transport
): Promise<void> {
    const giveUpAt = Date.now() + READ_GIVE_UP_MS;

    while (isActive() && lastRead() === before && Date.now() < giveUpAt) {
        await wait(READ_POLL_MS);
        await daemonRefreshAgents(root, transport);
    }
}

/**
 * The commands a provider card sends for one agent. Each reports a refusal as a toast, and is `pending` from the press until
 * the agents were fetched again, so a switch never jumps back to its old value before the new one arrives.
 */
export function useAgentCommands(agentId: string) {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
    const isMounted = useRef(true);
    const transportRef = useRef(transport);
    transportRef.current = transport;

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    useEffect(() => {
        setPending(new Set());
    }, [transport]);

    /** Sends `input`; `settle` runs after the agents were fetched and keeps the key pending until it ends. */
    const send = useCallback(
        async (key: string, input: CommandInput, settle?: () => Promise<void>): Promise<boolean> => {
            setPending(keys => new Set(keys).add(key));

            const result = await daemonCommand(root, transport, input);

            if (root.disposed) return false;
            if (result.ok) {
                await daemonRefreshAgents(root, transport);
                if (root.disposed) return false;
                await settle?.();
            } else toast.error({ message: displayError(result.error) });

            if (isMounted.current && transportRef.current === transport) {
                setPending(keys => {
                    const rest = new Set(keys);

                    rest.delete(key);

                    return rest;
                });
            }

            return result.ok;
        },
        [root, transport]
    );

    return {
        pending,
        setEnabled: (enabled: boolean) => send('enabled', { type: 'agent.update', id: agentId, enabled }),
        setSetting: (settingId: string, value: boolean) =>
            send(`setting:${settingId}`, { type: 'agent.update', id: agentId, settings: { [settingId]: value } }),
        setContextLimit: (contextLimit: ContextLimit) =>
            send('contextLimit', { type: 'agent.update', id: agentId, contextLimit }),
        /** `null` goes back to looking for the program. */
        setPath: (path: string | null) => send('path', { type: 'agent.update', id: agentId, path }),
        /** Replaces the variables saved for the agent. */
        setEnv: (env: Record<string, string>) => send('env', { type: 'agent.update', id: agentId, env }),
        signIn: () => send('signIn', { type: 'agent.signIn', id: agentId }),
        /**
         * Hands the sign-in's program the code the person pasted. A secret: it goes into the command and nowhere else, and the caller clears its box as it sends. The daemon's answer
         * is the agent's id only; a refusal is a toast in the daemon's words, which never quote the code.
         */
        submitSignInCode: (code: string) => send('submitCode', { type: 'agent.submitSignInCode', id: agentId, code }),
        /** Opens the terminal of the agent's sign-in on the selected host, with its command typed and run; the card shows it. */
        signInInTerminal: async (): Promise<void> => {
            const store = terminalsStoreOf(transport);

            setPending(keys => new Set(keys).add('signInTerminal'));

            const session = await store.startSignIn(agentId);

            if (!session)
                toast.error({
                    title: m.desktop_workspace_couldn_t_start_a_terminal(),
                    message: store.error || undefined,
                });

            setPending(keys => {
                const rest = new Set(keys);

                rest.delete('signInTerminal');

                return rest;
            });
        },
        rescan: () => send('rescan', { type: 'agents.refresh' }),
        /** Refreshes the daemon's provider inventory and returns the updated agent snapshot when the check succeeds. */
        rescanAgent: async () => {
            const activeTransport = transport;
            const ok = await send('rescanMissing', { type: 'agents.refresh' });
            if (!ok || !isMounted.current || root.disposed || transportRef.current !== activeTransport) {
                return undefined;
            }
            return {
                agent: daemonAgentsState(root, activeTransport).agents.find(agent => agent.id === agentId),
            };
        },
        maintain: (action: 'install' | 'update', mode?: 'global') =>
            send(`maintain:${action}`, { type: 'agent.maintain', id: agentId, action, ...(mode && { mode }) }),
        /**
         * The daemon reads in the background and answers at once, so the new numbers are not in the answer. The button spins
         * until the agent's last read (`signIn.checkedAt`, which every read moves, a failed one too) is a newer one.
         */
        refresh: () => {
            const lastRead = () =>
                daemonAgentsState(root, transport).agents.find(agent => agent.id === agentId)?.signIn?.checkedAt;
            const before = lastRead();

            return send('refresh', { type: 'agents.refresh' }, () =>
                waitForRead(root, lastRead, before, () => isMounted.current, transport)
            );
        },
    };
}
