import '@clowdy/styles/auth-layout';

import { animateAuthPresentation } from '@clowdy/components/AuthPresentation';
import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { Dialog, Modal } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useAppLocale } from '@clowdy/i18n/react';
import { Server } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';

import { type BackendSignInInput, CLOUD_BACKEND_CONNECTION_ID } from '../../bridge/backends';
import { ScreenLoader } from '../../shared/ScreenLoader';
import { useRootStore } from '../../stores';
import { reasonOf } from '../remote/remoteActions';
import { backendFieldProblems, normalizeBackendUrl } from './BackendDialog';
import { accountOf, type Backends } from './backendsStore';
import { connectionName, isConnected } from './backendsView';
import { SignInButton } from './CloudSignInHero';
import styles from './DesktopAuthGate.module.css';
import { SignInWaiting, signInServerName } from './SignInWaiting';
import { useSignInPending } from './useSignInPending';
import { changeWorkPlace } from './workPlace';

import type { BackendConnection } from '../../bridge/backends';

/** What stands in the way of the workspace: nothing when an account is signed in, also while its backend does not answer. */
export type AuthGate = 'loading' | 'failed' | 'signIn';

export function authGateOf(backends: Backends): AuthGate | undefined {
    if (!backends.available) return undefined;

    if (!backends.loaded) return backends.readFailed ? 'failed' : 'loading';

    if (backends.hasSignedInAccount) return undefined;

    // A saved credential of an account not known yet is being checked.
    return backends.connections.some(({ status }) => status === 'starting') ? 'loading' : 'signIn';
}

/** Opens the workspace of an app that signs in itself (`ownsSignIn`) after signing in or choosing to work locally. The web app has its own gate. */
export const DesktopAuthGate = observer(function DesktopAuthGate({ children }: { children: ReactNode }) {
    const root = useRootStore();
    const { backends } = root;
    const gate = backends && root.ownsSignIn && !root.isUsingLocalWorkspace ? authGateOf(backends) : undefined;
    const isClosed = gate === 'signIn' || gate === 'failed';
    const signedIn = root.ownsSignIn && backends?.hasSignedInAccount === true;
    const wasSignedIn = useRef(signedIn);

    useEffect(() => {
        const signedOut = wasSignedIn.current && !signedIn;
        wasSignedIn.current = signedIn;
        if (!isClosed && !signedOut) return;

        // What was open over the workspace belongs to the account that is gone.
        root.ui.closeSettings();
        for (const modal of [...Modal.opened].reverse()) modal.close(false);
    }, [isClosed, root, signedIn]);

    if (!backends || !gate) return children;

    if (gate === 'loading') return <ScreenLoader fullScreen />;

    const continueLocally = root.canContinueLocally
        ? () => {
              root.continueWithoutAccount();
              // Without an account there is only this computer. While it is off, it has to come back.
              if (root.cloudOnly && backends.bridge)
                  void changeWorkPlace(root, backends.bridge, 'all').catch(error =>
                      toast.error({ title: m.desktop_work_place_failed(), message: reasonOf(error) })
                  );
          }
        : undefined;
    return gate === 'failed' ? (
        <ReadingFailed onContinue={continueLocally} />
    ) : (
        <SignInPage backends={backends} onContinue={continueLocally} />
    );
});

function AuthPage({
    title,
    caption,
    children,
    corner,
}: {
    title: string;
    caption: string;
    children: ReactNode;
    corner?: ReactNode;
}) {
    useAppLocale();

    const canvas = useRef<HTMLCanvasElement>(null);

    useLayoutEffect(() => (canvas.current ? animateAuthPresentation(canvas.current) : undefined), []);

    return (
        <main className={cn('auth-page', styles.page)} data-auth-gate>
            <div className="auth-column">
                <div className="auth-brand">
                    <span className="auth-brand-icon" aria-hidden="true" />
                    <Text variant="heading-3">Clowdy</Text>
                </div>
                <div className="auth-body">
                    <header>
                        <h1 className="auth-heading">{title}</h1>
                        <div className="auth-caption">{caption}</div>
                    </header>
                    {children}
                </div>
            </div>
            <div className="auth-presentation" aria-hidden="true">
                <canvas ref={canvas} className="auth-pattern" />
            </div>
            {corner && <div className={styles.server}>{corner}</div>}
        </main>
    );
}

