import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import { useCallback, useEffect, useRef, useState } from 'react';

import styles from './App.module.css';
import { Administration } from './administration/Administration';
import { type Access, AuthError, auth, readEntry, type Session } from './auth';
import { InvitationAccept } from './InvitationAccept';

/** Chrome compiles `pattern` with the `v` flag, where a bare `-` at the end of a class is a syntax error: escape it. */
export const LOGIN_PATTERN = '[a-zA-Z0-9._\\-]+';

// Capture once outside React: StrictMode must not consume the fragment twice.
const entry = readEntry(window.location, window.history);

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
    const busy = useRef(false);
    const epoch = useRef(0);
    const recheck = useRef(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [confirmAll, setConfirmAll] = useState(false);
    const [code, setCode] = useState('');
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
    const write = (path: string, body = {}) => auth(path, body, session?.csrf);
    function cancelDesktop() {
        setDesktop(null);
        const url = new URL(window.location.href);
        url.searchParams.delete('desktop');
        url.searchParams.delete('state');
        window.history.replaceState(null, '', `${url.pathname}${url.search}`);
        setNotice('Desktop request dismissed. Return to Clowdy to cancel or start again.');
    }
    const account = (
        <main className={styles.page}>
            <Card variant="bordered" className={styles.card}>
                <Box gap="lg" padding="xl">
                    <Text variant="heading-4" as="h1">
                        Clowdy account
                    </Text>
                    <Text as="p" color="secondary">
                        {window.location.origin}
                    </Text>
                    {pending && <Text role="status">Contacting backend…</Text>}
                    {error && <Text role="alert">{error}</Text>}
                    {notice && <Text role="status">{notice}</Text>}
                    {entry.invalidDesktop && (
                        <Text role="alert">Incomplete desktop request. Start again from Clowdy.</Text>
                    )}
                    {invitation && !token && (
                        <InvitationAccept
                            token={invitation}
                            session={session}
                            pending={pending}
                            run={run}
                            refresh={refresh}
                            accepted={() => {
                                setInvitation('');
                                entry.invitation = '';
                                setNotice('Organization joined');
                            }}
                            dismiss={() => {
                                setInvitation('');
                                entry.invitation = '';
                            }}
                        />
                    )}
                    {token ? (
                        <>
                            <Text as="h2" variant="heading-5">
                                Set up or recover your account
                            </Text>
                            <Text as="p">
                                Choose a login and password. Recovery signs out existing sessions and revokes
                                credentials.
                            </Text>
                        </>
                    ) : null}
                    {(token || (!session && !invitation)) && (
                        <form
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
                            <Box gap="md">
                                <Input
                                    type="text"
                                    aria-label="Login"
                                    placeholder="Login"
                                    value={login}
                                    onChange={setLogin}
                                    isRequired
                                    minLength={3}
                                    maxLength={64}
                                    pattern={LOGIN_PATTERN}
                                    autoComplete="username"
                                    isDisabled={pending}
                                />
                                <Input
                                    type="password"
                                    aria-label="Password"
                                    placeholder="Password (12–256 characters)"
                                    value={password}
                                    onChange={setPassword}
                                    isRequired
                                    minLength={12}
                                    maxLength={256}
                                    autoComplete={token ? 'new-password' : 'current-password'}
                                    isDisabled={pending}
                                />
                                <Button type="submit" color="primary" isDisabled={pending}>
                                    {token ? 'Save password' : 'Sign in'}
                                </Button>
                                {token && (
                                    <Button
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
                                {!token && (
                                    <Text color="secondary">
                                        Ask your backend administrator for a setup or recovery link
                                    </Text>
                                )}
                            </Box>
                        </form>
                    )}
                    {session && !token && (
                        <>
                            <Text>Backend: {session.backendId}</Text>
                            <Text>Account: {session.userId}</Text>
                            {desktop && (
                                <Card variant="filled" padding="lg" gap="md">
                                    <Text as="h2" variant="heading-5">
                                        Authorize Clowdy desktop?
                                    </Text>
                                    <Text>
                                        Only continue if you started this request in Clowdy. This grants desktop access
                                        as the account shown above.
                                    </Text>
                                    <Text>Type the code Clowdy shows next to this sign-in</Text>
                                    <form
                                        onSubmit={event => {
                                            event.preventDefault();
                                            void run(async () => {
                                                try {
                                                    await write('desktop/authorize', {
                                                        ...desktop,
                                                        consent: true,
                                                        code,
                                                    });
                                                } catch (cause) {
                                                    // 409: wrong code, missing request, or five wrong codes dropped it. The session is fine.
                                                    if (cause instanceof AuthError && cause.status === 409)
                                                        throw new AuthError(
                                                            0,
                                                            'Wrong code or expired request. Check the code in Clowdy'
                                                        );
                                                    throw cause;
                                                }
                                                setDesktop(null);
                                                setCode('');
                                                setNotice('Desktop authorized. Return to Clowdy.');
                                                await refresh();
                                            });
                                        }}
                                    >
                                        <Box gap="md">
                                            <Input
                                                type="text"
                                                aria-label="Verification code"
                                                placeholder="XXXX-XXXX"
                                                value={code}
                                                onChange={setCode}
                                                isRequired
                                                maxLength={16}
                                                autoComplete="off"
                                                autoCapitalize="characters"
                                                isDisabled={pending}
                                            />
                                            <Button type="submit" color="primary" isDisabled={pending || !code.trim()}>
                                                Authorize desktop
                                            </Button>
                                        </Box>
                                    </form>
                                    <Button isDisabled={pending} onPress={cancelDesktop}>
                                        Cancel desktop request
                                    </Button>
                                </Card>
                            )}
                            <Button isDisabled={pending} onPress={() => void run(refresh)}>
                                Refresh session
                            </Button>
                            <Text as="h2" variant="heading-5">
                                Browser sessions
                            </Text>
                            <AccessList
                                items={sessions}
                                pending={pending}
                                label="Browser sessions"
                                revoke={id =>
                                    void run(async () => {
                                        await write('revoke', { id });
                                        await refresh();
                                    })
                                }
                            />
                            <Text as="h2" variant="heading-5">
                                Desktop credentials
                            </Text>
                            <AccessList
                                items={credentials}
                                pending={pending}
                                label="Desktop credentials"
                                revoke={id =>
                                    void run(async () => {
                                        await write('credential-revoke', { id });
                                        await refresh();
                                    })
                                }
                            />
                            <Button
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
                            {confirmAll ? (
                                <>
                                    <Text>This signs out every browser and revokes all your desktop credentials</Text>
                                    <Button
                                        color="danger"
                                        isDisabled={pending}
                                        onPress={() =>
                                            void run(async () => {
                                                await write('revoke-all');
                                                setSession(null);
                                                setConfirmAll(false);
                                            })
                                        }
                                    >
                                        Confirm revoke all access
                                    </Button>
                                    <Button isDisabled={pending} onPress={() => setConfirmAll(false)}>
                                        Cancel
                                    </Button>
                                </>
                            ) : (
                                <Button isDisabled={pending} onPress={() => setConfirmAll(true)}>
                                    Revoke all access
                                </Button>
                            )}
                        </>
                    )}
                    {desktop && !session && (
                        <Button isDisabled={pending} onPress={cancelDesktop}>
                            Cancel desktop request
                        </Button>
                    )}
                </Box>
            </Card>
        </main>
    );
    return session && !token && !desktop && !invitation ? (
        <Administration
            key={`${session.backendId}:${session.userId}`}
            session={session}
            account={account}
            onAccountChange={accountChanged}
        />
    ) : (
        account
    );
}
function AccessList({
    items,
    pending,
    label,
    revoke,
}: {
    items: Access[];
    pending: boolean;
    label: string;
    revoke: (id: string) => void;
}) {
    return (
        <GridList aria-label={label} keyboardNavigationBehavior="tab" renderEmptyState={() => 'No active access'}>
            {items.map(item => (
                <GridListItem
                    key={item.id}
                    id={item.id}
                    textValue={item.id}
                    text={item.id}
                    description={item.expiresAt ? `Expires ${new Date(item.expiresAt).toLocaleString()}` : 'No expiry'}
                    endAffix={
                        <Button isDisabled={pending} aria-label={`Revoke ${item.id}`} onPress={() => revoke(item.id)}>
                            Revoke
                        </Button>
                    }
                />
            ))}
        </GridList>
    );
}
