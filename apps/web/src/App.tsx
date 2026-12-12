import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { AuthCard, AuthField, authStyles, AuthButton as Button } from './AuthCard';
import { Administration } from './administration/Administration';
import { UserAvatar } from './administration/UserAvatar';
import { AuthError, auth, readEntry, type Session, takeDesktopPort } from './auth';
import { EmailAuth, type EmailFlow } from './EmailAuth';
import { InvitationAccept } from './InvitationAccept';
import { administrationTarget } from './navigation';
import { Router } from './Router';
import { Signup } from './Signup';
import { SocialButtons, socialErrorMessage } from './SocialAuth';

import type { BackendAuthCapabilities, BackendBrowserDirectory, BackendProfileAvatar } from '@clowdy/protocol';

/** Chrome compiles `pattern` with the `v` flag, where a bare `-` at the end of a class is a syntax error: escape it. */
export const LOGIN_PATTERN = '[a-zA-Z0-9._\\-]+';

// Capture once outside React: StrictMode must not consume the fragment twice.
const entry = readEntry(window.location, window.history);
if (entry.desktop && entry.desktop.port === undefined) {
    const restored = takeDesktopPort(entry.desktop.id, entry.desktop.state);
    if (restored !== undefined) {
        entry.desktop = { ...entry.desktop, port: restored };
        const query = new URLSearchParams(window.location.search);
        query.set('port', String(restored));
        window.history.replaceState(null, '', `${window.location.pathname}?${query}${window.location.hash}`);
    }
}
// Restore only validated local page paths before BrowserRouter reads its initial location.
if (entry.social || entry.socialLinked || entry.socialError) {
    const saved = window.sessionStorage.getItem('clowdy-auth-return');
    window.sessionStorage.removeItem('clowdy-auth-return');
    const target = saved ? administrationTarget(saved) : null;
    const fallback = entry.socialLinked || entry.social ? '/account' : '/login';
    window.history.replaceState(null, '', `${target ?? fallback}${window.location.search}`);
}

export function App() {
    return <Router />;
}

