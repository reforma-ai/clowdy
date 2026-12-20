import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { CopyButton, copyWithFeedback, useCopyFeedback } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { Badge } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, AttentionCircle } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { lazy, Suspense, useState } from 'react';

import { messageWithPart } from '../../../shared/messageWithPart';
import { useTerminalsStore } from '../../terminal/useTerminalsStore';
import styles from './Account.module.css';
import { InlineCode } from './InlineCode';
import { accountLine, isSignInRunning } from './providerView';

import type { AgentInfo, AgentSignInSession } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { useAgentCommands } from './useAgentCommands';

// The terminal is drawn by xterm, which the Providers page has no use for until a sign-in opens one.
const SignInTerminal = lazy(() => import('./SignInTerminal'));

const TONE_COLOR = { default: undefined, muted: 'secondary', warning: 'warning' } as const;

export interface AccountProps {
    agent: AgentInfo;
    commands: ReturnType<typeof useAgentCommands>;
}

/** The link the vendor's program printed, copied for another browser. The label says when it is done. */
function CopyLinkButton({ url }: { url: string }) {
    const { copied, markCopied } = useCopyFeedback();

    return (
        <Button variant="inline" color="secondary" onPress={() => copyWithFeedback(url, markCopied)}>
            {copied ? m.common_copied() : m.desktop_settings_account_copy_link()}
        </Button>
    );
}

/**
 * The box for the code a sign-in waits for (`AgentSignInSession.pasteCode`: the page shows a code, and the program reads it from its standard input, which a server needs
 * because its browser is on another machine). What is pasted is a secret: it is sent as it is submitted and the box is emptied at once, so nothing keeps it, and it is never
 * shown again, not even in a refusal.
 */
function PasteCodeBox({
    pasteCode,
    commands,
}: {
    pasteCode: NonNullable<NonNullable<AgentInfo['signInSession']>['pasteCode']>;
    commands: ReturnType<typeof useAgentCommands>;
}) {
    const [code, setCode] = useState('');
    const pending = commands.pending.has('submitCode');
    const submit = () => {
        const text = code.trim();

        if (!text || pending) return;

        setCode('');
        void commands.submitSignInCode(text);
    };

    return (
        <div className={styles.pasteRow}>
            <Input
                type="text"
                size="sm"
                aria-label={m.desktop_settings_account_paste({ hint: pasteCode.hint })}
                placeholder={m.desktop_settings_account_paste({ hint: pasteCode.hint })}
                value={code}
                onChange={setCode}
                onSubmit={submit}
                isDisabled={pending}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
            />
            <Button
                variant="filled"
                color="contrast"
                size="sm"
                isDisabled={!code.trim()}
                isPending={pending}
                onPress={submit}
            >
                {m.desktop_settings_account_submit_code()}
            </Button>
        </div>
    );
}

/** What `PasteCodeBox` prints once a code has been sent: waiting notice and any reply from the program. */
function PasteCodeStatus({
    agentName,
    pasteCode,
}: {
    agentName: string;
    pasteCode: NonNullable<NonNullable<AgentInfo['signInSession']>['pasteCode']>;
}) {
    return (
        <div role="status">
            <Text variant="sm" color="secondary">
                {m.desktop_settings_account_wait_code({ name: agentName })}
            </Text>
            {/* What the program said about it, in its words: it goes on waiting when it does not like the code. */}
            {pasteCode.reply && (
                <Text variant="sm" color="warning">
                    {pasteCode.reply}
                </Text>
            )}
        </div>
    );
}

export interface SignInPlateProps {
    session: AgentSignInSession & { step: 'starting' | 'waiting' };
    /** The box for a code the person pastes back, when the sign-in waits for one (`session.pasteCode`). */
    paste?: ReactNode;
    /** Status shown full-width below the main row (for example after a pasted code was sent). */
    footer?: ReactNode;
    className?: string;
}

/**
 * A sign-in the daemon runs, as a plate under the card's first row: heading with the browser link inline (`https:` opens the page, another kind copies
 * the link), what happens then, and on the right any one-time code to copy or box for a code to paste back. A provider's card and the GitHub card draw the same one.
 */
