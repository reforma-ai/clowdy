import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { reaction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';

import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonAgentsState, daemonCommand, daemonRefreshAgents } from '../../../stores/daemonScope';
import { terminalsStoreOf } from '../../terminal/useTerminalsStore';
import { isSignInRunning, signInSite } from './providerView';
import { SignInWindow } from './SignInWindow';
import { useAgentCommands } from './useAgentCommands';

import type { Transport } from '../../../daemon/transport';

const SignInTerminal = lazy(() => import('./SignInTerminal'));

/** The start of each agent's sign-in that has not settled yet, with the cancel that follows a window closed meanwhile: a window opened after it waits for its end. */
const unsettled = new WeakMap<Transport, Map<string, Promise<void>>>();

function unsettledOf(transport: Transport) {
    let starts = unsettled.get(transport);
    if (!starts) unsettled.set(transport, (starts = new Map()));
    return starts;
}

/** A sign-in belongs to the caller's device, including when opened above a chat or Settings */
export function ProviderSignInDialog(props: { agentId: string; transport: Transport; onClose: () => void }) {
    return (
        <PlaceTransportProvider value={props.transport}>
            <ProviderSignIn {...props} />
        </PlaceTransportProvider>
    );
}

const ProviderSignIn = observer(function ProviderSignIn({
    agentId,
    transport,
    onClose,
}: {
    agentId: string;
    transport: Transport;
    onClose: () => void;
}) {
    const root = useRootStore();
    const commands = useAgentCommands(agentId);
    const agent = daemonAgentsState(root, transport).agents.find(item => item.id === agentId);
    const terminals = terminalsStoreOf(transport);
    const terminal = terminals.signIns.get(agentId);
    const session = agent?.signInSession;
    const commandOnly = agent && !agent.canSignIn && !agent.canSignInInTerminal;
    const starts = unsettledOf(transport);
    const startsOnOpen = () => !commandOnly && (starts.has(agentId) || (!isSignInRunning(session) && !terminal));
    const [starting, setStarting] = useState(startsOnOpen);
    const [error, setError] = useState<string>();
    const started = useRef(false);
    const cancelled = useRef(false);
    const inFlight = useRef<Promise<void> | undefined>(undefined);
    const onCloseRef = useRef(onClose);
    onCloseRef.current = onClose;
    const previousDone = useRef(session?.step === 'done' ? session.startedAt : undefined);

    const stop = async () => {
        const active = terminals.signIns.get(agentId);
        if (active) await terminals.close(active);
        else {
            await daemonCommand(root, transport, { type: 'agent.cancelSignIn', id: agentId });
            await daemonRefreshAgents(root, transport);
        }
    };

    const start = () => {
        if (!agent || inFlight.current) return;
        setStarting(true);
        setError(undefined);
        const earlier = starts.get(agentId);
        const run = async () => {
            try {
                await earlier;
                const current = daemonAgentsState(root, transport).agents.find(item => item.id === agentId);
                if (cancelled.current || isSignInRunning(current?.signInSession) || terminals.signIns.get(agentId))
                    return;
                if (agent.canSignIn) {
                    const result = await daemonCommand(root, transport, { type: 'agent.signIn', id: agentId });
                    if (!result.ok) setError(displayError(result.error));
                    await daemonRefreshAgents(root, transport);
                } else if (agent.canSignInInTerminal) {
                    await commands.signInInTerminal();
                    if (!terminals.signIns.get(agentId))
                        setError(terminals.error || m.desktop_settings_account_sign_in_failed());
                }
            } catch (failure) {
                setError(failure instanceof Error ? failure.message : String(failure));
            } finally {
                setStarting(false);
                inFlight.current = undefined;
                if (cancelled.current) await stop();
            }
        };
        const settled: Promise<void> = run()
            .catch(() => {})
            .finally(() => {
                if (starts.get(agentId) === settled) starts.delete(agentId);
            });
        inFlight.current = settled;
        starts.set(agentId, settled);
    };

    useEffect(() => {
        if (started.current || !agent) return;
        started.current = true;
        if (startsOnOpen()) start();
        else setStarting(false);
    }, [agent]);

    // Observe completion before a signed-out-only parent (a read-only notice or usage badge) disappears.
    useEffect(
        () =>
            reaction(
                () => {
                    const current = daemonAgentsState(root, transport).agents.find(item => item.id === agentId);
                    return { agent: current, session: current?.signInSession, account: current?.signIn?.account };
                },
                ({ agent: current }) => {
                    if (
                        cancelled.current ||
                        current?.signInSession?.step !== 'done' ||
                        current.signInSession.startedAt === previousDone.current
                    )
                        return;
                    previousDone.current = current.signInSession.startedAt;
                    const account = current.signIn?.account;
                    toast.success({
                        title: current.name,
                        message: m.desktop_sign_in_success({ name: account?.email || account?.name || current.name }),
                    });
                    onCloseRef.current();
                },
                { fireImmediately: true }
            ),
        [root, transport, agentId]
    );

    const cancel = () => {
        cancelled.current = true;
        if (!inFlight.current) {
            if (terminal) void terminals.close(terminal);
            else if (isSignInRunning(session))
                void daemonCommand(root, transport, { type: 'agent.cancelSignIn', id: agentId });
        }
        onClose();
    };

    if (terminal && agent)
        return (
            <Suspense
                fallback={
                    <SignInWindow
                        name={`provider-sign-in-${agentId}`}
                        title={m.desktop_sign_in_to_name({ name: agent.name })}
                        isOpen
                        starting
                        onCancel={cancel}
                        onRetry={start}
                    />
                }
            >
                <SignInTerminal
                    agent={agent}
                    session={terminal}
                    commands={commands}
                    onClose={onClose}
                    onRetry={() => {
                        setStarting(true);
                        void terminals.close(terminal).then(start);
                    }}
                    onSuccess={() => {
                        void terminals.close(terminal);
                        const current = daemonAgentsState(root, transport).agents.find(item => item.id === agentId);
                        // The program ends well when it is only quit, too: say so only once the account is there.
                        if (current?.signIn?.status === 'signed-in') {
                            const { account } = current.signIn;
                            toast.success({
                                title: agent.name,
                                message: m.desktop_sign_in_success({
                                    name: account?.email || account?.name || agent.name,
                                }),
                            });
                        }
                        onClose();
                    }}
                />
            </Suspense>
        );

    return (
        <SignInWindow
            name={`provider-sign-in-${agentId}`}
            title={m.desktop_sign_in_to_name({ name: agent?.name || agentId })}
            isOpen
            site={signInSite(agentId)}
            browserMayOpen={agentId === 'antigravity' || (agentId === 'codex' && !session?.code)}
            starting={starting || !agent || commands.pending.has('refresh')}
            session={session}
            command={commandOnly ? agent.login : undefined}
            error={error}
            onCancel={cancel}
            onRetry={start}
            onSubmitCode={async code => {
                const result = await daemonCommand(root, transport, {
                    type: 'agent.submitSignInCode',
                    id: agentId,
                    code,
                });
                if (!result.ok) throw new Error(displayError(result.error));
                await daemonRefreshAgents(root, transport);
            }}
            onDone={() =>
                void commands.refresh().then(() => {
                    const current = daemonAgentsState(root, transport).agents.find(item => item.id === agentId);
                    if (current?.signIn?.status === 'signed-in') {
                        const account = current.signIn.account;
                        toast.success({
                            title: current.name,
                            message: m.desktop_sign_in_success({
                                name: account?.email || account?.name || agent?.name || agentId,
                            }),
                        });
                        onClose();
                    } else setError(m.desktop_settings_account_sign_in_failed());
                })
            }
        />
    );
});
