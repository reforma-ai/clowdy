import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { CopyButton, copyWithFeedback, useCopyFeedback } from '@clowdy/components/CopyButton';
import { Input } from '@clowdy/components/Input';
import { Spinner } from '@clowdy/components/Spinner';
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
import { accountLine, isSignInRunning, signInSite } from './providerView';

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
        <Button variant="bordered" size="sm" onPress={() => copyWithFeedback(url, markCopied)}>
            {copied ? m.common_copied() : m.desktop_settings_account_copy_link()}
        </Button>
    );
}

/**
 * The box for the code a sign-in waits for (`AgentSignInSession.pasteCode`: the page shows a code, and the program reads it from its standard input, which a server needs
 * because its browser is on another machine). What is pasted is a secret: it is sent as it is submitted and the box is emptied at once, so nothing keeps it, and it is never
 * shown again, not even in a refusal. The button beside it opens the page (`open`) until there is something to submit, so the row has one main button at a time. Both take one
 * slot as wide as the wider of them, so the box does not move under the person as they paste.
 */
function PasteCodeBox({
    open,
    pasteCode,
    commands,
}: {
    open: ReactNode;
    pasteCode: NonNullable<NonNullable<AgentInfo['signInSession']>['pasteCode']>;
    commands: ReturnType<typeof useAgentCommands>;
}) {
    const [code, setCode] = useState('');
    const pending = commands.pending.has('submitCode');
    const submitting = pending || code.trim() !== '';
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
            <div className={styles.pasteAction}>
                <div inert={submitting}>{open}</div>
                <div inert={!submitting}>
                    <Button variant="filled" color="contrast" size="sm" isPending={pending} onPress={submit}>
                        {m.desktop_settings_account_submit_code()}
                    </Button>
                </div>
            </div>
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

/** The sign-in that runs, at the end of a card's first row in place of its Sign in button. Nothing when none runs. */
export function SignInStatus({ session }: { session: Pick<AgentSignInSession, 'step' | 'finishing'> | undefined }) {
    if (!isSignInRunning(session)) return null;

    return (
        <span className={styles.status} role="status">
            <Spinner size="xs" aria-hidden="true" />
            <Text as="span" variant="sm" color="secondary">
                {session.finishing
                    ? m.desktop_settings_account_finishing()
                    : session.step === 'starting'
                      ? m.desktop_settings_account_starting()
                      : m.desktop_settings_account_waiting()}
            </Text>
        </span>
    );
}

export interface SignInPlateProps {
    session: Pick<AgentSignInSession, 'url' | 'code' | 'pasteCode' | 'finishing'> & { step: 'starting' | 'waiting' };
    /** The name of the site the sign-in opens (`GitHub`), for its text and button. Absent: they say "page". */
    site?: string;
    /** The box for a code the person pastes back, when the sign-in waits for one (`session.pasteCode`). It places the button that opens the page. */
    paste?: (open: ReactNode) => ReactNode;
    /** Status shown full-width below the main row (for example after a pasted code was sent). */
    footer?: ReactNode;
    /** The line above, which parts it from the card's first row. Off where it stands on its own. */
    divided?: boolean;
    /** For a narrow card: the code takes a row of its own, and the page's button shares the next one with `action`. */
    compact?: boolean;
    /** A button after the page's one (Cancel), where no row above has a place for it. */
    action?: ReactNode;
    className?: string;
}

/**
 * What a sign-in the daemon runs waits for, under a line below the card's first row: what to do and what happens then, and at the end the one-time code to copy or the box for a code to
 * paste back, with the button that copies the code and opens the page (`https:` only, another kind of link is copied). Nothing before the program has said what to do, nor once it has signed the person in: `SignInStatus` says that it starts or finishes.
 * A provider's card, the GitHub card, the GitHub App and a GitLab host draw the same one.
 */
export function SignInPlate({
    session,
    site,
    paste,
    footer,
    divided = true,
    compact = false,
    action,
    className,
}: SignInPlateProps) {
    const { url, code, pasteCode } = session;

    if (session.step === 'starting' || session.finishing) return null;

    const open =
        url &&
        (url.startsWith('https://') ? (
            <Button
                variant="filled"
                color="contrast"
                size="sm"
                href={url}
                target="_blank"
                rel="noreferrer"
                onPress={() => {
                    if (code) copyWithFeedback(code, () => {});
                }}
            >
                <ArrowUpRight aria-hidden />
                {site ? m.desktop_open_name({ name: site }) : m.desktop_settings_account_open_page()}
            </Button>
        ) : (
            <CopyLinkButton url={url} />
        ));

    return (
        <div className={cn(styles.panel, divided && styles.divided, compact && styles.compact, className)}>
            <div className={styles.panelText} role="status">
                <Text variant="sm" weight="medium">
                    {!code
                        ? m.desktop_settings_account_continue_browser()
                        : site
                          ? m.desktop_settings_account_enter_code_on({ site })
                          : m.desktop_settings_account_enter_code()}
                </Text>
                <Text variant={compact ? 'xs' : 'sm'} color="secondary">
                    {pasteCode ? m.desktop_settings_account_sign_in_paste() : m.desktop_settings_account_sign_in_auto()}
                </Text>
            </div>
            <div className={styles.panelControls}>
                {code && (
                    <CopyButton
                        value={code}
                        variant="bordered"
                        size="sm"
                        tooltip={m.desktop_settings_account_copy_code()}
                        contentClassName={styles.code}
                    >
                        <span className={styles.codeText}>{code}</span>
                    </CopyButton>
                )}
                {paste ? paste(open) : open}
                {action}
            </div>
            {footer && <div className={styles.panelFooter}>{footer}</div>}
        </div>
    );
}

/** The sign-in of an agent that the daemon runs, as a plate under the card's first row. Nothing when no sign-in runs. */
export function SignInPanel({ agent, commands, className }: AccountProps & { className?: string }) {
    const session = agent.signInSession;

    if (!isSignInRunning(session)) return null;

    const { pasteCode } = session;

    return (
        <SignInPlate
            session={session}
            site={signInSite(agent.id)}
            paste={pasteCode && (open => <PasteCodeBox open={open} pasteCode={pasteCode} commands={commands} />)}
            footer={pasteCode?.sent && <PasteCodeStatus agentName={agent.name} pasteCode={pasteCode} />}
            className={className}
        />
    );
}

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

export type SignInControlKind = 'button' | 'terminal' | 'command';

/** Which sign-in control the provider card shows on its first row, or `undefined` when none applies. */
export function signInControlKind(agent: AgentInfo, terminalRunning = false): SignInControlKind | undefined {
    if (agent.status !== 'ready' || !agent.enabled || isSignInRunning(agent.signInSession)) return undefined;

    if (!agent.canSignIn && agent.canSignInInTerminal) {
        return terminalRunning ? undefined : 'terminal';
    }

    if (!agent.canSignIn) {
        return agent.login ? 'command' : undefined;
    }

    return 'button';
}

/**
 * The button at the end of the card's first row: Sign in (or Sign in again); Sign in in terminal when the login is one only a terminal runs; or the vendor's command when the daemon
 * can do neither. Nothing while a sign-in runs or its terminal is open, and nothing for a program that is missing or a provider that is off, which have nobody
 * to sign in.
 */
export function SignInAction({ agent, commands }: AccountProps) {
    const terminals = useTerminalsStore();
    const signedIn = agent.signIn?.status === 'signed-in';
    const kind = signInControlKind(agent, Boolean(terminals.signIns.get(agent.id)?.isRunning));

    if (!kind) return null;

    if (kind === 'terminal') {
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

    if (kind === 'command') {
        return (
            <Text variant="xs" color="secondary">
                {messageWithPart(
                    command => m.desktop_settings_account_run_terminal({ command }),
                    <Text as="code" variant="code">
                        {agent.login}
                    </Text>
                )}
            </Text>
        );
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
