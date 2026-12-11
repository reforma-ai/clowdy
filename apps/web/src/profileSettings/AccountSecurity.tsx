import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { Devices, Laptop, Logout } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';

import { type Access, auth } from '../auth';
import { formatTime } from '../time';
import styles from './ProfileSettings.module.css';
import { Field } from './SettingsField';

import type { BackendAccountSignIn, BackendBrowserAccount } from '@clowdy/protocol';
import type { ProfileSettingsProps } from './ProfileSettings';

const names = { google: 'Google', github: 'GitHub', gitlab: 'GitLab' };
function useAction() {
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const lock = useRef(false);
    async function run(action: () => Promise<void>) {
        if (lock.current) return;
        lock.current = true;
        setPending(true);
        setError('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : 'Couldn’t complete this request');
        } finally {
            lock.current = false;
            setPending(false);
        }
    }
    return {
        run,
        pending,
        feedback: error ? (
            <Text role="alert" color="danger">
                {error}
            </Text>
        ) : null,
    };
}
export function SignOut({ session, onSignedOut }: ProfileSettingsProps) {
    const { run, pending, feedback } = useAction();
    return (
        <>
            {feedback}
            <Button
                variant="ghost"
                color="danger"
                aria-label="Sign out"
                fullWidth
                isPending={pending}
                onPress={() =>
                    void run(async () => {
                        await auth('logout', {}, session.csrf);
                        onSignedOut();
                    })
                }
            >
                <Logout /> Sign out
            </Button>
        </>
    );
}
export function AccountSecurity(props: ProfileSettingsProps) {
    const { push, stack } = useSettingsLayout();
    return (
        <div className={styles.page}>
            <Email {...props} />
            <Providers {...props} />
            <div className={styles.divider} />
            <Field label="Active sessions" description="Manage browsers and Clowdy desktop sign-ins">
                <Button size="sm" onPress={() => push({ id: 'sessions', label: 'Active sessions' })}>
                    Manage sessions
                </Button>
            </Field>
            <SettingsLayout.Pane paneKey={stack.some(item => item.id === 'sessions') ? 'sessions' : undefined}>
                <Sessions {...props} />
            </SettingsLayout.Pane>
        </div>
    );
}
function Email({ session, emailVerification, passwordRecovery }: ProfileSettingsProps) {
    const [account, setAccount] = useState<BackendBrowserAccount>();
    const [editing, setEditing] = useState(false);
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [notice, setNotice] = useState('');
    const { run, pending, feedback } = useAction();
    useEffect(() => {
        void run(async () => setAccount(await auth<BackendBrowserAccount>('account')));
    }, [session.userId]);
    return (
        <>
            {feedback}
            {notice && <Text role="status">{notice}</Text>}
            <Field label="Email" description="Your verified email is used for account recovery">
                <div className={styles.actions}>
                    <Text variant="sm" color="secondary">
                        {account?.email ?? 'No verified email'}
                    </Text>
                    {emailVerification && (
                        <Button
                            size="sm"
                            isDisabled={!account || account.login === null}
                            aria-label="Change email"
                            onPress={() => setEditing(!editing)}
                        >
                            Change
                        </Button>
                    )}
                </div>
                {account?.login === null && emailVerification && (
                    <Text variant="xs" color="secondary">
                        Set a password through recovery before changing your email
                    </Text>
                )}
                {editing && (
                    <form
                        className={styles.control}
                        onSubmit={event => {
                            event.preventDefault();
                            void run(async () => {
                                try {
                                    await auth('email', { email, password }, session.csrf);
                                    setNotice('Check your email to confirm the address');
                                } finally {
                                    setPassword('');
                                }
                            });
                        }}
                    >
                        <Input
                            type="email"
                            id="profile-change-email"
                            aria-label="New email address"
                            value={email}
                            onChange={setEmail}
                            isRequired
                            maxLength={254}
                            isDisabled={pending}
                        />
                        <Input
                            type="password"
                            id="profile-current-password"
                            aria-label="Current password"
                            autoComplete="current-password"
                            value={password}
                            onChange={setPassword}
                            isRequired
                            maxLength={256}
                            isDisabled={pending}
                        />
                        <Button type="submit" isPending={pending}>
                            Verify email
                        </Button>
                    </form>
                )}
            </Field>
            {passwordRecovery && (
                <Field label="Password" description="Send a password reset link to your verified email">
                    <Button
                        size="sm"
                        isDisabled={!account?.email || pending}
                        onPress={() =>
                            void run(async () => {
                                await auth('recover', { email: account!.email });
                                setNotice('Check your email for a password reset link');
                            })
                        }
                    >
                        Send reset link
                    </Button>
                </Field>
            )}
        </>
    );
}
function Providers({ session, providers }: ProfileSettingsProps) {
    const [data, setData] = useState<BackendAccountSignIn>();
    const { run, pending, feedback } = useAction();
    const refresh = async () => setData(await auth<BackendAccountSignIn>('social/identities'));
    useEffect(() => {
        void run(refresh);
    }, [session.userId]);
    return (
        <Field label="Linked accounts" description="Choose how you sign in to Clowdy">
            {feedback}
            {!data && <Text role="status">Loading sign-in methods…</Text>}
            {data && (
                <GridList aria-label="Connected accounts" selectionMode="none" keyboardNavigationBehavior="tab">
                    {data.identities.map(identity => (
                        <GridListItem
                            id={identity.provider}
                            textValue={names[identity.provider]}
                            key={identity.provider}
                        >
                            <div className={styles.provider}>
                                <Text>
                                    {names[identity.provider]}
                                    {identity.email ? ` (${identity.email})` : ''}
                                </Text>
                                <ConfirmButton
                                    size="sm"
                                    variant="bordered"
                                    confirmLabel="Disconnect"
                                    isDisabled={
                                        pending ||
                                        (!data.password &&
                                            !data.identities.some(
                                                other =>
                                                    other.provider !== identity.provider &&
                                                    providers.includes(other.provider)
                                            ))
                                    }
                                    onConfirm={() =>
                                        run(async () => {
                                            await auth('social/unlink', { provider: identity.provider }, session.csrf);
                                            await refresh();
                                        })
                                    }
                                >
                                    Disconnect
                                </ConfirmButton>
                            </div>
                        </GridListItem>
                    ))}
                </GridList>
            )}
            {data && providers.some(provider => !data.identities.some(identity => identity.provider === provider)) && (
                <MenuTrigger>
                    <Button size="sm" isDisabled={pending}>
                        Add account
                    </Button>
                    <Popover placement="bottom end">
                        <Menu aria-label="Add account">
                            {providers
                                .filter(provider => !data.identities.some(identity => identity.provider === provider))
                                .map(provider => (
                                    <MenuItem
                                        key={provider}
                                        id={provider}
                                        text={names[provider]}
                                        onAction={() =>
                                            void run(async () => {
                                                const result = await auth<{ url: string }>(
                                                    'social/start',
                                                    { provider, intent: 'link' },
                                                    session.csrf
                                                );
                                                window.sessionStorage.setItem('clowdy-auth-return', '/account');
                                                window.location.assign(result.url);
                                            })
                                        }
                                    />
                                ))}
                        </Menu>
                    </Popover>
                </MenuTrigger>
            )}
        </Field>
    );
}
function Sessions({ session, onSignedOut }: ProfileSettingsProps) {
    const [browser, setBrowser] = useState<Access[]>([]);
    const [desktop, setDesktop] = useState<Access[]>([]);
    const [loaded, setLoaded] = useState(false);
    const { run, pending, feedback } = useAction();
    async function refresh() {
        const [b, d] = await Promise.all([auth<Access[]>('sessions'), auth<Access[]>('credentials')]);
        setBrowser(b);
        setDesktop(d);
        setLoaded(true);
    }
    useEffect(() => {
        void run(refresh);
    }, [session.userId]);
    return (
        <div className={styles.page}>
            {feedback}
            {!loaded && <Text role="status">Loading sessions…</Text>}
            {[
                { title: 'Browser sessions', items: browser, path: 'revoke' },
                { title: 'Desktop sign-ins', items: desktop, path: 'credential-revoke' },
            ].map(group => (
                <SettingsLayout.Section key={group.path} title={group.title}>
                    <GridList
                        aria-label={group.title}
                        className={styles.sessionList}
                        selectionMode="none"
                        keyboardNavigationBehavior="tab"
                        renderEmptyState={() => (loaded ? 'No active sessions' : '')}
                    >
                        {[...group.items]
                            .sort(
                                (a, b) =>
                                    Number(!!b.current) - Number(!!a.current) ||
                                    (b.expiresAt ?? Number.MAX_SAFE_INTEGER) - (a.expiresAt ?? Number.MAX_SAFE_INTEGER)
                            )
                            .map(item => (
                                <GridListItem
                                    key={item.id}
                                    id={item.id}
                                    textValue={item.current ? 'This browser' : group.title}
                                    className={styles.sessionRow}
                                >
                                    <div className={styles.provider}>
                                        {group.path === 'revoke' ? <Laptop /> : <Devices />}
                                        <div className={styles.sessionDetails}>
                                            <div className={styles.actions}>
                                                <Text>
                                                    {group.path === 'revoke' ? 'Browser session' : 'Desktop sign-in'}
                                                </Text>
                                                {item.current && <Chip tone="accent">Current session</Chip>}
                                            </div>
                                            <Text variant="xs" color="secondary">
                                                {item.expiresAt
                                                    ? `Expires ${formatTime(item.expiresAt)}`
                                                    : 'No expiration'}
                                            </Text>
                                        </div>
                                        <ConfirmButton
                                            size="sm"
                                            variant="bordered"
                                            confirmLabel="Confirm"
                                            aria-label={
                                                item.current
                                                    ? 'Revoke this browser'
                                                    : `Revoke ${group.path === 'revoke' ? 'browser session' : 'desktop sign-in'} ${item.expiresAt ? `until ${formatTime(item.expiresAt)}` : 'with no expiry'}`
                                            }
                                            isDisabled={pending}
                                            onConfirm={() =>
                                                run(async () => {
                                                    await auth(group.path, { id: item.id }, session.csrf);
                                                    if (item.current) onSignedOut();
                                                    else await refresh();
                                                })
                                            }
                                        >
                                            Sign out
                                        </ConfirmButton>
                                    </div>
                                </GridListItem>
                            ))}
                    </GridList>
                </SettingsLayout.Section>
            ))}
            <div className={styles.divider} />
            <Field
                label="Sign out everywhere"
                description="Ends every browser session and desktop sign-in, including this browser"
            >
                <ConfirmButton
                    color="danger"
                    size="sm"
                    variant="bordered"
                    isDisabled={pending}
                    confirmLabel="Confirm"
                    onConfirm={() =>
                        run(async () => {
                            await auth('revoke-all', {}, session.csrf);
                            onSignedOut();
                        })
                    }
                >
                    Sign out everywhere
                </ConfirmButton>
            </Field>
        </div>
    );
}
