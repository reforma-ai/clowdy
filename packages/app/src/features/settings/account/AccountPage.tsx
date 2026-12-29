import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ConfirmButton } from '@clowdy/components/ConfirmButton';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, Menu, MenuItem, MenuTrigger, RowControls } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import { formatDateTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { Devices, Laptop, Mobile, Tablet } from '@clowdy/icons/16';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID, CLOUD_BACKEND_NAME } from '../../../bridge/backends';
import { LinkButton } from '../../../shared/LinkButton';
import { useRootStore } from '../../../stores';
import { isThisComputer, platformLabel } from '../../backends/backendsView';
import { ClientTrustNotice } from '../../backends/ClientTrustNotice';
import { describeClientAgent } from '../../backends/clientDevice';
import { systemIcon } from '../../backends/DeviceIcon';
import { leavesOrganizations, sharedOrganizationNames } from '../../backends/sharedOrganizations';
import { UserAvatar } from '../../backends/UserAvatar';
import styles from './AccountPage.module.css';

import type {
    BackendAccountSignIn,
    BackendBrowserAccount,
    BackendBrowserProfile,
    BackendClientTrustStatus,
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
        <SettingsLayout.Section title={m.web_profile()} searchId="account.profile">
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

function SecuritySection({
    webAuth,
    onOpenSessions,
    showSignOut,
}: {
    webAuth: WebAuthBridge;
    onOpenSessions: () => void;
    showSignOut: boolean;
}) {
    const root = useRootStore();
    const [sessionCount, setSessionCount] = useState<number>();
    useEffect(() => {
        let active = true;
        void loadSessions(webAuth)
            .then(items => {
                if (active) setSessionCount(items.length);
            })
            .catch(() => {});
        return () => {
            active = false;
        };
    }, [webAuth]);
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
        <SettingsLayout.Section title={m.web_account_and_security()} searchId="account.security">
            {feedback}
            {notice && <Text role="status">{notice}</Text>}
            <SettingsLayout.Card divided>
                <SettingsLayout.Row
                    searchId="account.email"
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
                        <LinkButton href={externalAccountUrl}>Manage in browser</LinkButton>
                    </SettingsLayout.Row>
                )}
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
            <GridList className={styles.sessionEntry} aria-label={m.web_active_sessions()} selectionMode="none">
                <GridListItem id="sessions" textValue={m.web_active_sessions()} onAction={onOpenSessions}>
                    <div className={styles.rowContent}>
                        <div className={styles.sessionDetails}>
                            <Text variant="heading-5">{m.web_active_sessions()}</Text>
                            <Text variant="sm" color="secondary">
                                {m.web_devices_that_can_access_your_account()}
                            </Text>
                        </div>
                        <Text variant="sm" color="secondary">
                            {sessionCount === undefined ? '' : m.web_active_sessions_count({ count: sessionCount })} ›
                        </Text>
                    </div>
                </GridListItem>
            </GridList>
            {showSignOut && (
                <div className={styles.inlineActions}>
                    <Button
                        color="secondary"
                        variant="filled"
                        size="sm"
                        isPending={pending}
                        onPress={() => {
                            const store = root.backends;
                            const connection = store?.connectionOfBackend(webAuth.session.backendId);
                            const isCloud = !connection || connection.id === CLOUD_BACKEND_CONNECTION_ID;
                            const directory = connection ? store?.directories.get(connection.id) : undefined;
                            const thisDevice =
                                connection && store
                                    ? directory?.machines.find(machine =>
                                          isThisComputer(machine, connection.backendId, store.worker.memberships)
                                      )
                                    : undefined;
                            const name = connection?.name ?? CLOUD_BACKEND_NAME;
                            openConfirmModal({
                                title: m.desktop_connections_sign_out_of_v0({ v0: name }),
                                message: [
                                    isCloud
                                        ? m.desktop_connections_sign_out_cloud_message()
                                        : m.desktop_connections_sign_out_server_message(),
                                    ...leavesOrganizations(sharedOrganizationNames(thisDevice, directory?.teams)),
                                ].join(' '),
                                confirmLabel: m.desktop_connections_sign_out(),
                                destructive: true,
                                errorIn: 'dialog',
                                onConfirm: async () => {
                                    await webAuth.request('logout', {});
                                    webAuth.onSignedOut();
                                },
                            });
                        }}
                    >
                        {m.web_sign_out()}
                    </Button>
                </div>
            )}
        </SettingsLayout.Section>
    );
}

