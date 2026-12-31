import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { RowActionButton } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, Plus, Trash } from '@clowdy/icons/14';
import { gitLabHostOf } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { daemonGitLab, useTargetTransport } from '../../../stores/daemonScope';
import { GitHubToolLoadingCard, ToolCard } from '../github/ToolCard';
import { OperationDialog } from '../providers/OperationDialog';
import { isSignInRunning } from '../providers/providerView';
import { SignInWindow } from '../providers/SignInWindow';
import { ReadFailed } from '../ReadFailed';
import styles from './GitLabSection.module.css';
import { gitLabHostLine, gitLabHostName, isGitLabHostSignedIn } from './gitLabView';
import { useGitLabCommands } from './useGitLabCommands';

import type { GitLabHost, GitLabSetup } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { GitLabCommands } from './useGitLabCommands';

/**
 * The GitLab CLI (`glab`), which holds every GitLab login, and the GitLab hosts. With `host` (a repository that needs access) only that host is listed, and Add host is offered with its name
 * while it is not a GitLab host yet. The cards read the setup when they open, when the window gets the focus back and when the daemon says it changed.
 */
export const GitLabCards = observer(function GitLabCards({ host }: { host?: string }) {
    const root = useRootStore();
    const gitlab = daemonGitLab(root, useTargetTransport());
    const commands = useGitLabCommands();
    const { setup, status, error } = gitlab;
    const hosts = setup?.hosts.filter(entry => host === undefined || entry.host === host) ?? [];

    useEffect(() => {
        const read = () => void gitlab.refresh();

        read();
        window.addEventListener('focus', read);

        return () => window.removeEventListener('focus', read);
    }, [gitlab]);

    return (
        <>
            {status === 'failed' && (
                <ReadFailed
                    message={m.desktop_gitlab_could_not_be_checked_error({ error })}
                    onRetry={() => void gitlab.refresh()}
                />
            )}
            {!setup && status !== 'failed' && <GitHubToolLoadingCard tool={{ id: 'glab', name: 'GitLab CLI' }} />}
            {setup && (
                <>
                    <ToolCard
                        tool={setup.glab}
                        line={
                            setup.glab.installed
                                ? { text: m.desktop_settings_dictation_installed(), tone: 'muted' }
                                : { text: m.desktop_connections_not_installed(), tone: 'warning' }
                        }
                        commands={commands}
                        watch={{
                            id: 'gitlab:glab',
                            source: () => ({
                                subject: gitlab.setup?.glab,
                                ready: gitlab.status === 'ready' && !!gitlab.setup,
                            }),
                        }}
                        rows={
                            setup.glab.installed &&
                            hosts.map(entry => (
                                <GitLabHostRow key={entry.host} setup={setup} host={entry} commands={commands} />
                            ))
                        }
                    />
                    {setup.glab.installed && (host === undefined || hosts.length === 0) && (
                        <SettingsLayout.ListActions>
                            <Button
                                color="contrast"
                                size="sm"
                                isDisabled={commands.pending.has('addHost')}
                                onPress={() =>
                                    openFormDialog({
                                        width: 440,
                                        component: <AddHostForm addHost={commands.addHost} host={host} />,
                                    })
                                }
                            >
                                <Plus aria-hidden="true" /> {m.desktop_gitlab_add_host()}
                            </Button>
                        </SettingsLayout.ListActions>
                    )}
                </>
            )}
        </>
    );
});

/**
 * Settings > Source control > GitLab. GitLab.com is always a host; a self-managed server is one only once its hostname is added here or `glab` is signed in to it, so Clowdy never guesses a host
 * or sends it a credential. Each host signs in on its own: GitLab.com with a one-time code, a self-managed host with `glab auth login` in a terminal the user answers.
 */
export function GitLabSection() {
    return (
        <SettingsLayout.Section title="GitLab" searchId="source-control.gitlab">
            <GitLabCards />
        </SettingsLayout.Section>
    );
}

