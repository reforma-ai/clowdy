import { Button } from '@clowdy/components/Button';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { AccountEmail } from './AccountEmail';
import { AuthCard, AuthField, authStyles } from './AuthCard';
import { Administration } from './administration/Administration';
import adminStyles from './administration/Administration.module.css';
import { SettingsLayout } from './administration/AdminSettings';
import { Policy } from './administration/Policy';
import { type Access, AuthError, auth, readEntry, type Session } from './auth';
import { EmailAuth, type EmailFlow } from './EmailAuth';
import { InvitationAccept } from './InvitationAccept';
import { administrationTarget } from './navigation';
import { Router } from './Router';
import { Signup } from './Signup';
import { AccountSocial, SocialButtons, socialErrorMessage } from './SocialAuth';
import { formatTime } from './time';

import type { BackendAuthCapabilities, BackendBrowserDirectory } from '@clowdy/protocol';

/** Chrome compiles `pattern` with the `v` flag, where a bare `-` at the end of a class is a syntax error: escape it. */
export const LOGIN_PATTERN = '[a-zA-Z0-9._\\-]+';

// Capture once outside React: StrictMode must not consume the fragment twice.
const entry = readEntry(window.location, window.history);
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
        // Keep the completed consent result visible; the query cleanup is not a page change.
        void routerNavigate({ pathname: location.pathname, search: query.size ? `?${query}` : '' }, { replace: true });
    }
    function navigate(path: string, replace = false) {
        void routerNavigate(path + (desktop ? location.search : ''), { replace });
    }
    const previousLocation = useRef(location.pathname);
    useEffect(() => {
        if (previousLocation.current === location.pathname) return;
        previousLocation.current = location.pathname;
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
    const [sessions, setSessions] = useState<Access[]>([]);
    const [credentials, setCredentials] = useState<Access[]>([]);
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
    const [finished, setFinished] = useState<{ title: string; message: string } | null>(null);
    const [code, setCode] = useState('');
    /** The signed-in account's name, for the pages that ask the person to confirm who they are. */
    const [named, setNamed] = useState<{ userId: string; name: string } | null>(null);
    async function refresh() {
        const generation = ++epoch.current;
        setSession(null);
        setSessions([]);
        setCredentials([]);
        try {
            const current = await auth<Session>('session');
            if (generation !== epoch.current) return;
            const [browser, native] = await Promise.all([auth<Access[]>('sessions'), auth<Access[]>('credentials')]);
            if (generation !== epoch.current) return;
            setSession(current);
            setSessions(browser);
            setCredentials(native);
        } catch (cause) {
            if (generation !== epoch.current) return;
            if (cause instanceof AuthError && cause.status === 401) {
                setSession(null);
                setSessions([]);
                setCredentials([]);
            } else throw cause;
        }
    }
    async function run(action: () => Promise<void>) {
        if (busy.current) return;
        busy.current = true;
        setPending(true);
        setError('');
        setNotice('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof AuthError ? cause.message : 'Couldn’t reach the backend. Try again.');
            if (cause instanceof AuthError && cause.status === 401) setSession(null);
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
        setSessions([]);
        setCredentials([]);
        if (busy.current) recheck.current = true;
        else void run(refresh);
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
        const revalidate = accountChanged;
        window.addEventListener('storage', revalidate);
        window.addEventListener('focus', revalidate);
        return () => {
            window.removeEventListener('storage', revalidate);
            window.removeEventListener('focus', revalidate);
        };
    }, []);
    const userId = session?.userId;
    useEffect(() => {
        if (!userId || (!desktop && !invitation && emailFlow?.kind !== 'email')) return;
        let active = true;
        void auth<BackendBrowserDirectory>('directory')
            .then(directory => {
                if (active && directory.account.id === userId) setNamed({ userId, name: directory.account.name });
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
    const accountName = session && named?.userId === session.userId ? named.name : (session?.userId ?? '');
    const write = (path: string, body = {}) => auth(path, body, session?.csrf);
    function cancelDesktop() {
        setDesktop(null);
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
                    setSession(current);
                    await refresh();
                    navigate(desktop ? '/desktop-authorize' : returnPage.current);
                }}
            />
        );
    }
    if (finished)
        return (
            <AuthCard title={finished.title}>
                <Text>{finished.message}</Text>
                {feedback}
                <div className={authStyles.actions}>
                    <Button size="lg" variant="bordered" fullWidth onPress={() => setFinished(null)}>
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
        return (
            <AuthCard
                title={setup ? 'Set up your account' : desktop ? 'Sign in to authorize Clowdy' : 'Sign in'}
                caption={
                    !setup && (capabilities?.registration || capabilities?.socialRegistration) ? (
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
                        <div className={authStyles.divider}>or</div>
                    </>
                )}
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
                                if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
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
                            <Button size="lg" variant="bordered" fullWidth isDisabled={pending} onPress={cancelDesktop}>
                                Cancel desktop request
                            </Button>
                        )}
                    </div>
                </form>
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
    if (desktop)
        return (
            <AuthCard title="Authorize Clowdy desktop?">
                <Text>
                    Clowdy desktop will sign in as <strong>{accountName}</strong>. Continue only if you started this
                    request in Clowdy.
                </Text>
                {feedback}
                <form
                    className={authStyles.form}
                    onSubmit={event => {
                        event.preventDefault();
                        void run(async () => {
                            try {
                                await write('desktop/authorize', { ...desktop, consent: true, code });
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
                        <Button type="submit" color="primary" fullWidth isDisabled={pending || !code.trim()}>
                            Authorize desktop
                        </Button>
                        <Button fullWidth isDisabled={pending} onPress={cancelDesktop}>
                            Cancel desktop request
                        </Button>
                    </div>
                </form>
            </AuthCard>
        );
    return (
        <Administration
            key={`${session.backendId}:${session.userId}`}
            session={session}
            canCreateOrganization={capabilities?.organizationCreation === true}
            account={(name, reload) => (
                <SettingsLayout.Page className={adminStyles.account}>
                    {feedback}
                    {capabilities?.emailVerification && (
                        <SettingsLayout.Section title="Email">
                            <AccountEmail session={session} />
                        </SettingsLayout.Section>
                    )}
                    <AccountSocial session={session} providers={providers} />
                    <SettingsLayout.Section title="Account">
                        <SettingsLayout.Card divided>
                            <SettingsLayout.Row title={name} description={`Signed in to ${window.location.host}`}>
                                <Button
                                    variant="bordered"
                                    size="sm"
                                    isDisabled={pending}
                                    onPress={() =>
                                        void run(async () => {
                                            await write('logout');
                                            setSession(null);
                                        })
                                    }
                                >
                                    Sign out
                                </Button>
                            </SettingsLayout.Row>
                            <SettingsLayout.Row
                                title="All browsers and desktops"
                                description="Ends every browser session and desktop sign-in, including this one"
                            >
                                <ConfirmButton
                                    variant="bordered"
                                    size="sm"
                                    confirmVariant="filled"
                                    confirmColor="danger"
                                    confirmLabel="Confirm"
                                    isDisabled={pending}
                                    onConfirm={() =>
                                        run(async () => {
                                            await write('revoke-all');
                                            setSession(null);
                                        })
                                    }
                                >
                                    Sign out everywhere
                                </ConfirmButton>
                            </SettingsLayout.Row>
                        </SettingsLayout.Card>
                    </SettingsLayout.Section>
                    <SettingsLayout.Section title="Browser sessions" description="Browsers signed in to this account">
                        <AccessList
                            items={sessions}
                            kind="Browser session"
                            empty="No browser sessions"
                            pending={pending}
                            revoke={id =>
                                void run(async () => {
                                    await write('revoke', { id });
                                    await refresh();
                                })
                            }
                        />
                    </SettingsLayout.Section>
                    <SettingsLayout.Section
                        title="Desktop sign-ins"
                        description="Clowdy desktop apps signed in to this account"
                    >
                        <AccessList
                            items={credentials}
                            kind="Desktop sign-in"
                            empty="No desktop sign-ins"
                            pending={pending}
                            revoke={id =>
                                void run(async () => {
                                    await write('credential-revoke', { id });
                                    await refresh();
                                })
                            }
                        />
                    </SettingsLayout.Section>
                    <Policy personal admin session={session} unavailable={reload} />
                </SettingsLayout.Page>
            )}
            signOutPending={pending}
            onSignOut={() =>
                void run(async () => {
                    await write('logout');
                    setSession(null);
                })
            }
            onAccountChange={accountChanged}
        />
    );
}
function AccessList({
    items,
    kind,
    empty,
    pending,
    revoke,
}: {
    items: Access[];
    kind: string;
    empty: string;
    pending: boolean;
    revoke: (id: string) => void;
}) {
    // This browser first, then the rest by when they end, latest first. IDs are never shown or read out:
    // the end time is what tells the other entries apart.
    const ends = (item: Access) => item.expiresAt ?? Number.MAX_SAFE_INTEGER;
    const sorted = [...items].sort((a, b) => Number(!!b.current) - Number(!!a.current) || ends(b) - ends(a));
    return (
        <SettingsLayout.Card>
            <div className={adminStyles.list}>
                <GridList aria-label={kind} keyboardNavigationBehavior="tab" renderEmptyState={() => empty}>
                    {sorted.map(item => {
                        const name = item.current ? 'This browser' : kind;
                        const until = item.expiresAt ? formatTime(item.expiresAt) : null;
                        return (
                            <GridListItem
                                key={item.id}
                                id={item.id}
                                textValue={name}
                                text={name}
                                stacked
                                description={until ? `Until ${until}` : 'No expiry'}
                                endAffix={
                                    <Button
                                        variant="bordered"
                                        size="sm"
                                        isDisabled={pending}
                                        aria-label={
                                            item.current
                                                ? 'Revoke this browser'
                                                : `Revoke ${kind.toLowerCase()} ${until ? `until ${until}` : 'with no expiry'}`
                                        }
                                        onPress={() => revoke(item.id)}
                                    >
                                        Revoke
                                    </Button>
                                }
                            />
                        );
                    })}
                </GridList>
            </div>
        </SettingsLayout.Card>
    );
}