type SessionItem = WebAuthAccess & { path: 'revoke' | 'credential-revoke' };

async function loadSessions(webAuth: WebAuthBridge): Promise<SessionItem[]> {
    const [browser, desktop] = await Promise.all([
        webAuth.request<WebAuthAccess[]>('sessions'),
        webAuth.request<WebAuthAccess[]>('credentials'),
    ]);
    return [
        ...browser.map(item => ({ ...item, path: 'revoke' as const })),
        ...desktop.map(item => ({ ...item, path: 'credential-revoke' as const })),
    ].sort(bySessionUse);
}

/** The one in use first, then the ones used last. */
const bySessionUse = (a: SessionItem, b: SessionItem) =>
    Number(!!b.current) - Number(!!a.current) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

function sessionInfo(item: SessionItem): { icon: typeof Devices; title: string; system?: string } {
    if (item.path === 'credential-revoke') {
        return {
            icon: item.platform ? systemIcon({ platform: item.platform }) : Devices,
            title: item.name || m.web_desktop_app(),
            system: item.platform ? platformLabel(item.platform) : undefined,
        };
    }
    const ua = item.userAgent ?? '';
    const { browser, platform } = describeClientAgent(ua);
    return {
        icon: /iPhone|Android.*Mobile/.test(ua) ? Mobile : /iPad|Android/.test(ua) ? Tablet : Laptop,
        title: browser || item.name || m.web_unknown_device(),
        system: platform,
    };
}

function sessionDetails(system: string | undefined, updatedAt: number | null | undefined): string | undefined {
    if (!updatedAt) return system;
    const time = formatTime(updatedAt);
    return system ? m.web_session_details({ system, time }) : m.web_last_active({ time });
}

const clientIdOf = (item: SessionItem) => `${item.path === 'revoke' ? 'browser' : 'desktop'}:${item.id}`;

