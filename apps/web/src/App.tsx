import { Button } from '@clowdy/components/Button';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { GridList, GridListItem } from '@clowdy/components/List';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { useCallback, useEffect, useRef, useState } from 'react';

import { AuthCard, AuthField, authStyles } from './AuthCard';
import { Administration } from './administration/Administration';
import adminStyles from './administration/Administration.module.css';
import { Policy } from './administration/Policy';
import { type Access, AuthError, auth, readEntry, type Session } from './auth';
import { InvitationAccept } from './InvitationAccept';
import { formatTime } from './time';

import type { BackendBrowserDirectory } from '@clowdy/protocol';

/** Chrome compiles `pattern` with the `v` flag, where a bare `-` at the end of a class is a syntax error: escape it. */
export const LOGIN_PATTERN = '[a-zA-Z0-9._\\-]+';

// Capture once outside React: StrictMode must not consume the fragment twice.
const entry = readEntry(window.location, window.history);

/** Drops the desktop request from the address, so a reload does not ask again. */
function forgetDesktopRequest() {
    const url = new URL(window.location.href);
    url.searchParams.delete('desktop');
    url.searchParams.delete('state');
    window.history.replaceState(null, '', `${url.pathname}${url.search}`);
}

export function App() {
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
    const [error, setError] = useState('');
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
        void run(refresh);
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
        if (!userId || (!desktop && !invitation)) return;
        let active = true;
        void auth<BackendBrowserDirectory>('directory')
            .then(directory => {
                if (active && directory.account.id === userId) setNamed({ userId, name: directory.account.name });
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, [userId, desktop, invitation]);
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
            <AuthCard title="Clowdy">
                <Text role="status" color="secondary">
                    Contacting the backend…
                </Text>
            </AuthCard>
        );
    if (finished)
        return (
            <AuthCard title={finished.title}>
                <Text>{finished.message}</Text>
                {feedback}
                <div className={authStyles.actions}>
                    <Button fullWidth onPress={() => setFinished(null)}>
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
            <AuthCard title={setup ? 'Set up your account' : desktop ? 'Sign in to authorize Clowdy' : 'Sign in'}>
                {setup && (
                    <Text>
                        Choose a login and password. If the account already had one, its sessions and desktop sign-ins
                        end.
                    </Text>
                )}
                {feedback}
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
                        label="Login"
                        value={login}
                        onChange={setLogin}
                        isRequired
                        minLength={3}
                        maxLength={64}
                        pattern={LOGIN_PATTERN}
                        autoComplete="username"
                        isDisabled={pending}
                    />
                    <AuthField
                        type="password"
                        label="Password"
                        description={setup ? '12 to 256 characters' : undefined}
                        value={password}
                        onChange={setPassword}
                        isRequired
                        minLength={12}
                        maxLength={256}
                        autoComplete={setup ? 'new-password' : 'current-password'}
                        isDisabled={pending}
                    />
                    <div className={authStyles.actions}>
                        <Button type="submit" color="primary" fullWidth isPending={pending}>
                            {setup ? 'Save password' : 'Sign in'}
                        </Button>
                        {setup && (
                            <Button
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
                            <Button fullWidth isDisabled={pending} onPress={cancelDesktop}>
                                Cancel desktop request
                            </Button>
                        )}
                    </div>
                </form>
                {!setup && (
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
            account={(name, reload) => (
                <SettingsLayout.Page>
                    {feedback}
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