/** One host: its name and who `glab` is signed in as there, Sign in or Sign in again, Remove for a host the user added, and the sign-in that runs for it. */
function GitLabHostRow({ setup, host, commands }: { setup: GitLabSetup; host: GitLabHost; commands: GitLabCommands }) {
    const line = gitLabHostLine(host);
    const signedIn = isGitLabHostSignedIn(host);
    const session = setup.signInSession?.host === host.host ? setup.signInSession : undefined;
    const terminal = setup.terminalSignIn?.host === host.host ? setup.terminalSignIn.maintenance : undefined;
    const running = isSignInRunning(session) || terminal?.state === 'running';
    const name = gitLabHostName(host.host);
    const [open, setOpen] = useState(false);
    const [starting, setStarting] = useState(false);
    const startRequest = useRef<Promise<boolean> | undefined>(undefined);
    const [failure, setFailure] = useState<string>();
    const start = async () => {
        if (host.signInMethod === 'device') setOpen(true);
        setStarting(true);
        setFailure(undefined);
        startRequest.current = commands.signIn(host.host);
        if (!(await startRequest.current)) setFailure(m.desktop_settings_git_sign_in_failed());
        setStarting(false);
    };
    useEffect(() => {
        if (open && !starting && session?.step === 'done') {
            setOpen(false);
            toast.success({
                message: host.signIn?.login
                    ? m.desktop_sign_in_success({ name: host.signIn.login })
                    : m.desktop_signed_in(),
            });
        }
    }, [open, starting, session?.step, host.signIn?.login]);
    const signIn = !running && (
        <Button
            variant={signedIn ? 'bordered' : 'filled'}
            color={signedIn ? 'secondary' : 'contrast'}
            size="sm"
            isPending={commands.pending.has(`signIn:${host.host}`)}
            onPress={() => void start()}
        >
            {signedIn ? m.desktop_settings_account_sign_in_again() : m.desktop_settings_account_sign_in()}
        </Button>
    );

    return (
        <SettingsLayout.Row
            aria-label={name}
            title={
                <Text as="span" variant="sm" wrap="anywhere">
                    {name}
                </Text>
            }
            description={
                <>
                    {isSignInRunning(session) && !signedIn ? undefined : line.tone === 'warning' ? (
                        <Text as="span" variant="sm" color="warning">
                            {line.text}
                        </Text>
                    ) : (
                        line.text
                    )}
                    {line.detail && (
                        <Text as="span" variant="xs" color="secondary" wrap="anywhere" className={styles.hostDetail}>
                            {line.detail}
                        </Text>
                    )}
                </>
            }
            footer={
                <>
                    {terminal && <TerminalSignIn host={host} terminal={terminal} commands={commands} />}
                    <SignInWindow
                        name={`gitlab-sign-in-${host.host}`}
                        title={m.desktop_sign_in_to_name({ name })}
                        site="GitLab"
                        isOpen={open}
                        session={session}
                        starting={starting}
                        error={commands.signInError || failure}
                        onRetry={() => void start()}
                        onCancel={() => {
                            setOpen(false);
                            if (isSignInRunning(session) || starting)
                                void (async () => {
                                    await startRequest.current;
                                    await commands.cancelSignIn();
                                })();
                        }}
                    />
                </>
            }
        >
            {!host.builtIn && (
                <SettingsLayout.RowActions>
                    <RowActionButton
                        icon={<Trash aria-hidden="true" />}
                        label={m.desktop_remove_named_action({ name: name })}
                        color="danger"
                        size="sm"
                        isDisabled={running}
                        isPending={commands.pending.has(`remove:${host.host}`)}
                        onPress={() => void commands.removeHost(host.host)}
                    />
                </SettingsLayout.RowActions>
            )}
            {isSignInRunning(session) && (
                <Button variant="filled" size="sm" onPress={() => setOpen(true)}>
                    {m.desktop_sign_in_continue()}
                </Button>
            )}
            {signedIn ? signIn && <SettingsLayout.RowActions>{signIn}</SettingsLayout.RowActions> : signIn}
        </SettingsLayout.Row>
    );
}

function SignInFailed({ message, action }: { message: string; action?: ReactNode }) {
    return (
        <Alert color="danger">
            <AlertIcon>
                <AttentionCircle />
            </AlertIcon>
            <AlertDescription>{message}</AlertDescription>
            {action && <AlertAction>{action}</AlertAction>}
        </Alert>
    );
}

function CancelSignIn({ commands }: { commands: GitLabCommands }) {
    return (
        <Button
            variant="bordered"
            size="sm"
            isPending={commands.pending.has('cancelSignIn')}
            onPress={() => void commands.cancelSignIn()}
        >
            {m.common_cancel()}
        </Button>
    );
}

