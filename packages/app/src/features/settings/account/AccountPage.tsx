import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { formatDateTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Devices, Laptop, Logout } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { UserAvatar } from '../../backends/UserAvatar';
import styles from './AccountPage.module.css';

import type {
    BackendAccountSignIn,
    BackendBrowserAccount,
    BackendBrowserProfile,
    BackendProfileAvatarUpdate,
} from '@clowdy/protocol';
import type { WebAuthAccess, WebAuthBridge } from '../../../bridge/webAuth';

type ProfilePatch = {
    name?: string;
    avatar?: BackendProfileAvatarUpdate;
};

const PROVIDER_NAMES = { google: 'Google', github: 'GitHub', gitlab: 'GitLab' } as const;
const formatTime = (at: number) => formatDateTime(at, { dateStyle: 'medium', timeStyle: 'short' });

/** Decodes an uploaded PNG/JPEG client-side, cropping to 256x256 JPEG <= 64 KB to strip metadata. */
async function prepareAvatar(file: File): Promise<string> {
    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 10 * 1024 * 1024) {
        throw new Error(m.web_choose_a_png_or_jpeg_smaller_than_10_mb());
    }
    const bitmap = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 256;
        const context = canvas.getContext('2d');
        if (!context) throw new Error(m.web_couldn_t_prepare_this_image());
        const side = Math.min(bitmap.width, bitmap.height);
        context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
        for (const quality of [0.9, 0.75, 0.5, 0.3]) {
            const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
            if (blob && blob.size <= 64 * 1024) {
                return await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result));
                    reader.onerror = () => reject(new Error(m.web_couldn_t_read_this_image()));
                    reader.readAsDataURL(blob);
                });
            }
        }
        throw new Error(m.web_choose_a_simpler_image_smaller_than_64_kb());
    } finally {
        bitmap.close();
    }
}

function useWebAction(webAuth: WebAuthBridge) {
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const lock = useRef(false);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    async function run(action: () => Promise<void>) {
        if (lock.current) return;
        lock.current = true;
        setPending(true);
        setError('');
        try {
            await action();
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            if (mounted.current)
                setError(cause instanceof Error ? cause.message : m.web_couldn_t_complete_this_request());
        } finally {
            lock.current = false;
            if (mounted.current) setPending(false);
        }
    }

    return {
        run,
        pending,
        setError,
        feedback: error ? (
            <Text role="alert" color="danger">
                {error}
            </Text>
        ) : null,
    };
}

