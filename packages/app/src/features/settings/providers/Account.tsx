import { Alert, AlertDescription } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Badge } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { useTargetTransport } from '../../../stores/daemonScope';
import { useTerminalsStore } from '../../terminal/useTerminalsStore';
import styles from './Account.module.css';
import { InlineCode } from './InlineCode';
import { ProviderSignInDialog } from './ProviderSignInDialog';
import { accountLine, isSignInRunning } from './providerView';

import type { AgentInfo } from '@clowdy/protocol';

const TONE_COLOR = { default: undefined, muted: 'secondary', warning: 'warning' } as const;

/** Who is signed in to the agent and their plan, on one line. */
export function AccountLine({ agent }: { agent: AgentInfo }) {
    const line = accountLine(agent);

    // A sign-in that runs says more than that nobody is signed in.
    if (isSignInRunning(agent.signInSession) && agent.signIn?.status !== 'signed-in') return null;

    return (
        <div className={styles.who}>
            <Text variant="sm" color={TONE_COLOR[line.tone]} truncate title={line.text}>
                {line.text}
            </Text>
            {line.plan && (
                <Badge size="xs" color="secondary" textValue={line.plan} className={styles.plan}>
                    {line.plan}
                </Badge>
            )}
        </div>
    );
}

/** Distinct account diagnostics appear separately from the account line */
export function AccountNotice({ agent, className }: { agent: AgentInfo; className?: string }) {
    const line = accountLine(agent);
    const detail = line.detail
        ?.replace(/^.*? is not installed:\s*(.)/i, (_, first: string) => first.toUpperCase())
        .replace(/^.*?did not say who is signed in in time$/i, m.desktop_settings_account_sign_in_timeout())
        .replace(/^.*?did not say who is signed in:\s*(.)/i, (_, first: string) => first.toUpperCase())
        .trim();
    return (
        <>
            {detail &&
                (agent.status !== 'missing' || !!agent.overrides?.path) &&
                !(agent.id === 'hermes' && detail.startsWith('Provider:')) &&
                detail.toLowerCase() !== line.text.toLowerCase() && (
                    <Alert color="secondary" role="note" className={className}>
                        <AlertDescription>
                            <InlineCode text={detail} />
                        </AlertDescription>
                    </Alert>
                )}
        </>
    );
}

export type SignInControlKind = 'button' | 'terminal' | 'command';

export function signInControlKind(agent: AgentInfo): SignInControlKind | undefined {
    if (agent.status !== 'ready' || !agent.enabled) return undefined;
    if (agent.canSignIn) return 'button';
    if (agent.canSignInInTerminal) return 'terminal';
    return agent.login ? 'command' : undefined;
}

/** The compact card action opens the same sign-in window, including an already running session */
export const SignInAction = observer(function SignInAction({ agent }: { agent: AgentInfo }) {
    const transport = useTargetTransport();
    const terminals = useTerminalsStore();
    const [open, setOpen] = useState(false);
    const signedIn = agent.signIn?.status === 'signed-in';
    const running = isSignInRunning(agent.signInSession) || Boolean(terminals.signIns.get(agent.id));
    if (!signInControlKind(agent)) return null;
    return (
        <>
            <Button
                variant={signedIn || running ? 'bordered' : 'filled'}
                color={signedIn || running ? 'secondary' : 'contrast'}
                size="sm"
                onPress={() => setOpen(true)}
            >
                {running
                    ? m.desktop_settings_account_waiting()
                    : signedIn
                      ? m.desktop_settings_account_sign_in_again()
                      : m.desktop_settings_account_sign_in()}
            </Button>
            {open && <ProviderSignInDialog agentId={agent.id} transport={transport} onClose={() => setOpen(false)} />}
        </>
    );
});
