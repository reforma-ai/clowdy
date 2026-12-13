import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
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
            setError(cause instanceof Error ? cause.message : m.web_couldn_t_complete_this_request());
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
                aria-label={m.web_sign_out()}
                fullWidth
                isPending={pending}
                onPress={() =>
                    void run(async () => {
                        await auth('logout', {}, session.csrf);
                        onSignedOut();
                    })
                }
            >
                <Logout />
                {m.web_sign_out()}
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
            <Field label={m.web_active_sessions()} description={m.web_manage_browsers_and_clowdy_desktop_sign_ins()}>
                <Button size="sm" onPress={() => push({ id: 'sessions', label: m.web_active_sessions() })}>
                    {m.web_manage_sessions()}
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
            <Field label={m.web_email()} description={m.web_your_verified_email_is_used_for_account_recovery()}>
                <div className={styles.actions}>
                    <Text variant="sm" color="secondary">
                        {account?.email ?? m.web_no_verified_email()}
                    </Text>
                    {emailVerification && (
                        <Button
                            size="sm"
                            isDisabled={!account || account.login === null}
                            aria-label={m.web_change_email()}
                            onPress={() => setEditing(!editing)}
                        >
                            {m.web_change()}
                        </Button>
                    )}
                </div>
                {account?.login === null && emailVerification && (
                    <Text variant="xs" color="secondary">
                        {m.web_set_a_password_through_recovery_before_changing_your_email()}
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
                                    setNotice(m.web_check_your_email_to_confirm_the_address());
                                } finally {
                                    setPassword('');
                                }
                            });
                        }}
                    >
                        <Input
                            type="email"
                            id="profile-change-email"
                            aria-label={m.web_new_email_address()}
                            value={email}
                            onChange={setEmail}
                            isRequired
                            maxLength={254}
                            isDisabled={pending}
                        />
                        <Input
                            type="password"
                            id="profile-current-password"
                            aria-label={m.web_current_password()}
                            autoComplete="current-password"
                            value={password}
                            onChange={setPassword}
                            isRequired
                            maxLength={256}
                            isDisabled={pending}
                        />
                        <Button type="submit" isPending={pending}>
                            {m.web_verify_email()}
                        </Button>
                    </form>
                )}
            </Field>
            {passwordRecovery && (
                <Field label={m.web_password()} description={m.web_send_a_password_reset_link_to_your_verified_email()}>
                    <Button
                        size="sm"
                        isDisabled={!account?.email || pending}
                        onPress={() =>
                            void run(async () => {
                                await auth('recover', { email: account!.email });
                                setNotice(m.web_check_your_email_for_a_password_reset_link());
                            })
                        }
                    >
                        {m.web_send_reset_link()}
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
        <Field label={m.web_linked_accounts()} description={m.web_choose_how_you_sign_in_to_clowdy()}>
            {feedback}
            {!data && <Text role="status">{m.web_loading_sign_in_methods()}</Text>}
            {data && (
                <GridList aria-label={m.web_connected_accounts()} selectionMode="none" keyboardNavigationBehavior="tab">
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
                                    {m.web_disconnect()}
                                </ConfirmButton>
                            </div>
                        </GridListItem>
                    ))}
                </GridList>
            )}
            {data && providers.some(provider => !data.identities.some(identity => identity.provider === provider)) && (
                <MenuTrigger>
                    <Button size="sm" isDisabled={pending}>
                        {m.web_add_account()}
                    </Button>
                    <Popover placement="bottom end">
                        <Menu aria-label={m.web_add_account()}>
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
            {!loaded && <Text role="status">{m.web_loading_sessions()}</Text>}
            {[
                { title: m.web_browser_sessions(), items: browser, path: 'revoke' },
                { title: m.web_desktop_sign_ins(), items: desktop, path: 'credential-revoke' },
            ].map(group => (
                <SettingsLayout.Section key={group.path} title={group.title}>
                    <GridList
                        aria-label={group.title}
                        className={styles.sessionList}
                        selectionMode="none"
                        keyboardNavigationBehavior="tab"
                        renderEmptyState={() => (loaded ? m.web_no_active_sessions() : '')}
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
                                    textValue={item.current ? m.web_this_browser() : group.title}
                                    className={styles.sessionRow}
                                >
                                    <div className={styles.provider}>
                                        {group.path === 'revoke' ? <Laptop /> : <Devices />}
                                        <div className={styles.sessionDetails}>
                                            <div className={styles.actions}>
                                                <Text>
                                                    {group.path === 'revoke'
                                                        ? m.web_browser_session()
                                                        : m.web_desktop_sign_in()}
                                                </Text>
                                                {item.current && <Chip tone="accent">{m.web_current_session()}</Chip>}
                                            </div>
                                            <Text variant="xs" color="secondary">
                                                {item.expiresAt
                                                    ? m.web_expires({ time: formatTime(item.expiresAt) })
                                                    : m.web_no_expiration()}
                                            </Text>
                                        </div>
                                        <ConfirmButton
                                            size="sm"
                                            variant="bordered"
                                            confirmLabel={m.common_confirm()}
                                            aria-label={
                                                item.current
                                                    ? m.web_revoke_this_browser()
                                                    : m.web_revoke_session({
                                                          kind:
                                                              group.path === 'revoke'
                                                                  ? m.web_browser_session()
                                                                  : m.web_desktop_sign_in(),
                                                          expiry: item.expiresAt
                                                              ? m.web_until({ time: formatTime(item.expiresAt) })
                                                              : m.web_with_no_expiry(),
                                                      })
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
                                            {m.web_sign_out()}
                                        </ConfirmButton>
                                    </div>
                                </GridListItem>
                            ))}
                    </GridList>
                </SettingsLayout.Section>
            ))}
            <div className={styles.divider} />
            <Field
                label={m.web_sign_out_everywhere()}
                description={m.web_ends_every_browser_session_and_desktop_sign_in_including_this_browser()}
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
                    {m.web_sign_out_everywhere()}
                </ConfirmButton>
            </Field>
        </div>
    );
}
