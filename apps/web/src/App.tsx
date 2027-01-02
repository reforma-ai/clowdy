import { UserAvatar } from '@clowdy/app/features/backends/UserAvatar';
import { ScreenLoader } from '@clowdy/app/shared/ScreenLoader';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { LocaleProvider } from '@clowdy/i18n/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { AuthCard, AuthField, authStyles, AuthButton as Button } from './AuthCard';
import { AuthError, auth, readEntry, type Session, takeDesktopPort } from './auth';
import { ConnectService } from './ConnectService';
import { readConnectEntry } from './connectEntry';
import { EmailAuth, type EmailFlow } from './EmailAuth';
import { InvitationAccept } from './InvitationAccept';
import { administrationTarget } from './navigation';
import { Router } from './Router';
import { Signup } from './Signup';
import { SocialButtons, socialErrorMessage } from './SocialAuth';
import { WebWorkspace } from './WebWorkspace';

import type {
    BackendAuthCapabilities,
    BackendBrowserDirectory,
    BackendProfileAvatar,
    BackendSocialProviderId,
} from '@clowdy/protocol';

type AuthAction = { kind: 'password' | 'other' } | { kind: 'social'; provider: BackendSocialProviderId };

/** Chrome compiles `pattern` with the `v` flag, where a bare `-` at the end of a class is a syntax error: escape it. */
export const LOGIN_PATTERN = '[a-zA-Z0-9._\\-]+';

// Capture once outside React: StrictMode must not consume the fragment twice.
const entry = readEntry(window.location, window.history);
const connectEntry = readConnectEntry(window.location, window.history, window.sessionStorage);
const invitationAfterSocialSignIn = 'clowdy-invitation-after-sign-in';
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
    if (!entry.socialLinked && !entry.invitation) {
        entry.invitation = window.sessionStorage.getItem(invitationAfterSocialSignIn) ?? '';
    }
    const saved = window.sessionStorage.getItem('clowdy-auth-return');
    window.sessionStorage.removeItem('clowdy-auth-return');
    const target = saved ? administrationTarget(saved) : null;
    const fallback = entry.socialLinked || entry.social ? '/account' : '/login';
    window.history.replaceState(null, '', `${entry.invitation ? '/' : (target ?? fallback)}${window.location.search}`);
}
window.sessionStorage.removeItem(invitationAfterSocialSignIn);

export function App() {
    return (
        <LocaleProvider>
            {entry.desktopCompleted || entry.desktopFailed ? (
                <DesktopResult failed={!!entry.desktopFailed} />
            ) : (
                <Router />
            )}
        </LocaleProvider>
    );
}