function ProfileSection({ webAuth, onRefreshBackends }: { webAuth: WebAuthBridge; onRefreshBackends?: () => void }) {
    const [profile, setProfile] = useState<BackendBrowserProfile>();
    const [name, setName] = useState('');
    const [avatar, setAvatar] = useState<ProfilePatch['avatar']>();
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [failedSrc, setFailedSrc] = useState<string>();
    const [pending, setPending] = useState(false);
    const upload = useRef<HTMLInputElement>(null);
    const busy = useRef(false);
    const mounted = useRef(true);

    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);

    useEffect(() => {
        let active = true;
        const expectedUserId = webAuth.session.userId;
        setProfile(undefined);
        setName('');
        setAvatar(undefined);
        setError('');
        setNotice('');
        setFailedSrc(undefined);
        void webAuth
            .request<BackendBrowserProfile>('profile')
            .then(value => {
                if (!active) return;
                if (value.id !== expectedUserId) {
                    webAuth.onAccountChange();
                    throw new Error(m.web_account_changed_reopen_settings());
                }
                setProfile(value);
                setName(value.name);
            })
            .catch(cause => {
                if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
                if (active) setError(cause instanceof Error ? cause.message : m.web_couldn_t_save_your_profile());
            });
        return () => {
            active = false;
        };
    }, [webAuth, webAuth.session.userId]);

    async function run(action: () => Promise<void>) {
        if (busy.current) return;
        busy.current = true;
        setPending(true);
        setError('');
        setNotice('');
        try {
            await action();
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            if (mounted.current) setError(cause instanceof Error ? cause.message : m.web_couldn_t_save_your_profile());
        } finally {
            busy.current = false;
            if (mounted.current) setPending(false);
        }
    }

    const shown = avatar ?? profile?.avatar;
    const src =
        shown?.kind === 'upload'
            ? shown.dataUrl
            : shown?.kind === 'gravatar' && 'url' in shown
              ? String(shown.url)
              : undefined;

    return (
        <SettingsLayout.Section title={m.web_profile()}>
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
            {notice && <Text role="status">{notice}</Text>}
            {!profile && !error && <Text role="status">{m.web_loading_profile()}</Text>}
            <form
                onSubmit={event => {
                    event.preventDefault();
                    void run(async () => {
                        if (!profile || !name.trim()) return;
                        const saved = await webAuth.request<BackendBrowserProfile>('profile', {
                            name: name.trim(),
                            ...(avatar ? { avatar } : {}),
                        });
                        if (saved.id !== webAuth.session.userId) {
                            webAuth.onAccountChange();
                            throw new Error(m.web_account_changed_reopen_settings());
                        }
                        if (!mounted.current) return;
                        setProfile(saved);
                        setName(saved.name);
                        setAvatar(undefined);
                        setNotice(m.web_profile_saved());
                        webAuth.onProfileChange?.(saved);
                        onRefreshBackends?.();
                    });
                }}
            >
                <SettingsLayout.Card divided>
                    <SettingsLayout.Row
                        title={m.web_avatar()}
                        description={m.web_upload_an_image_to_represent_your_profile()}
                    >
                        <div className={styles.inlineActions}>
                            <MenuTrigger>
                                <Button
                                    size="md"
                                    variant="transparent"
                                    iconOnly
                                    aria-label={m.web_change_avatar()}
                                    isDisabled={!profile || pending}
                                >
                                    {src && failedSrc !== src ? (
                                        <img
                                            className={styles.avatarImg}
                                            src={src}
                                            alt={m.web_your_avatar()}
                                            referrerPolicy="no-referrer"
                                            onError={() => setFailedSrc(src)}
                                        />
                                    ) : (
                                        <UserAvatar userId={webAuth.session.userId} size="sm" />
                                    )}
                                </Button>
                                <Popover placement="bottom end">
                                    <Menu aria-label={m.web_avatar_options()}>
                                        <MenuItem
                                            id="upload"
                                            text={m.web_upload_image()}
                                            onAction={() => upload.current?.click()}
                                        />
                                        {profile?.email && (
                                            <MenuItem
                                                id="gravatar"
                                                text={m.web_use_gravatar()}
                                                description={m.web_shares_a_hash_of_your_verified_email_when_saved()}
                                                onAction={() => setAvatar({ kind: 'gravatar' })}
                                            />
                                        )}
                                        {shown?.kind !== 'gaze' && (
                                            <MenuItem
                                                id="remove"
                                                text={m.web_remove()}
                                                onAction={() => setAvatar({ kind: 'gaze' })}
                                            />
                                        )}
                                    </Menu>
                                </Popover>
                            </MenuTrigger>
                            {avatar?.kind === 'gravatar' && (
                                <Text variant="xs" color="secondary">
                                    {m.web_gravatar_selected()}
                                </Text>
                            )}
                            <input
                                ref={upload}
                                hidden
                                type="file"
                                accept="image/png,image/jpeg"
                                aria-label={m.web_avatar_image()}
                                onChange={event => {
                                    const file = event.target.files?.[0];
                                    event.target.value = '';
                                    if (file) {
                                        void run(async () =>
                                            setAvatar({ kind: 'upload', dataUrl: await prepareAvatar(file) })
                                        );
                                    }
                                }}
                            />
                        </div>
                    </SettingsLayout.Row>

                    <SettingsLayout.Row
                        title={m.web_name()}
                        description={m.web_your_name_as_it_will_appear_to_others()}
                        controlWidth="16rem"
                    >
                        <Input
                            type="text"
                            aria-label={m.web_name()}
                            value={name}
                            onChange={setName}
                            isRequired
                            maxLength={200}
                            isDisabled={!profile || pending}
                        />
                    </SettingsLayout.Row>

                    {profile && (name !== profile.name || avatar) && (
                        <SettingsLayout.Block className={styles.saveRow}>
                            <Button
                                type="submit"
                                color="primary"
                                isPending={pending}
                                isDisabled={!profile || !name.trim() || (name === profile.name && !avatar)}
                            >
                                {m.web_save_changes()}
                            </Button>
                        </SettingsLayout.Block>
                    )}
                </SettingsLayout.Card>
            </form>
        </SettingsLayout.Section>
    );
}