function SessionList({
    title,
    items,
    trust,
    pending,
    onRevokeAccess,
    onSignOut,
}: {
    title: string;
    items: SessionItem[];
    trust?: BackendClientTrustStatus;
    pending: boolean;
    onRevokeAccess: (clientId: string) => Promise<void>;
    onSignOut: (item: SessionItem) => Promise<void>;
}) {
    if (items.length === 0) return null;

    return (
        <SettingsLayout.Section title={title}>
            <SettingsLayout.Card divided={false} className={styles.sessionCard}>
                <GridList
                    aria-label={title}
                    selectionMode="none"
                    className={styles.sessionList}
                    keyboardNavigationBehavior="tab"
                    dependencies={[trust, pending]}
                    items={items}
                >
                    {item => {
                        const { icon: Icon, title: name, system } = sessionInfo(item);
                        const clientId = clientIdOf(item);
                        const trusted = trust?.clients.some(client => client.id === clientId);
                        return (
                            <GridListItem id={item.id} textValue={name}>
                                <Slot as="div" slot="label">
                                    <SettingsLayout.Row
                                        className={styles.sessionRow}
                                        icon={
                                            <span className={styles.sessionBadge}>
                                                <Icon size={16} aria-hidden />
                                            </span>
                                        }
                                        title={
                                            <span className={styles.sessionTitle}>
                                                {name}
                                                {item.current && (
                                                    <Chip size="xs" tone="accent" shape="pill">
                                                        {m.web_current_session()}
                                                    </Chip>
                                                )}
                                                {trusted && (
                                                    <Chip size="xs" tone="neutral" shape="pill">
                                                        {m.web_trusted_for_remote_access()}
                                                    </Chip>
                                                )}
                                            </span>
                                        }
                                        description={sessionDetails(system, item.updatedAt)}
                                    >
                                        <RowControls className={styles.inlineActions}>
                                            {trusted && (
                                                <ConfirmButton
                                                    size="sm"
                                                    variant="filled"
                                                    color="secondary"
                                                    isDisabled={pending}
                                                    confirmLabel={m.desktop_connections_revoke_access()}
                                                    confirmColor="danger"
                                                    onConfirm={() => onRevokeAccess(clientId)}
                                                >
                                                    {m.desktop_connections_revoke_access()}
                                                </ConfirmButton>
                                            )}
                                            <ConfirmButton
                                                size="sm"
                                                variant="filled"
                                                color="secondary"
                                                isDisabled={pending}
                                                className={styles.sessionSignOut}
                                                confirmLabel={item.machineId ? m.web_sign_out_app() : m.web_sign_out()}
                                                confirmColor="danger"
                                                onConfirm={() => onSignOut(item)}
                                            >
                                                {m.web_sign_out()}
                                            </ConfirmButton>
                                        </RowControls>
                                    </SettingsLayout.Row>
                                </Slot>
                            </GridListItem>
                        );
                    }}
                </GridList>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

function SessionsPane({ webAuth }: { webAuth: WebAuthBridge }) {
    const root = useRootStore();
    const [items, setItems] = useState<SessionItem[]>();
    const [trust, setTrust] = useState<BackendClientTrustStatus>();
    const { run, pending, feedback } = useWebAction(webAuth);
    useEffect(() => {
        let active = true;
        void run(async () => {
            const loaded = await loadSessions(webAuth);
            if (active) setItems(loaded);
        });
        return () => {
            active = false;
        };
    }, [webAuth]);

    const revokeAccess = (clientId: string) =>
        run(async () => {
            const store = root.backends;
            const connection = store?.activeRemote;
            if (
                !store ||
                !connection ||
                connection.backendId !== webAuth.session.backendId ||
                connection.user?.id !== webAuth.session.userId
            )
                return;
            await store.request(connection.id, 'DELETE', `/v1/client-trust/${encodeURIComponent(clientId)}`);
            setTrust(
                current =>
                    current && {
                        ...current,
                        trusted: current.id !== clientId && current.trusted,
                        clients: current.clients.filter(client => client.id !== clientId),
                    }
            );
            void store.refreshDirectory(connection);
        });

    const signOut = (item: SessionItem) =>
        run(async () => {
            await webAuth.request(item.current ? 'logout' : item.path, item.current ? {} : { id: item.id });
            if (item.current) webAuth.onSignedOut();
            else setItems(await loadSessions(webAuth));
        });

    const lists = { trust, pending, onRevokeAccess: revokeAccess, onSignOut: signOut };

    return (
        <SettingsLayout.Page>
            {feedback}
            <ClientTrustNotice inAccount onStatus={setTrust} />
            <SettingsLayout.Section
                searchId="account.sessions"
                title={m.web_active_sessions()}
                description={m.web_devices_that_can_access_your_account()}
                gap="xl"
                action={
                    items?.some(item => !item.current) && (
                        <ConfirmButton
                            color="secondary"
                            variant="filled"
                            size="sm"
                            aria-label={m.web_sign_out_others()}
                            isDisabled={pending}
                            confirmLabel={m.web_sign_out_others()}
                            confirmColor="danger"
                            onConfirm={() =>
                                run(async () => {
                                    await webAuth.request('revoke-others', {});
                                    setItems(await loadSessions(webAuth));
                                })
                            }
                        >
                            {m.web_sign_out_others()}
                        </ConfirmButton>
                    )
                }
            >
                {!items && <Text role="status">{m.web_loading_sessions()}</Text>}
                {items?.length === 0 && <SettingsLayout.EmptyCard label={m.web_no_active_sessions()} />}
                {!!items?.length && (
                    <SettingsLayout.Page>
                        <SessionList
                            title={m.web_desktop_apps()}
                            items={items.filter(item => item.path === 'credential-revoke')}
                            {...lists}
                        />
                        <SessionList
                            title={m.web_browsers()}
                            items={items.filter(item => item.path === 'revoke')}
                            {...lists}
                        />
                    </SettingsLayout.Page>
                )}
            </SettingsLayout.Section>
        </SettingsLayout.Page>
    );
}

/** Settings > Account: profile avatar/name, verified email, password recovery, linked OAuth providers, and sessions. */
export const AccountPage = observer(function AccountPage() {
    const root = useRootStore();
    const { push, stack } = useSettingsLayout();
    const webAuth = root.webAuth;
    const sessionsLabel = m.web_active_sessions();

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
                {showingSessions && (
                    <SessionsPane
                        key={JSON.stringify([
                            webAuth.session.backendId,
                            webAuth.session.userId,
                            root.backends?.activeRemote?.url,
                        ])}
                        webAuth={webAuth}
                    />
                )}
            </SettingsLayout.Pane>
            <SettingsLayout.Page description={m.web_choose_how_you_sign_in_to_clowdy()}>
                <ProfileSection webAuth={webAuth} onRefreshBackends={() => void root.backends?.refresh()} />
                <SecuritySection
                    webAuth={webAuth}
                    showSignOut={!root.isWebPage}
                    onOpenSessions={() => push({ id: 'sessions', label: sessionsLabel })}
                />
            </SettingsLayout.Page>
        </>
    );
});