export function SignInPlate({ session, paste, footer, className }: SignInPlateProps) {
    const { url, code, pasteCode } = session;
    const starting = session.step === 'starting';

    return (
        <div className={cn(styles.panel, className)}>
            <div className={styles.panelText} role="status">
                <div className={styles.panelHeading}>
                    <Text variant="sm" weight="medium">
                        {starting
                            ? m.desktop_settings_account_starting()
                            : m.desktop_settings_account_continue_browser()}
                    </Text>
                    {url && (
                        <Text as="span" variant="sm" color="secondary" className={styles.panelLink}>
                            (
                            {url.startsWith('https://') ? (
                                <Button
                                    variant="inline"
                                    color="secondary"
                                    className={styles.openPage}
                                    href={url}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    <ArrowUpRight aria-hidden />
                                    {m.desktop_settings_account_open_page()}
                                </Button>
                            ) : (
                                <CopyLinkButton url={url} />
                            )}
                            )
                        </Text>
                    )}
                </div>
                {!starting && (
                    <Text variant="sm" color="secondary">
                        {pasteCode
                            ? m.desktop_settings_account_sign_in_paste()
                            : m.desktop_settings_account_sign_in_auto()}
                    </Text>
                )}
            </div>
            {(code || paste) && (
                <div className={styles.panelControls}>
                    {code && (
                        <div className={styles.code}>
                            <Text variant="sm" color="secondary">
                                {m.desktop_settings_account_enter_code()}
                            </Text>
                            <CopyButton
                                value={code}
                                variant="bordered"
                                size="sm"
                                tooltip={m.desktop_settings_account_copy_code()}
                            >
                                {code}
                            </CopyButton>
                        </div>
                    )}
                    {paste}
                </div>
            )}
            {footer && <div className={styles.panelFooter}>{footer}</div>}
        </div>
    );
}

/** The sign-in of an agent that the daemon runs, as a plate under the card's first row. Nothing when no sign-in runs. */
export function SignInPanel({ agent, commands, className }: AccountProps & { className?: string }) {
    const session = agent.signInSession;

    if (!isSignInRunning(session)) return null;

    return (
        <SignInPlate
            session={session}
            paste={session.pasteCode && <PasteCodeBox pasteCode={session.pasteCode} commands={commands} />}
            footer={session.pasteCode?.sent && <PasteCodeStatus agentName={agent.name} pasteCode={session.pasteCode} />}
            className={className}
        />
    );
}

/** Who is signed in to the agent and their plan, on one line. */
export function AccountLine({ agent }: { agent: AgentInfo }) {
    const line = accountLine(agent);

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

/** Distinct diagnostics and sign-in failures appear separately from the account line. */
export function AccountNotice({ agent, className }: { agent: AgentInfo; className?: string }) {
    const line = accountLine(agent);
    const detail = line.detail
        ?.replace(/^.*? is not installed:\s*(.)/i, (_, first: string) => first.toUpperCase())
        .replace(/^.*?did not say who is signed in in time$/i, m.desktop_settings_account_sign_in_timeout())
        .replace(/^.*?did not say who is signed in:\s*(.)/i, (_, first: string) => first.toUpperCase())
        .trim();
    const failure =
        agent.signInSession?.step === 'failed'
            ? (agent.signInSession.message ?? m.desktop_settings_account_sign_in_failed())
            : undefined;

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
            {failure && (
                <Alert color="danger" className={className}>
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription>{failure}</AlertDescription>
                </Alert>
            )}
        </>
    );
}

/**
 * The terminal of the agent's sign-in on the selected host, in a dialog while there is one: the daemon typed the login command and ran it, so the person
 * stays on this page, and the card reads the sign-in again when the command ends. Closing it is the person's.
 */
export function SignInTerminalPanel({ agent, commands }: AccountProps) {
    const session = useTerminalsStore().signIns.get(agent.id);

    if (!session) return null;

    return (
        <Suspense fallback={null}>
            <SignInTerminal agent={agent} session={session} commands={commands} />
        </Suspense>
    );
}

/**
 * The button at the end of the card's first row: Sign in (or Sign in again); Sign in in terminal when the login is one only a terminal runs; or the vendor's command when the daemon
 * can do neither. Nothing while a sign-in runs or its terminal is open, and nothing for a program that is missing or a provider that is off, which have nobody
 * to sign in.
 */
export function SignInAction({ agent, commands }: AccountProps) {
    const terminals = useTerminalsStore();
    const signedIn = agent.signIn?.status === 'signed-in';

    if (agent.status !== 'ready' || !agent.enabled || isSignInRunning(agent.signInSession)) return null;

    if (!agent.canSignIn && agent.canSignInInTerminal) {
        if (terminals.signIns.get(agent.id)?.isRunning) return null;

        return (
            <Tooltip content={m.desktop_settings_account_terminal_desc()}>
                <Button
                    variant={signedIn ? 'bordered' : 'filled'}
                    color={signedIn ? 'secondary' : 'contrast'}
                    size="sm"
                    isPending={commands.pending.has('signInTerminal')}
                    onPress={() => void commands.signInInTerminal()}
                >
                    {m.desktop_settings_account_terminal_sign_in()}
                </Button>
            </Tooltip>
        );
    }

    if (!agent.canSignIn) {
        return agent.login ? (
            <Text variant="xs" color="secondary">
                {messageWithPart(
                    command => m.desktop_settings_account_run_terminal({ command }),
                    <Text as="code" variant="code">
                        {agent.login}
                    </Text>
                )}
            </Text>
        ) : null;
    }

    return (
        <Button
            variant={signedIn ? 'bordered' : 'filled'}
            color={signedIn ? 'secondary' : 'contrast'}
            size="sm"
            isPending={commands.pending.has('signIn')}
            onPress={() => void commands.signIn()}
        >
            {signedIn ? m.desktop_settings_account_sign_in_again() : m.desktop_settings_account_sign_in()}
        </Button>
    );
}