function SecuritySection({ webAuth, onOpenSessions }: { webAuth: WebAuthBridge; onOpenSessions: () => void }) {
    const [account, setAccount] = useState<BackendBrowserAccount>();
    const [editingEmail, setEditingEmail] = useState(false);
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [notice, setNotice] = useState('');
    const [signInMethods, setSignInMethods] = useState<BackendAccountSignIn>();
    const { run, pending, setError, feedback } = useWebAction(webAuth);
    const { emailVerification, passwordRecovery, providers } = webAuth.capabilities;
    const browserAccount = webAuth.capabilities.browserAccount !== false;
    const externalAccountUrl = webAuth.capabilities.externalAccountUrl;

    const refreshProviders = async () => {
        setSignInMethods(await webAuth.request<BackendAccountSignIn>('social/identities'));
    };

    useEffect(() => {
        let active = true;
        const expectedUserId = webAuth.session.userId;
        setAccount(undefined);
        setSignInMethods(undefined);
        setEditingEmail(false);
        setEmail('');
        setPassword('');
        setNotice('');
        setError('');
        void Promise.all([
            webAuth.request<BackendBrowserAccount>('account'),
            browserAccount && providers.length > 0
                ? webAuth.request<BackendAccountSignIn>('social/identities').catch(cause => {
                      if (webAuth.statusOfError?.(cause) === 404) return { password: true, identities: [] };
                      throw cause;
                  })
                : Promise.resolve({ password: true, identities: [] } satisfies BackendAccountSignIn),
        ])
            .then(([loadedAccount, loadedMethods]) => {
                if (!active) return;
                if (loadedAccount.id !== expectedUserId) {
                    webAuth.onAccountChange();
                    throw new Error(m.web_account_changed_reopen_settings());
                }
                setAccount(loadedAccount);
                setSignInMethods(loadedMethods);
            })
            .catch(cause => {
                if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
                if (active) setError(cause instanceof Error ? cause.message : m.web_couldn_t_complete_this_request());
            });
        return () => {
            active = false;
        };
    }, [webAuth, webAuth.session.userId, browserAccount, providers.length]);

    return (
        <SettingsLayout.Section title={m.web_account_and_security()}>
            {feedback}
            {notice && <Text role="status">{notice}</Text>}
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    title={m.web_email()}
                    description={
                        account?.login === null && emailVerification
                            ? m.web_set_a_password_through_recovery_before_changing_your_email()
                            : m.web_your_verified_email_is_used_for_account_recovery()
                    }
                >
                    <div className={styles.inlineActions}>
                        <Text variant="sm" color="secondary">
                            {account?.email ?? m.web_no_verified_email()}
                        </Text>
                        {emailVerification && (
                            <Button
                                size="sm"
                                isDisabled={!account || account.login === null}
                                aria-label={m.web_change_email()}
                                onPress={() => setEditingEmail(!editingEmail)}
                            >
                                {m.web_change()}
                            </Button>
                        )}
                    </div>
                </SettingsLayout.Row>

                {editingEmail && (
                    <SettingsLayout.Block>
                        <form
                            className={styles.stack}
                            onSubmit={event => {
                                event.preventDefault();
                                void run(async () => {
                                    try {
                                        await webAuth.request('email', { email, password });
                                        setNotice(m.web_check_your_email_to_confirm_the_address());
                                        setEditingEmail(false);
                                    } finally {
                                        setPassword('');
                                    }
                                });
                            }}
                        >
                            <Input
                                type="email"
                                aria-label={m.web_new_email_address()}
                                placeholder={m.web_new_email_address()}
                                value={email}
                                onChange={setEmail}
                                isRequired
                                maxLength={254}
                                isDisabled={pending}
                            />
                            <Input
                                type="password"
                                aria-label={m.web_current_password()}
                                placeholder={m.web_current_password()}
                                autoComplete="current-password"
                                value={password}
                                onChange={setPassword}
                                isRequired
                                maxLength={256}
                                isDisabled={pending}
                            />
                            <div className={styles.inlineActions}>
                                <Button type="submit" color="primary" isPending={pending}>
                                    {m.web_verify_email()}
                                </Button>
                            </div>
                        </form>
                    </SettingsLayout.Block>
                )}

                {passwordRecovery && (
                    <SettingsLayout.Row
                        title={m.web_password()}
                        description={m.web_send_a_password_reset_link_to_your_verified_email()}
                    >
                        <Button
                            size="sm"
                            isDisabled={!account?.email || pending}
                            onPress={() =>
                                void run(async () => {
                                    await webAuth.request('recover', { email: account!.email });
                                    setNotice(m.web_check_your_email_for_a_password_reset_link());
                                })
                            }
                        >
                            {m.web_send_reset_link()}
                        </Button>
                    </SettingsLayout.Row>
                )}

                {!browserAccount && externalAccountUrl && (
                    <SettingsLayout.Row
                        title="Password & sign-in methods"
                        description="Change your email, password, or linked accounts in your browser"
                    >
                        <Button
                            size="sm"
                            onPress={() => window.open(externalAccountUrl, '_blank', 'noopener,noreferrer')}
                        >
                            Manage in browser
                        </Button>
                    </SettingsLayout.Row>
                )}

                <SettingsLayout.Row
                    title={browserAccount ? m.web_active_sessions() : 'Signed-in devices'}
                    description={
                        browserAccount
                            ? m.web_manage_browsers_and_clowdy_desktop_sign_ins()
                            : 'Manage signed-in Clowdy Desktop and CLI sessions'
                    }
                >
                    <Button size="sm" onPress={onOpenSessions}>
                        {browserAccount ? m.web_manage_sessions() : 'Manage devices'}
                    </Button>
                </SettingsLayout.Row>
            </SettingsLayout.Card>

            {browserAccount && (providers.length > 0 || (signInMethods && signInMethods.identities.length > 0)) && (
                <SettingsLayout.Card>
                    <SettingsLayout.Block className={styles.stack}>
                        <Text variant="heading-5">{m.web_linked_accounts()}</Text>
                        <Text variant="xs" color="secondary">
                            {m.web_choose_how_you_sign_in_to_clowdy()}
                        </Text>
                        {!signInMethods ? (
                            <Text role="status" color="secondary">
                                {m.web_loading_sign_in_methods()}
                            </Text>
                        ) : (
                            <div className={styles.list}>
                                <GridList
                                    aria-label={m.web_connected_accounts()}
                                    selectionMode="none"
                                    keyboardNavigationBehavior="tab"
                                >
                                    {signInMethods.identities.map(identity => (
                                        <GridListItem
                                            id={identity.provider}
                                            textValue={PROVIDER_NAMES[identity.provider]}
                                            key={identity.provider}
                                        >
                                            <div className={styles.rowContent}>
                                                <Text>
                                                    {PROVIDER_NAMES[identity.provider]}
                                                    {identity.email ? ` (${identity.email})` : ''}
                                                </Text>
                                                <ConfirmButton
                                                    size="sm"
                                                    variant="bordered"
                                                    confirmLabel={m.web_disconnect()}
                                                    isDisabled={
                                                        pending ||
                                                        (!signInMethods.password &&
                                                            !signInMethods.identities.some(
                                                                other =>
                                                                    other.provider !== identity.provider &&
                                                                    providers.includes(other.provider)
                                                            ))
                                                    }
                                                    onConfirm={() =>
                                                        run(async () => {
                                                            await webAuth.request('social/unlink', {
                                                                provider: identity.provider,
                                                            });
                                                            await refreshProviders();
                                                        })
                                                    }
                                                >
                                                    {m.web_disconnect()}
                                                </ConfirmButton>
                                            </div>
                                        </GridListItem>
                                    ))}
                                </GridList>
                            </div>
                        )}
                        {signInMethods &&
                            providers.some(
                                provider => !signInMethods.identities.some(identity => identity.provider === provider)
                            ) && (
                                <div>
                                    <MenuTrigger>
                                        <Button size="sm" isDisabled={pending}>
                                            {m.web_add_account()}
                                        </Button>
                                        <Popover placement="bottom end">
                                            <Menu aria-label={m.web_add_account()}>
                                                {providers
                                                    .filter(
                                                        provider =>
                                                            !signInMethods.identities.some(
                                                                identity => identity.provider === provider
                                                            )
                                                    )
                                                    .map(provider => (
                                                        <MenuItem
                                                            key={provider}
                                                            id={provider}
                                                            text={PROVIDER_NAMES[provider]}
                                                            onAction={() =>
                                                                void run(async () => {
                                                                    const result = await webAuth.request<{
                                                                        url: string;
                                                                    }>('social/start', { provider, intent: 'link' });
                                                                    if (webAuth.onSocialRedirect) {
                                                                        webAuth.onSocialRedirect(
                                                                            result.url,
                                                                            '/account'
                                                                        );
                                                                    } else {
                                                                        window.sessionStorage.setItem(
                                                                            'clowdy-auth-return',
                                                                            '/account'
                                                                        );
                                                                        window.location.assign(result.url);
                                                                    }
                                                                })
                                                            }
                                                        />
                                                    ))}
                                            </Menu>
                                        </Popover>
                                    </MenuTrigger>
                                </div>
                            )}
                    </SettingsLayout.Block>
                </SettingsLayout.Card>
            )}

            <SettingsLayout.Card>
                <SettingsLayout.Row title={m.web_sign_out()}>
                    <Button
                        variant="ghost"
                        color="danger"
                        aria-label={m.web_sign_out()}
                        isPending={pending}
                        onPress={() =>
                            void run(async () => {
                                await webAuth.request('logout', {});
                                webAuth.onSignedOut();
                            })
                        }
                    >
                        <Logout />
                        {m.web_sign_out()}
                    </Button>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

function SessionsPane({ webAuth }: { webAuth: WebAuthBridge }) {
    const browserAccount = webAuth.capabilities.browserAccount !== false;
    const [browser, setBrowser] = useState<WebAuthAccess[]>([]);
    const [desktop, setDesktop] = useState<WebAuthAccess[]>([]);
    const [loaded, setLoaded] = useState(false);
    const { run, pending, setError, feedback } = useWebAction(webAuth);
    const generation = useRef(0);

    async function refresh() {
        const current = ++generation.current;
        const [b, d] = await Promise.all([
            browserAccount ? webAuth.request<WebAuthAccess[]>('sessions') : Promise.resolve([]),
            webAuth.request<WebAuthAccess[]>('credentials'),
        ]);
        if (current !== generation.current) return;
        setBrowser(b);
        setDesktop(d);
        setLoaded(true);
    }

    useEffect(() => {
        const current = ++generation.current;
        setLoaded(false);
        setBrowser([]);
        setDesktop([]);
        setError('');
        void Promise.all([
            browserAccount ? webAuth.request<WebAuthAccess[]>('sessions') : Promise.resolve([]),
            webAuth.request<WebAuthAccess[]>('credentials'),
        ])
            .then(([b, d]) => {
                if (current !== generation.current) return;
                setBrowser(b);
                setDesktop(d);
                setLoaded(true);
            })
            .catch(cause => {
                if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
                if (current === generation.current) {
                    setError(cause instanceof Error ? cause.message : m.web_couldn_t_complete_this_request());
                }
            });
        return () => {
            ++generation.current;
        };
    }, [webAuth, webAuth.session.userId]);

    return (
        <SettingsLayout.Page>
            {feedback}
            {!loaded && (
                <Text role="status" color="secondary">
                    {m.web_loading_sessions()}
                </Text>
            )}
            {(browserAccount
                ? [
                      { title: m.web_browser_sessions(), items: browser, path: 'revoke' as const },
                      { title: m.web_desktop_sign_ins(), items: desktop, path: 'credential-revoke' as const },
                  ]
                : [{ title: m.web_desktop_sign_ins(), items: desktop, path: 'credential-revoke' as const }]
            ).map(group => (
                <SettingsLayout.Section key={group.path} title={group.title}>
                    <SettingsLayout.Card>
                        <div className={styles.list}>
                            <GridList
                                aria-label={group.title}
                                selectionMode="none"
                                keyboardNavigationBehavior="tab"
                                renderEmptyState={() => (loaded ? m.web_no_active_sessions() : '')}
                            >
                                {[...group.items]
                                    .sort(
                                        (a, b) =>
                                            Number(!!b.current) - Number(!!a.current) ||
                                            (b.expiresAt ?? Number.MAX_SAFE_INTEGER) -
                                                (a.expiresAt ?? Number.MAX_SAFE_INTEGER)
                                    )
                                    .map(item => (
                                        <GridListItem
                                            key={item.id}
                                            id={item.id}
                                            textValue={item.current ? m.web_this_browser() : group.title}
                                        >
                                            <div className={styles.rowContent}>
                                                <div className={styles.sessionIdentity}>
                                                    {group.path === 'revoke' ? <Laptop /> : <Devices />}
                                                    <div className={styles.sessionDetails}>
                                                        <div className={styles.inlineActions}>
                                                            <Text>
                                                                {group.path === 'revoke'
                                                                    ? m.web_browser_session()
                                                                    : m.web_desktop_sign_in()}
                                                            </Text>
                                                            {item.current && (
                                                                <Chip tone="accent">{m.web_current_session()}</Chip>
                                                            )}
                                                        </div>
                                                        <Text variant="xs" color="secondary">
                                                            {item.expiresAt
                                                                ? m.web_expires({ time: formatTime(item.expiresAt) })
                                                                : m.web_no_expiration()}
                                                        </Text>
                                                    </div>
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
                                                                      ? m.web_until({
                                                                            time: formatTime(item.expiresAt),
                                                                        })
                                                                      : m.web_with_no_expiry(),
                                                              })
                                                    }
                                                    isDisabled={pending}
                                                    onConfirm={() =>
                                                        run(async () => {
                                                            await webAuth.request(group.path, { id: item.id });
                                                            if (item.current) webAuth.onSignedOut();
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
                        </div>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            ))}
            {browserAccount && (
                <SettingsLayout.Section title={m.web_sign_out_everywhere()}>
                    <SettingsLayout.Card>
                        <SettingsLayout.Row
                            title={m.web_sign_out_everywhere()}
                            description={m.web_ends_every_browser_session_and_desktop_sign_in_including_this_browser()}
                        >
                            <ConfirmButton
                                color="danger"
                                size="sm"
                                variant="bordered"
                                isDisabled={pending}
                                confirmLabel={m.common_confirm()}
                                onConfirm={() =>
                                    run(async () => {
                                        await webAuth.request('revoke-all', {});
                                        webAuth.onSignedOut();
                                    })
                                }
                            >
                                {m.web_sign_out_everywhere()}
                            </ConfirmButton>
                        </SettingsLayout.Row>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
}

/** Settings > Account: profile avatar/name, verified email, password recovery, linked OAuth providers, and sessions. */
export const AccountPage = observer(function AccountPage() {
    const root = useRootStore();
    const { push, stack } = useSettingsLayout();
    const webAuth = root.webAuth;
    const sessionsLabel =
        webAuth?.capabilities.browserAccount === false ? 'Signed-in devices' : m.web_active_sessions();

    useEffect(() => {
        if (root.ui.settingsAccountSection === 'sessions') {
            if (!stack.some(item => item.id === 'sessions')) {
                push({ id: 'sessions', label: sessionsLabel });
            }
            root.ui.setSettingsAccountSection(null);
        }
    }, [root.ui, root.ui.settingsAccountSection, push, stack, sessionsLabel]);

    if (!webAuth) return null;
    const showingSessions = stack.some(item => item.id === 'sessions');

    return (
        <>
            <SettingsLayout.Pane paneKey={showingSessions ? 'sessions' : undefined}>
                {showingSessions && <SessionsPane webAuth={webAuth} />}
            </SettingsLayout.Pane>
            <SettingsLayout.Page description={m.web_choose_how_you_sign_in_to_clowdy()}>
                <ProfileSection webAuth={webAuth} onRefreshBackends={() => void root.backends?.refresh()} />
                <SecuritySection
                    webAuth={webAuth}
                    onOpenSessions={() => push({ id: 'sessions', label: sessionsLabel })}
                />
            </SettingsLayout.Page>
        </>
    );
});