function DesktopResult({ failed }: { failed: boolean }) {
    return (
        <AuthCard
            title={failed ? m.web_sign_in_could_not_be_completed() : m.web_clowdy_desktop_is_signed_in()}
            caption={failed ? undefined : m.web_you_can_close_this_page_and_return_to_clowdy()}
            resumeDesktopPresentation
        >
            {failed && (
                <Text role="alert" color="danger">
                    {m.web_return_to_clowdy_and_try_again()}
                </Text>
            )}
        </AuthCard>
    );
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
    const tokenRef = useRef<string | null>(null);
    tokenRef.current = session?.apiToken ?? null;
    const applySession = useCallback((next: Session | null | ((previous: Session | null) => Session | null)) => {
        if (typeof next === 'function') {
            setSession(previous => {
                const resolved = next(previous);
                tokenRef.current = resolved?.apiToken ?? null;
                return resolved;
            });
            return;
        }
        tokenRef.current = next?.apiToken ?? null;
        setSession(next);
    }, []);
    const tokenListeners = useRef(new Set<(token: string) => void>());
    useEffect(() => {
        const token = session?.apiToken;
        if (!token) return;
        for (const listener of tokenListeners.current) listener(token);
    }, [session?.apiToken]);
    const subscribeToken = useCallback((listener: (token: string) => void) => {
        tokenListeners.current.add(listener);
        return () => {
            tokenListeners.current.delete(listener);
        };
    }, []);
    const refreshToken = useCallback(
        async (expected?: { backendId: string; userId: string }): Promise<string | null> => {
            const generation = epoch.current;
            try {
                const current = await auth<Session>('session');
                if (generation !== epoch.current) return null;
                applySession(current);
                if (expected && (current.backendId !== expected.backendId || current.userId !== expected.userId)) {
                    return null;
                }
                return current.apiToken ?? null;
            } catch (cause) {
                if (generation !== epoch.current) return null;
                if (cause instanceof AuthError && cause.status === 401) {
                    applySession(null);
                }
                return null;
            }
        },
        [applySession]
    );
    const [login, setLogin] = useState('');
    const [password, setPassword] = useState('');
    const [pendingAction, setPendingAction] = useState<AuthAction | null>({ kind: 'other' });
    const pending = pendingAction !== null;
    const [loaded, setLoaded] = useState(false);
    const busy = useRef(false);
    const epoch = useRef(0);
    const recheck = useRef(false);
    const [error, setError] = useState(
        entry.socialError ? socialErrorMessage(entry.socialError, entry.socialProvider) : ''
    );
    const [notice, setNotice] = useState('');
    /** A step that ended the page's errand: the desktop is authorized, an invitation accepted. */
    const [finished, setFinished] = useState<{
        title: string;
        message: string;
        canContinue?: boolean;
    } | null>(null);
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
            tokenRef.current = current.apiToken ?? null;
            applySession(previous =>
                previous &&
                previous.backendId === current.backendId &&
                previous.userId === current.userId &&
                previous.csrf === current.csrf &&
                previous.expiresAt === current.expiresAt &&
                previous.apiToken === current.apiToken
                    ? previous
                    : current
            );
        } catch (cause) {
            if (generation !== epoch.current) return;
            if (cause instanceof AuthError && cause.status === 401) {
                applySession(null);
            } else throw cause;
        }
    }
    const refresh = () => checkSession();
    async function run(action: () => Promise<void>, step: AuthAction = { kind: 'other' }) {
        if (busy.current) return;
        busy.current = true;
        ++epoch.current;
        setPendingAction(step);
        setError('');
        setNotice('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof AuthError ? cause.message : m.web_couldn_t_reach_the_backend_try_again());
            if (cause instanceof AuthError && cause.status === 401) {
                applySession(null);
                setFreshSignIn(false);
            }
        } finally {
            busy.current = false;
            setPendingAction(null);
            setLoaded(true);
            if (recheck.current) {
                recheck.current = false;
                void run(refresh);
            }
        }
    }
    const accountChanged = useCallback(() => {
        ++epoch.current;
        applySession(null);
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
        if (busy.current || desktopKeyRef.current) return;
        // Revalidate quietly on focus so switching back from Clowdy never flashes the sign-in form.
        void checkSession().catch(() => undefined);
    }, []);
    useEffect(() => {
        void run(async () => {
            let cancelled = false;
            const capabilitiesPromise = auth<BackendAuthCapabilities>('capabilities').catch(() => null);
            const sessionPromise = (async () => {
                if (entry.social) {
                    const code = entry.social;
                    entry.social = null;
                    await auth<Session>('social/exchange', { code });
                }
                if (!cancelled) await refresh();
            })().then(
                () => undefined,
                cause => cause
            );
            const result = await capabilitiesPromise;
            const tokenMode = result?.mode === 'token';
            setCapabilities(
                result && (tokenMode || result.publicOrigin === window.location.origin)
                    ? {
                          ...result,
                          registration: result.registration === true,
                          passwordRecovery: result.passwordRecovery === true,
                          emailVerification: result.emailVerification === true,
                          organizationCreation: result.organizationCreation === true,
                      }
                    : null
            );
            if (tokenMode) {
                cancelled = true;
                ++epoch.current;
                return;
            }
            const sessionError = await sessionPromise;
            if (sessionError !== undefined) throw sessionError;
            if (entry.socialError) setError(socialErrorMessage(entry.socialError, entry.socialProvider));
            if (entry.socialLinked) setNotice(m.web_provider_connected());
        });
        window.addEventListener('storage', handleStorage);
        window.addEventListener('focus', handleFocus);
        return () => {
            window.removeEventListener('storage', handleStorage);
            window.removeEventListener('focus', handleFocus);
        };
    }, [handleFocus, handleStorage]);
    const userId = session?.userId;
    const [accountReadFailedFor, setAccountReadFailedFor] = useState<string | null>(null);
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
                } else if (active) setAccountReadFailedFor(userId);
            })
            .catch(() => {
                if (active) setAccountReadFailedFor(userId);
            });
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
    const authorizingDesktop = desktopKey !== '';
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
                setGrantConfirmed(false);
                setFreshSignIn(false);
                grantedFor.current = '';
                if (cause instanceof AuthError && cause.status === 404) {
                    setDesktop(target);
                    return;
                }
                if (cause instanceof AuthError && cause.status === 401) {
                    applySession(null);
                    return;
                }
                setGrantError(
                    cause instanceof AuthError && cause.status === 409
                        ? m.web_this_sign_in_request_expired_or_was_cancelled_start_again_from_clowdy()
                        : cause instanceof AuthError
                          ? cause.message
                          : m.web_couldn_t_complete_sign_in_return_to_clowdy_and_try_again()
                );
            });
    }, [desktopKey, session, desktop]);
    function cancelDesktop() {
        setDesktop(null);
        setGrantError('');
        forgetDesktopRequest();
        setFinished({
            title: m.web_request_dismissed(),
            message: m.web_return_to_clowdy_to_cancel_the_sign_in_or_start_it_again(),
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
                    {m.web_incomplete_desktop_request_start_again_from_clowdy()}
                </Text>
            )}
        </>
    );
    if (!loaded) return <ScreenLoader fullScreen label={m.desktop_loading_app()} />;
    if (capabilities?.mode === 'token')
        return (
            <AuthCard title={m.web_this_backend_uses_token_access()}>
                <Text>{m.web_connect_from_clowdy_with_a_backend_token_provided_by_your_administrator()}</Text>
            </AuthCard>
        );
    const loginHref = '/login' + (desktop ? window.location.search : '');
    const providers = capabilities?.providers ?? [];
    const socialButtons = (intent: 'sign-in' | 'register', beforeRedirect?: () => void) => (
        <SocialButtons
            providers={providers}
            returnTo={returnPage.current}
            intent={intent}
            beforeRedirect={beforeRedirect}
            desktop={desktop}
            pending={pending}
            pendingProvider={pendingAction?.kind === 'social' ? pendingAction.provider : undefined}
            start={(provider, action) => void run(action, { kind: 'social', provider })}
        />
    );
    if ((route === '/reset-password' && !entryFlow) || (route === '/desktop-authorize' && !desktop && !finished))
        return (
            <AuthCard
                title={
                    route === '/reset-password'
                        ? m.web_open_your_password_reset_link()
                        : m.web_start_from_clowdy_desktop()
                }
            >
                <Text>
                    {route === '/reset-password'
                        ? m.web_request_a_new_email_if_your_reset_link_has_already_been_used_or_this_page_was_reloaded()
                        : m.web_start_a_sign_in_request_in_clowdy_to_authorize_this_browser()}
                </Text>
                <a className={authStyles.link} href={loginHref}>
                    {m.web_back_to_sign_in()}
                </a>
            </AuthCard>
        );
    if (route === '/signup' && !entryFlow) {
        const social = !!capabilities?.socialRegistration && providers.length > 0;
        if (!capabilities?.registration && !social)
            return (
                <AuthCard title={m.web_this_feature_is_unavailable()}>
                    <Text role="alert">{m.web_this_backend_couldn_t_enable_this_account_flow()}</Text>
                    <Button onPress={() => navigate('/login')}>{m.web_back_to_sign_in()}</Button>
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
                    applySession(current);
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
                <AuthCard title={m.web_this_feature_is_unavailable()}>
                    <Text role="alert">{m.web_this_backend_couldn_t_enable_this_account_flow()}</Text>
                    <Button onPress={() => navigate('/login')}>{m.web_back_to_sign_in()}</Button>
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
                    applySession(current);
                    navigate(desktop ? '/desktop-authorize' : returnPage.current);
                }}
            />
        );
    }
    if (finished)
        return (
            <AuthCard title={finished.title} caption={finished.message}>
                {feedback}
                {finished.canContinue && (
                    <div className={authStyles.actions}>
                        <Button
                            size="lg"
                            variant="bordered"
                            color="secondary"
                            fullWidth
                            onPress={() => {
                                setFinished(null);
                                if (route === '/desktop-authorize')
                                    navigate(session ? returnPage.current : '/login', true);
                            }}
                        >
                            {m.web_continue()}
                        </Button>
                    </div>
                )}
            </AuthCard>
        );
    if (invitation && !token)
        return (
            <InvitationAccept
                token={invitation}
                session={session}
                accountName={accountName}
                accountEmail={currentAccount?.email}
                accountEmailUnavailable={accountReadFailedFor === userId}
                canVerifyEmail={capabilities?.emailVerification === true}
                socialButtons={
                    providers.length
                        ? socialButtons('sign-in', () => {
                              window.sessionStorage.setItem(invitationAfterSocialSignIn, invitation);
                          })
                        : undefined
                }
                switchAccount={() =>
                    void run(async () => {
                        if (!session) return;
                        await auth('logout', {}, session.csrf);
                        applySession(null);
                        setNamed(null);
                    })
                }
                pending={pending}
                feedback={feedback}
                run={run}
                refresh={refresh}
                accepted={organization => {
                    setInvitation('');
                    entry.invitation = '';
                    setFinished({
                        title: m.web_joined({ organization }),
                        message: m.web_its_spaces_now_appear_in_clowdy(),
                        canContinue: true,
                    });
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
                title={
                    setup
                        ? m.web_set_up_your_account()
                        : desktop
                          ? m.web_sign_in_to_authorize_clowdy()
                          : m.web_sign_in()
                }
                caption={
                    !setup && capabilities?.registration ? (
                        <>
                            {m.web_don_t_have_an_account()}{' '}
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
                                {m.web_create_account()}
                            </a>
                        </>
                    ) : undefined
                }
            >
                {setup && (
                    <Text>
                        {m.web_choose_a_login_and_password_if_the_account_already_had_one_its_sessions_and_desktop_sign_ins_end()}
                    </Text>
                )}
                {feedback}
                {emailFlow?.kind === 'email' && !session && (
                    <Text>{m.web_sign_in_to_the_account_that_requested_this_email_change()}</Text>
                )}
                {!setup && providers.length > 0 && (
                    <>
                        {socialButtons('sign-in')}
                        {showPasswordForm && <div className="auth-divider">{m.web_or()}</div>}
                    </>
                )}
                {showPasswordForm ? (
                    <form
                        className={authStyles.form}
                        onSubmit={event => {
                            event.preventDefault();
                            void run(
                                async () => {
                                    try {
                                        if (token) {
                                            await auth('setup', { token, login, password });
                                            setToken('');
                                            entry.token = '';
                                            applySession(null);
                                            setNotice(m.web_password_saved_sign_in_to_continue());
                                        } else {
                                            const current = await auth<Session>('login', { login, password });
                                            setFreshSignIn(true);
                                            applySession(current);
                                        }
                                    } finally {
                                        setPassword('');
                                    }
                                },
                                { kind: 'password' }
                            );
                        }}
                    >
                        <AuthField
                            type="text"
                            label={setup ? m.web_login() : m.web_email_or_username()}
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
                            label={m.web_password()}
                            description={setup ? m.web_6_to_256_characters() : undefined}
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
                                {m.web_forgot_password()}
                            </a>
                        )}
                        <div className={authStyles.actions}>
                            <Button
                                size="lg"
                                type="submit"
                                color="primary"
                                fullWidth
                                isPending={pendingAction?.kind === 'password'}
                                isDisabled={pending && pendingAction.kind !== 'password'}
                            >
                                {setup ? m.web_save_password() : m.web_sign_in()}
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
                                    {m.web_cancel_setup()}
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
                                    {m.web_cancel_desktop_request()}
                                </Button>
                            )}
                        </div>
                    </form>
                ) : (
                    desktop && (
                        <div className={authStyles.actions}>
                            <Button size="lg" variant="bordered" fullWidth isDisabled={pending} onPress={cancelDesktop}>
                                {m.web_cancel_desktop_request()}
                            </Button>
                        </div>
                    )
                )}
                {!setup &&
                    capabilities?.mode !== 'public' &&
                    !capabilities?.registration &&
                    !capabilities?.socialRegistration && (
                        <Text variant="sm" color="secondary">
                            {m.web_ask_your_administrator_for_a_setup_or_recovery_link()}
                        </Text>
                    )}
            </AuthCard>
        );
    }
    if (connectEntry && route.startsWith('/connect/') && !desktop)
        return <ConnectService entry={connectEntry} csrf={session.csrf} />;
    if (desktop) {
        const switchAccount = () => {
            void run(async () => {
                await write('logout');
                applySession(null);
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
                    {m.web_signed_in()}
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
                    isDisabled={pending || authorizingDesktop}
                    onPress={switchAccount}
                >
                    {m.web_sign_out_and_use_another_account()}
                </Button>
                <Button
                    size="lg"
                    variant="bordered"
                    color="secondary"
                    fullWidth
                    isDisabled={pending}
                    onPress={cancelDesktop}
                >
                    {m.web_cancel_desktop_request()}
                </Button>
            </>
        );
        if (desktop.port !== undefined)
            return (
                <AuthCard
                    title={m.web_authorize_clowdy_desktop()}
                    caption={m.web_continue_only_if_you_started_this_request_in_clowdy()}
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
                            isPending={authorizingDesktop}
                            spinnerPlacement="start"
                            onPress={() => setGrantConfirmed(true)}
                        >
                            {authorizingDesktop ? m.web_authorizing_desktop() : m.web_authorize_desktop()}
                        </Button>
                        {secondaryActions}
                    </div>
                </AuthCard>
            );
        return (
            <AuthCard
                title={m.web_authorize_clowdy_desktop()}
                caption={m.web_continue_only_if_you_started_this_request_in_clowdy()}
            >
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
                                    throw new AuthError(
                                        0,
                                        m.web_wrong_code_or_expired_request_check_the_code_in_clowdy()
                                    );
                                throw cause;
                            }
                            setDesktop(null);
                            setCode('');
                            forgetDesktopRequest();
                            setFinished({
                                title: m.web_signing_in_to_clowdy_desktop(),
                                message: m.web_you_can_close_this_page_and_return_to_clowdy(),
                            });
                            await refresh();
                        });
                    }}
                >
                    <AuthField
                        type="text"
                        label={m.web_verification_code()}
                        description={m.web_the_code_clowdy_shows_next_to_this_sign_in()}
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
                            {m.web_authorize_desktop()}
                        </Button>
                        {secondaryActions}
                    </div>
                </form>
            </AuthCard>
        );
    }
    return (
        <WebWorkspace
            key={`${session.backendId}:${session.userId}`}
            session={session}
            capabilities={{
                providers,
                emailVerification: capabilities?.emailVerification === true,
                passwordRecovery: capabilities?.passwordRecovery === true,
                canCreateOrganization: capabilities?.organizationCreation === true,
            }}
            getToken={() => tokenRef.current}
            refreshToken={refreshToken}
            onTokenChange={subscribeToken}
            onSignedOut={() => {
                ++epoch.current;
                applySession(null);
                setNamed(null);
                setFreshSignIn(false);
                setGrantConfirmed(false);
                if (busy.current) recheck.current = true;
                else void run(refresh);
            }}
            onAccountChange={accountChanged}
        />
    );
}