function ContinueWithoutAccount({ disabled, onContinue }: { disabled?: boolean; onContinue: () => void }) {
    const descriptionId = useId();
    return (
        <>
            <div className="auth-divider">{m.desktop_connections_gate_or()}</div>
            <div className={styles.actions}>
                <Button
                    aria-describedby={descriptionId}
                    variant="bordered"
                    color="secondary"
                    size="lg"
                    fullWidth
                    isDisabled={disabled}
                    onPress={onContinue}
                >
                    {m.desktop_connections_gate_continue_locally()}
                </Button>
                <Text id={descriptionId} className={styles.limits} variant="sm" color="secondary">
                    {m.desktop_connections_gate_local_limits()}
                </Text>
            </div>
        </>
    );
}

function ReadingFailed({ onContinue }: { onContinue?: () => void }) {
    return (
        <AuthPage title={m.desktop_connections_gate_title()} caption={m.desktop_connections_gate_reading_failed()}>
            <Button size="lg" color="contrast" fullWidth onPress={() => location.reload()}>
                {m.common_retry()}
            </Button>
            {onContinue && <ContinueWithoutAccount onContinue={onContinue} />}
        </AuthPage>
    );
}

/** The connection the page signs in to: explicit selection, active/recent custom server, else Clowdy Cloud. */
function signInTarget({ connections }: Backends, preferredId: string | null): BackendConnection | undefined {
    if (preferredId) {
        const preferred = connections.find(connection => connection.id === preferredId && !connection.ssh);
        if (preferred) return preferred;
    }

    return (
        connections.find(
            connection =>
                connection.id !== CLOUD_BACKEND_CONNECTION_ID &&
                !connection.ssh &&
                (isConnected(connection) || accountOf(connection) !== undefined)
        ) ??
        [...connections]
            .reverse()
            .find(connection => connection.id !== CLOUD_BACKEND_CONNECTION_ID && !connection.ssh) ??
        connections.find(connection => connection.id === CLOUD_BACKEND_CONNECTION_ID)
    );
}