export function AppContent() {
    const location = useLocation();
    const route = location.pathname;
    const routerNavigate = useNavigate();
    const returnPage = useRef(administrationTarget(location.pathname, location.search) ?? '/organizations');
    function forgetDesktopRequest() {
        const query = new URLSearchParams(location.search);
        query.delete('desktop');
        query.delete('state');
        query.delete('port');
        // Keep the completed consent result visible; the query cleanup is not a page change.
        void routerNavigate({ pathname: location.pathname, search: query.size ? `?${query}` : '' }, { replace: true });
    }
    function navigate(path: string, replace = false) {
        void routerNavigate(path + (desktop ? location.search : ''), { replace });
    }
    const previousLocation = useRef(location.pathname);
    useEffect(() => {
        if (previousLocation.current === location.pathname) return;
        const wasAccount = previousLocation.current === '/account';
        previousLocation.current = location.pathname;
        if (wasAccount && (location.pathname === '/organizations' || location.pathname.startsWith('/o/'))) return;
        setEmailFlow(null);
        setFinished(null);
        setError('');
        setPassword('');
    }, [location.pathname]);
    const [capabilities, setCapabilities] = useState<BackendAuthCapabilities | null>(null);
    const [entryFlow, setEmailFlow] = useState<EmailFlow | null>(entry.emailEntry ?? null);
    const emailFlow: EmailFlow | null = entryFlow ?? (route === '/forgot-password' ? { kind: 'recover' } : null);
    const [invitation, setInvitation] = useState(entry.invitation);
    const [token, setToken] = useState(entry.token);
    const [desktop, setDesktop] = useState(entry.desktop);
    const [session, setSession] = useState<Session | null>(null);
    const [login, setLogin] = useState('');
    const [password, setPassword] = useState('');
    const [pending, setPending] = useState(true);
    const [loaded, setLoaded] = useState(false);
    const busy = useRef(false);
    const epoch = useRef(0);
    const recheck = useRef(false);
    const [error, setError] = useState(
        entry.socialError ? socialErrorMessage(entry.socialError, entry.socialProvider) : ''
    );
    const [notice, setNotice] = useState('');
    /** A step that ended the page's errand: the desktop is authorized, an invitation accepted. */
    const [finished, setFinished] = useState<{ title: string; message: string; isError?: boolean } | null>(
        entry.desktopCompleted
            ? { title: 'Clowdy desktop is signed in', message: 'You can close this page and return to Clowdy' }
            : entry.desktopFailed
              ? {
                    title: 'Sign-in could not be completed',
                    message: 'Return to Clowdy and try again',
                    isError: true,
                }
              : null
    );
    const [code, setCode] = useState('');
    const [grantError, setGrantError] = useState('');
    const [freshSignIn, setFreshSignIn] = useState(Boolean(entry.social));
    const [grantConfirmed, setGrantConfirmed] = useState(false);
    const grantedFor = useRef('');
    const desktopKeyRef = useRef('');
    /** The signed-in account's profile details, for confirmation screens. */
    const [named, setNamed] = useState<{
        userId: string;
        name: string;
        email?: string | null;
        avatar?: BackendProfileAvatar;
    } | null>(null);
    async function checkSession() {
        const generation = ++epoch.current;
        try {
            const current = await auth<Session>('session');
            if (generation !== epoch.current) return;
            setSession(previous =>
                previous &&
                previous.backendId === current.backendId &&
                previous.userId === current.userId &&
                previous.csrf === current.csrf &&
                previous.expiresAt === current.expiresAt
                    ? previous
                    : current
            );
        } catch (cause) {
            if (generation !== epoch.current) return;
            if (cause instanceof AuthError && cause.status === 401) {
                setSession(null);
            } else throw cause;
        }
    }
    const refresh = () => checkSession();
    async function run(action: () => Promise<void>) {
        if (busy.current) return;
        busy.current = true;
        ++epoch.current;
        setPending(true);
        setError('');
        setNotice('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof AuthError ? cause.message : 'Couldn’t reach the backend. Try again.');
            if (cause instanceof AuthError && cause.status === 401) {
                setSession(null);
                setFreshSignIn(false);
            }
        } finally {
            busy.current = false;
            setPending(false);
            setLoaded(true);
            if (recheck.current) {
                recheck.current = false;
                void run(refresh);
            }
        }
    }
    const accountChanged = useCallback(() => {
        ++epoch.current;
        setSession(null);
        setGrantConfirmed(false);
        setFreshSignIn(false);
        if (busy.current) recheck.current = true;
        else void run(refresh);
    }, []);
    const handleStorage = useCallback(
        (event: StorageEvent) => {
            if (event.key !== null && event.key !== 'clowdy-session-proof') return;
            accountChanged();
        },
        [accountChanged]
    );
    const handleFocus = useCallback(() => {
        if (busy.current) return;
        // Revalidate quietly on focus so switching back from Clowdy never flashes the sign-in form.
        void checkSession().catch(() => undefined);
    }, []);
    useEffect(() => {
        void run(async () => {
            let tokenMode = false;
            try {
                const result = await auth<BackendAuthCapabilities>('capabilities');
                tokenMode = result.mode === 'token';
                setCapabilities(
                    tokenMode || result.publicOrigin === window.location.origin
                        ? {
                              ...result,
                              registration: result.registration === true,
                              passwordRecovery: result.passwordRecovery === true,
                              emailVerification: result.emailVerification === true,
                              organizationCreation: result.organizationCreation === true,
                          }
                        : null
                );
            } catch {
                setCapabilities(null);
            }
            if (tokenMode) return;
            if (entry.social) {
                const code = entry.social;
                entry.social = null;
                await auth<Session>('social/exchange', { code });
            }
            await refresh();
            if (entry.socialError) setError(socialErrorMessage(entry.socialError, entry.socialProvider));
            if (entry.socialLinked) setNotice('Provider connected');
        });
        window.addEventListener('storage', handleStorage);
        window.addEventListener('focus', handleFocus);
        return () => {
            window.removeEventListener('storage', handleStorage);
            window.removeEventListener('focus', handleFocus);
        };
    }, [handleFocus, handleStorage]);
    const userId = session?.userId;
    useEffect(() => {
        if (!userId || (!desktop && !invitation && emailFlow?.kind !== 'email')) return;
        let active = true;
        void auth<BackendBrowserDirectory>('directory')
            .then(directory => {
                if (active && directory?.account?.id === userId) {
                    setNamed({
                        userId,
                        name: directory.account.name,
                        email: directory.account.email,
                        avatar: directory.account.avatar,
                    });
                }
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, [userId, desktop, invitation, emailFlow?.kind]);
    useEffect(() => {
        if (!loaded || token || invitation || entryFlow || finished) return;
        if (desktop && route === '/') navigate('/desktop-authorize', true);
        else if (!session && route === '/' && !entry.invalidDesktop) navigate('/login', true);
        else if (session && route === '/login') navigate(desktop ? '/desktop-authorize' : returnPage.current, true);
    }, [loaded, session, route, token, invitation, entryFlow, finished, desktop]);
    const currentAccount = session && named?.userId === session.userId ? named : null;
    const accountName = currentAccount?.name ?? session?.userId ?? '';
    const accountEmail = currentAccount?.email && currentAccount.email !== accountName ? currentAccount.email : null;
    const write = (path: string, body = {}) => auth(path, body, session?.csrf);
    const canAutoGrant = freshSignIn || grantConfirmed;
    const desktopKey =
        loaded && session && desktop?.port && canAutoGrant && !finished && !token && !invitation && !entryFlow
            ? `${desktop.id}:${desktop.state}:${desktop.port}`
            : '';
    desktopKeyRef.current = desktopKey;
    useEffect(() => {
        if (!desktopKey || !session || !desktop?.port || grantedFor.current === desktopKey) return;
        grantedFor.current = desktopKey;
        const port = desktop.port;
        const target = { id: desktop.id, state: desktop.state };
        setGrantError('');
        void auth<{ grant: string }>('desktop/grant', target, session.csrf)
            .then(({ grant }) => {
                if (desktopKeyRef.current !== desktopKey) return;
                window.location.assign(
                    `http://127.0.0.1:${port}/callback?state=${encodeURIComponent(target.state)}&grant=${encodeURIComponent(grant)}`
                );
            })
            .catch(cause => {
                if (desktopKeyRef.current !== desktopKey) return;
                if (cause instanceof AuthError && cause.status === 404) {
                    setDesktop(target);
                    return;
                }
                if (cause instanceof AuthError && cause.status === 401) {
                    setSession(null);
                    return;
                }
                setGrantError(
                    cause instanceof AuthError && cause.status === 409
                        ? 'This sign-in request expired or was cancelled. Start again from Clowdy.'
                        : cause instanceof AuthError
                          ? cause.message
                          : 'Couldn’t complete sign-in. Return to Clowdy and try again.'
                );
            });
    }, [desktopKey, session, desktop]);
    function cancelDesktop() {
        setDesktop(null);
        setGrantError('');
        forgetDesktopRequest();
        setFinished({
            title: 'Request dismissed',
            message: 'Return to Clowdy to cancel the sign-in or start it again',
        });
    }
    const feedback = (
        <>
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {notice && <Text role="status">{notice}</Text>}
            {entry.invalidDesktop && (
                <Text role="alert" color="danger">
                    Incomplete desktop request. Start again from Clowdy.
                </Text>
            )}
        </>
    );
    if (!loaded)
        return (
            <div style={{ display: 'grid', placeItems: 'center', minHeight: '100dvh' }}>
                <Spinner size="xl" />
            </div>
        );
    if (capabilities?.mode === 'token')
        return (
            <AuthCard title="This backend uses token access">
                <Text>Connect from Clowdy with a backend token provided by your administrator</Text>
            </AuthCard>
        );
    const loginHref = '/login' + (desktop ? window.location.search : '');
    const providers = capabilities?.providers ?? [];
    const socialButtons = (intent: 'sign-in' | 'register') => (
        <SocialButtons
            providers={providers}
            returnTo={returnPage.current}
            intent={intent}
            desktop={desktop}
            pending={pending}
            start={action => void run(action)}
        />
    );
    if ((route === '/reset-password' && !entryFlow) || (route === '/desktop-authorize' && !desktop && !finished))
        return (
            <AuthCard
                title={route === '/reset-password' ? 'Open your password reset link' : 'Start from Clowdy desktop'}
            >
                <Text>
                    {route === '/reset-password'
                        ? 'Request a new email if your reset link has already been used or this page was reloaded'
                        : 'Start a sign-in request in Clowdy to authorize this browser'}
                </Text>
                <a className={authStyles.link} href={loginHref}>
                    Back to sign in
                </a>
            </AuthCard>
        );
    if (route === '/signup' && !entryFlow) {
        const social = !!capabilities?.socialRegistration && providers.length > 0;
        if (!capabilities?.registration && !social)
            return (
                <AuthCard title="This feature is unavailable">
                    <Text role="alert">This backend couldn’t enable this account flow</Text>
                    <Button onPress={() => navigate('/login')}>Back to sign in</Button>
                </AuthCard>
            );
        return (
            <Signup
                registration={!!capabilities?.registration}
                socialButtons={social ? socialButtons('register') : undefined}
                loginHref={loginHref}
                error={feedback}
                toLogin={() => navigate('/login')}
                signedIn={async current => {
                    setFreshSignIn(true);
                    setSession(current);
                    await refresh();
                    navigate(desktop ? '/desktop-authorize' : returnPage.current);
                }}
            />
        );
    }
    if (emailFlow && (emailFlow.kind !== 'email' || session)) {
        const available =
            emailFlow.kind === 'register'
                ? capabilities?.registration
                : emailFlow.kind === 'email'
                  ? capabilities?.emailVerification
                  : capabilities?.passwordRecovery;
        if (!available)
            return (
                <AuthCard title="This feature is unavailable">
                    <Text role="alert">This backend couldn’t enable this account flow</Text>
                    <Button onPress={() => navigate('/login')}>Back to sign in</Button>
                </AuthCard>
            );
        return (
            <EmailAuth
                key={emailFlow.kind}
                flow={emailFlow}
                session={session}
                accountName={accountName}
                passwordReset={refresh}
                closeHref={loginHref}
                close={() => navigate('/login')}
                signedIn={async current => {
                    setFreshSignIn(true);
                    setSession(current);
                    await refresh();
                    navigate(desktop ? '/desktop-authorize' : returnPage.current);
                }}
            />
        );
    }
    if (finished)
        return (
            <AuthCard title={finished.title} caption={finished.isError ? undefined : finished.message}>
                {finished.isError && (
                    <Text role="alert" color="danger">
                        {finished.message}
                    </Text>
                )}
                {feedback}
                <div className={authStyles.actions}>
                    <Button
                        size="lg"
                        variant="bordered"
                        color="secondary"
                        fullWidth
                        onPress={() => {
                            setFinished(null);
                            if (route === '/desktop-authorize') navigate(session ? returnPage.current : '/login', true);
                        }}
                    >
                        Continue
                    </Button>
                </div>
            </AuthCard>
        );
    if (invitation && !token)
        return (
            <InvitationAccept
                token={invitation}
                session={session}
                accountName={accountName}
                pending={pending}
                feedback={feedback}
                run={run}
                refresh={refresh}
                accepted={organization => {
                    setInvitation('');
                    entry.invitation = '';
                    setFinished({ title: `You joined ${organization}`, message: 'Its Spaces now appear in Clowdy' });
                }}
                dismiss={() => {
                    setInvitation('');
                    entry.invitation = '';
                }}
            />
        );
    if (token || !session) {
        const setup = !!token;
        // Public servers without mail offer only social sign-in (which auto-registers), so hide the password form and redundant Create account link.
        const showPasswordForm =
            setup ||
            !(
                capabilities?.mode === 'public' &&
                !capabilities.registration &&
                !capabilities.passwordRecovery &&
                providers.length > 0
            );
        return (
            <AuthCard
                title={setup ? 'Set up your account' : desktop ? 'Sign in to authorize Clowdy' : 'Sign in'}
                caption={
                    !setup && capabilities?.registration ? (
                        <>
                            Don't have an account?{' '}
                            <a
                                href={'/signup' + (desktop ? window.location.search : '')}
                                className={authStyles.link}
                                onClick={event => {
                                    if (
                                        event.button ||
                                        event.metaKey ||
                                        event.ctrlKey ||
                                        event.shiftKey ||
                                        event.altKey
                                    )
                                        return;
                                    event.preventDefault();
                                    navigate('/signup');
                                }}
                            >
                                Create account
                            </a>
                        </>
                    ) : undefined
                }
            >
                {setup && (
                    <Text>
                        Choose a login and password. If the account already had one, its sessions and desktop sign-ins
                        end.
                    </Text>
                )}
                {feedback}
                {emailFlow?.kind === 'email' && !session && (
                    <Text>Sign in to the account that requested this email change</Text>
                )}
                {!setup && providers.length > 0 && (
                    <>
                        {socialButtons('sign-in')}
                        {showPasswordForm && <div className={authStyles.divider}>or</div>}
                    </>
                )}
                {showPasswordForm ? (
                    <form
                        className={authStyles.form}
                        onSubmit={event => {
                            event.preventDefault();
                            void run(async () => {
                                try {
                                    if (token) {
                                        await auth('setup', { token, login, password });
                                        setToken('');
                                        entry.token = '';
                                        setSession(null);
                                        setNotice('Password saved. Sign in to continue.');
                                    } else {
                                        setFreshSignIn(true);
                                        setSession(await auth<Session>('login', { login, password }));
                                        await refresh();
                                    }
                                } finally {
                                    setPassword('');
                                }
                            });
                        }}
                    >
                        <AuthField
                            type="text"
                            label={setup ? 'Login' : 'Email or username'}
                            value={login}
                            onChange={setLogin}
                            isRequired
                            minLength={setup ? 3 : 1}
                            maxLength={setup ? 64 : 254}
                            pattern={setup ? LOGIN_PATTERN : undefined}
                            autoComplete="username"
                            isDisabled={pending}
                        />
                        <AuthField
                            type="password"
                            label="Password"
                            description={setup ? '6 to 256 characters' : undefined}
                            value={password}
                            onChange={setPassword}
                            isRequired
                            minLength={6}
                            maxLength={256}
                            autoComplete={setup ? 'new-password' : 'current-password'}
                            isDisabled={pending}
                        />
                        {!setup && capabilities?.passwordRecovery && (
                            <a
                                href={'/forgot-password' + (desktop ? window.location.search : '')}
                                className={authStyles.forgot}
                                onClick={event => {
                                    if (
                                        event.button ||
                                        event.metaKey ||
                                        event.ctrlKey ||
                                        event.shiftKey ||
                                        event.altKey
                                    )
                                        return;
                                    event.preventDefault();
                                    navigate('/forgot-password');
                                }}
                            >
                                Forgot password?
                            </a>
                        )}
                        <div className={authStyles.actions}>
                            <Button size="lg" type="submit" color="primary" fullWidth isPending={pending}>
                                {setup ? 'Save password' : 'Sign in'}
                            </Button>
                            {setup && (
                                <Button
                                    size="lg"
                                    variant="bordered"
                                    fullWidth
                                    isDisabled={pending}
                                    onPress={() => {
                                        setToken('');
                                        entry.token = '';
                                        setPassword('');
                                    }}
                                >
                                    Cancel setup
                                </Button>
                            )}
                            {desktop && !setup && (
                                <Button
                                    size="lg"
                                    variant="bordered"
                                    fullWidth
                                    isDisabled={pending}
                                    onPress={cancelDesktop}
                                >
                                    Cancel desktop request
                                </Button>
                            )}
                        </div>
                    </form>
                ) : (
                    desktop && (
                        <div className={authStyles.actions}>
                            <Button size="lg" variant="bordered" fullWidth isDisabled={pending} onPress={cancelDesktop}>
                                Cancel desktop request
                            </Button>
                        </div>
                    )
                )}
                {!setup &&
                    capabilities?.mode !== 'public' &&
                    !capabilities?.registration &&
                    !capabilities?.socialRegistration && (
                        <Text variant="sm" color="secondary">
                            Ask your administrator for a setup or recovery link
                        </Text>
                    )}
            </AuthCard>
        );
    }
    if (desktop) {
        if (desktop.port !== undefined && canAutoGrant)
            return (
                <AuthCard
                    title="Signing in to Clowdy desktop"
                    caption={grantError ? undefined : 'Returning to Clowdy…'}
                >
                    {grantError ? (
                        <Text role="alert" color="danger">
                            {grantError}
                        </Text>
                    ) : (
                        <div style={{ display: 'grid', placeItems: 'center', paddingBlock: '0.5rem' }}>
                            <Spinner size="lg" />
                        </div>
                    )}
                    <div className={authStyles.actions}>
                        <Button
                            size="lg"
                            variant="bordered"
                            color="secondary"
                            fullWidth
                            isDisabled={pending}
                            onPress={cancelDesktop}
                        >
                            Cancel desktop request
                        </Button>
                    </div>
                </AuthCard>
            );
        const switchAccount = () => {
            void run(async () => {
                await write('logout');
                setSession(null);
                setNamed(null);
                setFreshSignIn(false);
                setGrantConfirmed(false);
                setCode('');
            });
        };
        const accountSummary = (
            <div className={authStyles.accountCard}>
                <UserAvatar size="md" userId={session.userId} avatar={currentAccount?.avatar} />
                <div className={authStyles.accountMeta}>
                    <span className={authStyles.accountName}>{accountName}</span>
                    {accountEmail && (
                        <Text variant="sm" color="secondary" truncate>
                            {accountEmail}
                        </Text>
                    )}
                </div>
                <Text variant="sm" color="secondary">
                    Signed in
                </Text>
            </div>
        );
        const secondaryActions = (
            <>
                <Button
                    size="lg"
                    variant="bordered"
                    color="secondary"
                    fullWidth
                    isDisabled={pending}
                    onPress={switchAccount}
                >
                    Sign out and use another account
                </Button>
                <Button
                    size="lg"
                    variant="bordered"
                    color="secondary"
                    fullWidth
                    isDisabled={pending}
                    onPress={cancelDesktop}
                >
                    Cancel desktop request
                </Button>
            </>
        );
        if (desktop.port !== undefined)
            return (
                <AuthCard
                    title="Authorize Clowdy desktop?"
                    caption="Continue only if you started this request in Clowdy"
                >
                    {grantError && (
                        <Text role="alert" color="danger">
                            {grantError}
                        </Text>
                    )}
                    {feedback}
                    {accountSummary}
                    <div className={authStyles.actions}>
                        <Button
                            size="lg"
                            color="primary"
                            fullWidth
                            isDisabled={pending}
                            onPress={() => setGrantConfirmed(true)}
                        >
                            Authorize desktop
                        </Button>
                        {secondaryActions}
                    </div>
                </AuthCard>
            );
        return (
            <AuthCard title="Authorize Clowdy desktop?" caption="Continue only if you started this request in Clowdy">
                {feedback}
                {accountSummary}
                <form
                    className={authStyles.form}
                    onSubmit={event => {
                        event.preventDefault();
                        void run(async () => {
                            try {
                                await write('desktop/authorize', {
                                    id: desktop.id,
                                    state: desktop.state,
                                    consent: true,
                                    code,
                                });
                            } catch (cause) {
                                // 409: wrong code, missing request, or five wrong codes dropped it. The session is fine.
                                if (cause instanceof AuthError && cause.status === 409)
                                    throw new AuthError(0, 'Wrong code or expired request. Check the code in Clowdy.');
                                throw cause;
                            }
                            setDesktop(null);
                            setCode('');
                            forgetDesktopRequest();
                            setFinished({
                                title: 'Clowdy desktop is signed in',
                                message: 'You can close this page and return to Clowdy',
                            });
                            await refresh();
                        });
                    }}
                >
                    <AuthField
                        type="text"
                        label="Verification code"
                        description="The code Clowdy shows next to this sign-in"
                        placeholder="XXXX-XXXX"
                        value={code}
                        onChange={setCode}
                        isRequired
                        maxLength={16}
                        autoComplete="off"
                        autoCapitalize="characters"
                        isDisabled={pending}
                    />
                    <div className={authStyles.actions}>
                        <Button size="lg" type="submit" color="primary" fullWidth isDisabled={pending || !code.trim()}>
                            Authorize desktop
                        </Button>
                        {secondaryActions}
                    </div>
                </form>
            </AuthCard>
        );
    }
    return (
        <Administration
            key={`${session.backendId}:${session.userId}`}
            session={session}
            canCreateOrganization={capabilities?.organizationCreation === true}
            settings={{
                providers,
                emailVerification: capabilities?.emailVerification === true,
                passwordRecovery: capabilities?.passwordRecovery === true,
                feedback,
                onSignedOut: () => {
                    setSession(null);
                    void run(refresh);
                },
            }}
            onAccountChange={accountChanged}
        />
    );
}