/**
 * A sign-in to a self-managed host, which runs `glab auth login` in a terminal the user answers (a token or a browser, as glab asks): while it runs, a line that opens that terminal; when it failed,
 * the program's words with its output. One that ended well shows as the row's signed-in line.
 */
function TerminalSignIn({
    host,
    terminal,
    commands,
}: {
    host: GitLabHost;
    terminal: NonNullable<GitLabSetup['terminalSignIn']>['maintenance'];
    commands: GitLabCommands;
}) {
    const [open, setOpen] = useState(terminal.state === 'running');
    const previousState = useRef(terminal.state);
    useEffect(() => {
        if (terminal.state === 'running' && previousState.current !== 'running') setOpen(true);
        if (terminal.state === 'done' && previousState.current === 'running') {
            setOpen(false);
            toast.success({
                message: host.signIn?.login
                    ? m.desktop_sign_in_success({ name: host.signIn.login })
                    : m.desktop_signed_in(),
            });
        }
        previousState.current = terminal.state;
    }, [terminal.state, host.signIn?.login]);
    const hasOutput = !!(terminal.terminal || terminal.log);
    const dialog = (
        <OperationDialog
            name="gitlab-sign-in"
            title={m.desktop_sign_in_to_name({ name: gitLabHostName(host.host) })}
            running={terminal.state === 'running'}
            isOpen={open}
            onOpenChange={value => {
                setOpen(value);
                if (!value && terminal.state === 'running') void commands.cancelSignIn();
            }}
            maintenance={terminal}
            instruction={m.desktop_gitlab_answer_in_terminal()}
            onRetry={() => {
                setOpen(true);
                void commands.signIn(host.host);
            }}
        />
    );

    if (terminal.state === 'failed') {
        return (
            <>
                <SignInFailed
                    message={terminal.message}
                    action={
                        hasOutput && (
                            <Button variant="bordered" size="sm" onPress={() => setOpen(true)}>
                                {m.desktop_workspace_show_output()}
                            </Button>
                        )
                    }
                />
                {dialog}
            </>
        );
    }

    if (terminal.state !== 'running') return dialog;

    return (
        <div className={styles.terminal} role="status">
            <Text variant="xs" color="secondary">
                {m.desktop_gitlab_answer_in_terminal()}
            </Text>
            <div className={styles.terminalActions}>
                <Button variant="bordered" size="sm" onPress={() => setOpen(true)}>
                    {m.desktop_open_terminal()}
                </Button>
                <CancelSignIn commands={commands} />
            </div>
            {dialog}
        </div>
    );
}

function AddHostForm({ addHost, host: suggested = '' }: Pick<GitLabCommands, 'addHost'> & { host?: string }) {
    const { modal } = useModalContext();
    const [text, setText] = useState(suggested);
    const [problem, setProblem] = useState<string>();
    const [adding, setAdding] = useState(false);
    const submitting = useRef(false);

    async function add() {
        if (submitting.current) return;

        const host = gitLabHostOf(text);
        if (!host) {
            setProblem(m.desktop_settings_gitlab_invalid_hostname());
            return;
        }

        submitting.current = true;
        setAdding(true);
        setProblem(undefined);
        modal.setDismissable(false);
        const refusal = await addHost(host).finally(() => modal.setDismissable(true));

        if (refusal) {
            setProblem(refusal);
            setAdding(false);
            submitting.current = false;
        } else {
            modal.cancel();
        }
    }

    return (
        <DialogLayout
            title={m.desktop_settings_extra_add_gitlab_host()}
            description={m.desktop_settings_extra_add_the_hostname_of_your_gitlab_server_or_paste_its_address()}
            onSubmit={() => void add()}
            actions={
                <Button type="submit" color="contrast" isDisabled={text.trim() === ''} isPending={adding}>
                    {m.desktop_gitlab_add_host()}
                </Button>
            }
        >
            <FormField layout="vertical" isInvalid={Boolean(problem)}>
                <FormField.Label>{m.desktop_settings_extra_gitlab_hostname()}</FormField.Label>
                <Input
                    type="text"
                    variant="bordered"
                    aria-label={m.desktop_settings_extra_gitlab_hostname()}
                    placeholder="gitlab.example.com"
                    isDisabled={adding}
                    value={text}
                    onChange={value => {
                        setText(value);
                        setProblem(undefined);
                    }}
                    onSubmit={() => void add()}
                    autoFocus
                />
                <FormField.Error>{problem}</FormField.Error>
            </FormField>
        </DialogLayout>
    );
}