const SignInPage = observer(function SignInPage({
    backends,
    onContinue,
}: {
    backends: Backends;
    /** Absent where there is no work without an account. */
    onContinue?: () => void;
}) {
    const { bridge } = backends;
    const [preferredId, setPreferredId] = useState<string | null>(null);
    const target = signInTarget(backends, preferredId);
    const cloud = backends.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
    const isCloud = target === cloud;
    const pending = useSignInPending(bridge);
    const [isStarting, setIsStarting] = useState(false);
    const [failure, setFailure] = useState<unknown>();
    const [isServerOpen, setIsServerOpen] = useState(false);
    const isCancelled = useRef(false);
    const signingIn = isStarting || pending !== null;
    /** The browser waits for a press here, so what to press comes before Cancel. */
    const codeFirst = pending?.authorizeUrl !== undefined;
    const waiting = pending && !pending.loopback && (
        <SignInWaiting
            code={pending.verificationCode}
            authorizeUrl={pending.authorizeUrl}
            serverName={signInServerName(backends.connections, pending)}
        />
    );

    const signIn = async (input: BackendSignInInput) => {
        if (!bridge || signingIn) return;

        isCancelled.current = false;
        setIsStarting(true);
        setFailure(undefined);

        try {
            const connection = await bridge.signIn(input);
            setPreferredId(connection.id);

            if (!isConnected(connection) && !accountOf(connection))
                setFailure(connection.detail ?? m.desktop_connections_can_t_reach_the_backend());
        } catch (error) {
            if (!isCancelled.current) setFailure(error);
        } finally {
            setIsStarting(false);
        }
    };

    const cancel = () => {
        isCancelled.current = true;
        void bridge?.cancelSignIn().catch(setFailure);
    };

    /** Switch the primary action back to Clowdy Cloud without revoking any signed-out custom server. */
    const useCloud = () => {
        setIsServerOpen(false);
        setFailure(undefined);
        setPreferredId(CLOUD_BACKEND_CONNECTION_ID);
    };

    const useServer = (url: string) => {
        setIsServerOpen(false);
        const existing = backends.connections.find(
            connection => !connection.ssh && normalizeBackendUrl(connection.url) === url
        );
        if (existing) setPreferredId(existing.id);
        void signIn(existing ? { connectionId: existing.id } : { url, name: new URL(url).host });
    };

    return (
        <AuthPage
            title={m.desktop_connections_gate_title()}
            caption={m.desktop_connections_gate_caption()}
            corner={
                <>
                    <Button
                        variant="ghost"
                        color="secondary"
                        size="sm"
                        iconOnly
                        className={styles.serverTrigger}
                        aria-label={m.desktop_connections_gate_server()}
                        aria-haspopup="dialog"
                        aria-expanded={isServerOpen}
                        tooltip={m.desktop_connections_gate_server()}
                        isDisabled={signingIn}
                        onPress={() => setIsServerOpen(true)}
                    >
                        <Server />
                    </Button>
                    <Dialog
                        name="auth-server"
                        class={styles.serverDialog}
                        width={400}
                        isOpen={isServerOpen}
                        onOpenChange={setIsServerOpen}
                        shadow
                        clickOut
                        closeOnEscape
                        closeButton
                        handle={false}
                    >
                        <ServerForm
                            initialUrl={isCloud ? '' : (target?.url ?? '')}
                            onSubmit={useServer}
                            onUseCloud={isCloud || !cloud ? undefined : () => void useCloud()}
                        />
                    </Dialog>
                </>
            }
        >
            <div className={styles.actions}>
                {codeFirst && waiting}
                <SignInButton
                    signingIn={signingIn}
                    verificationCode={pending?.verificationCode}
                    loopback={pending?.loopback}
                    disabled={!target}
                    label={
                        isCloud || !target
                            ? m.desktop_connections_sign_in_with_browser()
                            : m.desktop_connections_sign_in_to_v0({ v0: connectionName(target) })
                    }
                    size="lg"
                    fullWidth
                    onSignIn={() => target && void signIn({ connectionId: target.id })}
                    onCancelSignIn={cancel}
                />
                {!codeFirst && waiting}
                {failure !== undefined && !signingIn && (
                    <Text variant="sm" color="danger" role="alert">
                        {reasonOf(failure)}
                    </Text>
                )}
            </div>
            {onContinue && <ContinueWithoutAccount disabled={signingIn} onContinue={onContinue} />}
        </AuthPage>
    );
});

function ServerForm({
    initialUrl,
    onSubmit,
    onUseCloud,
}: {
    initialUrl: string;
    onSubmit: (url: string) => void;
    onUseCloud?: () => void;
}) {
    const hintId = useId();
    const errorId = useId();
    const [url, setUrl] = useState(initialUrl);
    const [problem, setProblem] = useState<string>();

    const submit = () => {
        const address = normalizeBackendUrl(url);
        const found =
            backendFieldProblems({ url, token: '' }, false).url ??
            (URL.canParse(address) ? undefined : m.desktop_connections_enter_an_address_such_as_https_server_example());

        setProblem(found);

        if (!found) onSubmit(address);
    };

    const describedBy = problem ? `${hintId} ${errorId}` : hintId;

    return (
        <DialogLayout
            className={styles.serverForm}
            title={m.desktop_connections_server_url()}
            description={
                <span id={hintId} className={styles.serverDescription}>
                    {m.desktop_connections_gate_server_hint()}
                </span>
            }
            onSubmit={submit}
            actions={
                <>
                    <Button type="submit" color="contrast" fullWidth>
                        {m.desktop_connections_sign_in()}
                    </Button>
                    {onUseCloud && (
                        <Button variant="ghost" color="secondary" fullWidth onPress={onUseCloud}>
                            {m.desktop_connections_connect_to_clowdy_cloud()}
                        </Button>
                    )}
                </>
            }
        >
            <div className={styles.serverField}>
                <Input
                    type="url"
                    aria-label={m.desktop_connections_server_url()}
                    aria-describedby={describedBy}
                    placeholder="https://server.example:8443"
                    value={url}
                    isInvalid={problem !== undefined}
                    autoFocus
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={next => {
                        setUrl(next);
                        setProblem(undefined);
                    }}
                />
                {problem && (
                    <Text id={errorId} variant="sm" color="danger" role="alert">
                        {problem}
                    </Text>
                )}
            </div>
        </DialogLayout>
    );
}
