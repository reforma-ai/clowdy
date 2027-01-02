import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Input } from '@clowdy/components/Input';
import { GridList, GridListItem, Menu, MenuItem, MenuTrigger, RowControls } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout, useSettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { formatDateTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight } from '@clowdy/icons/14';
import { Devices, Laptop, Mobile, Tablet } from '@clowdy/icons/16';
import {
    BrowserArc,
    BrowserBrave,
    BrowserChrome,
    BrowserChromium,
    BrowserEdge,
    BrowserFirefox,
    BrowserOpera,
    BrowserSafari,
    BrowserSamsungInternet,
    BrowserVivaldi,
    OsAndroid,
    OsLinux,
    OsWindows,
} from '@clowdy/icons/assets';
import { Apple, Github, Gitlab, Google } from '@clowdy/icons/logo';
import { openExternalUrl } from '@clowdy/lib/externalLink';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID, CLOUD_BACKEND_NAME } from '../../../bridge/backends';
import { LinkButton } from '../../../shared/LinkButton';
import { useRootStore } from '../../../stores';
import { CloudSection, hasCloudCardSignOut } from '../../backends/BackendsPage';
import { backends } from '../../backends/backendsStore';
import { isThisComputer, platformLabel } from '../../backends/backendsView';
import { ClientTrustNotice } from '../../backends/ClientTrustNotice';
import { describeClientAgent } from '../../backends/clientDevice';
import { systemIcon } from '../../backends/DeviceIcon';
import { leavesOrganizations, sharedOrganizationNames } from '../../backends/sharedOrganizations';
import { UserAvatar } from '../../backends/UserAvatar';
import { useDraftField } from '../useDraftField';
import styles from './AccountPage.module.css';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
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
const PROVIDER_ICONS = { google: Google, github: Github, gitlab: Gitlab } as const;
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
    const [pendingAvatar, setPendingAvatar] = useState(false);
    const [error, setError] = useState('');
    const [failedSrc, setFailedSrc] = useState<string>();
    const upload = useRef<HTMLInputElement>(null);
    const mounted = useRef(true);
    const savingName = useRef(false);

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
        setError('');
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
            })
            .catch(cause => {
                if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
                if (active) setError(cause instanceof Error ? cause.message : m.web_couldn_t_save_your_profile());
            });
        return () => {
            active = false;
        };
    }, [webAuth, webAuth.session.userId]);

    const saveProfile = async (patch: ProfilePatch): Promise<boolean> => {
        try {
            const saved = await webAuth.request<BackendBrowserProfile>('profile', patch);
            if (saved.id !== webAuth.session.userId) {
                webAuth.onAccountChange();
                throw new Error(m.web_account_changed_reopen_settings());
            }
            if (!mounted.current) return false;
            setProfile(saved);
            setFailedSrc(undefined);
            setError('');
            webAuth.onProfileChange?.(saved);
            onRefreshBackends?.();
            return true;
        } catch (cause) {
            if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
            const message = cause instanceof Error ? cause.message : m.web_couldn_t_save_your_profile();
            if (mounted.current) setError(message);
            toast.error({ message });
            return false;
        }
    };

    const saveAvatar = async (next: BackendProfileAvatarUpdate) => {
        if (!profile || pendingAvatar) return;
        setPendingAvatar(true);
        try {
            await saveProfile({ name: profile.name, avatar: next });
        } finally {
            if (mounted.current) setPendingAvatar(false);
        }
    };

    const { fieldProps } = useDraftField(profile?.name ?? '', async draft => {
        const trimmed = draft.trim();
        if (!profile || !trimmed || trimmed === profile.name) return true;
        if (savingName.current) return false;
        savingName.current = true;
        try {
            return !(await saveProfile({ name: trimmed }));
        } finally {
            savingName.current = false;
        }
    });

    const shown = profile?.avatar;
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
            {!profile && !error && <SettingsLayout.Loading label={m.web_loading_profile()} />}
            <SettingsLayout.Card>
                <SettingsLayout.Row
                    title={m.web_name()}
                    description={m.web_your_name_as_it_will_appear_to_others()}
                    controlWidth="16rem"
                >
                    <Input
                        {...fieldProps}
                        type="text"
                        aria-label={m.web_name()}
                        maxLength={200}
                        size="sm"
                        variant="bordered"
                        className={styles.nameField}
                        isDisabled={!profile}
                    >
                        <span slot="prefix" className={styles.iconSlot} onClick={event => event.stopPropagation()}>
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
                                        void prepareAvatar(file)
                                            .then(dataUrl => saveAvatar({ kind: 'upload', dataUrl }))
                                            .catch(cause => {
                                                const message =
                                                    cause instanceof Error
                                                        ? cause.message
                                                        : m.web_couldn_t_save_your_profile();
                                                if (mounted.current) setError(message);
                                                toast.error({ message });
                                            });
                                    }
                                }}
                            />
                            <MenuTrigger>
                                <Button
                                    variant="transparent"
                                    size="sm"
                                    iconOnly
                                    className={styles.avatarButton}
                                    aria-label={m.web_change_avatar()}
                                    isDisabled={!profile || pendingAvatar}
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
                                        <UserAvatar
                                            userId={webAuth.session.userId}
                                            size="sm"
                                            className={styles.profileAvatar}
                                        />
                                    )}
                                </Button>
                                <Popover placement="bottom start">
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
                                                onAction={() => void saveAvatar({ kind: 'gravatar' })}
                                            />
                                        )}
                                        {shown?.kind !== 'gaze' && (
                                            <MenuItem
                                                id="remove"
                                                text={m.web_remove()}
                                                onAction={() => void saveAvatar({ kind: 'gaze' })}
                                            />
                                        )}
                                    </Menu>
                                </Popover>
                            </MenuTrigger>
                        </span>
                    </Input>
                </SettingsLayout.Row>
            </SettingsLayout.Card>
        </SettingsLayout.Section>
    );
}

function SecuritySection({
    webAuth,
    showSignOut,
    onOpenSessions,
}: {
    webAuth: WebAuthBridge;
    showSignOut: boolean;
    onOpenSessions: () => void;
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
    const browserAccount = webAuth.capabilities.browserAccount !== false;
    const externalAccountUrl = webAuth.capabilities.externalAccountUrl;
    const effectiveCapabilities = account?.capabilities ?? webAuth.capabilities;
    const { emailVerification, passwordRecovery, providers } = effectiveCapabilities;
    const hasNativeSecurity = browserAccount || Boolean(account?.capabilities);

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
        void webAuth
            .request<BackendBrowserAccount>('account')
            .then(async loadedAccount => {
                if (!active) return;
                if (loadedAccount.id !== expectedUserId) {
                    webAuth.onAccountChange();
                    throw new Error(m.web_account_changed_reopen_settings());
                }
                setAccount(loadedAccount);
                const resolvedProviders = loadedAccount.capabilities?.providers ?? webAuth.capabilities.providers;
                const canLoadMethods =
                    (browserAccount || Boolean(loadedAccount.capabilities)) && resolvedProviders.length > 0;
                const loadedMethods = canLoadMethods
                    ? await webAuth.request<BackendAccountSignIn>('social/identities').catch(cause => {
                          if (webAuth.statusOfError?.(cause) === 404) return { password: true, identities: [] };
                          throw cause;
                      })
                    : ({ password: true, identities: [] } satisfies BackendAccountSignIn);
                if (active) setSignInMethods(loadedMethods);
            })
            .catch(cause => {
                if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
                if (active) setError(cause instanceof Error ? cause.message : m.web_couldn_t_complete_this_request());
            });
        return () => {
            active = false;
        };
    }, [webAuth, webAuth.session.userId, browserAccount, webAuth.capabilities.providers]);

    return (
        <>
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

                    {!hasNativeSecurity && account && externalAccountUrl && (
                        <SettingsLayout.Row
                            title="Password & sign-in methods"
                            description="Change your email, password, or linked accounts in your browser"
                        >
                            <LinkButton href={externalAccountUrl}>Manage in browser</LinkButton>
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>

                <SettingsLayout.Card divided={false} className={styles.sessionCard}>
                    <GridList className={styles.sessionList} aria-label={m.web_active_sessions()} selectionMode="none">
                        <GridListItem id="sessions" textValue={m.web_active_sessions()} onAction={onOpenSessions}>
                            <Slot as="div" slot="label">
                                <SettingsLayout.Row
                                    className={styles.sessionRow}
                                    title={m.web_active_sessions()}
                                    description={m.web_devices_that_can_access_your_account()}
                                >
                                    <span className={styles.sessionEntryTrailing}>
                                        {sessionCount !== undefined && (
                                            <Text variant="sm" color="secondary">
                                                {m.web_active_sessions_count({ count: sessionCount })}
                                            </Text>
                                        )}
                                        <ChevronRight size={14} aria-hidden />
                                    </span>
                                </SettingsLayout.Row>
                            </Slot>
                        </GridListItem>
                    </GridList>
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            {hasNativeSecurity && (providers.length > 0 || (signInMethods && signInMethods.identities.length > 0)) && (
                <SettingsLayout.Section
                    title={m.web_linked_accounts()}
                    description={m.web_choose_how_you_sign_in_to_clowdy()}
                >
                    {!signInMethods ? (
                        <SettingsLayout.Loading label={m.web_loading_sign_in_methods()} />
                    ) : signInMethods.identities.length > 0 ? (
                        <SettingsLayout.Card divided={false} className={styles.sessionCard}>
                            <GridList
                                aria-label={m.web_connected_accounts()}
                                className={styles.sessionList}
                                selectionMode="none"
                                keyboardNavigationBehavior="tab"
                                items={signInMethods.identities.map(identity => ({
                                    ...identity,
                                    id: identity.provider,
                                }))}
                                dependencies={[pending, signInMethods.password, providers]}
                            >
                                {identity => {
                                    const ProviderIcon = PROVIDER_ICONS[identity.provider];
                                    return (
                                        <GridListItem
                                            id={identity.provider}
                                            textValue={PROVIDER_NAMES[identity.provider]}
                                        >
                                            <Slot as="div" slot="label">
                                                <SettingsLayout.Row
                                                    className={styles.sessionRow}
                                                    icon={
                                                        <span className={styles.sessionBadge}>
                                                            <ProviderIcon size={16} aria-hidden />
                                                        </span>
                                                    }
                                                    title={PROVIDER_NAMES[identity.provider]}
                                                    description={identity.email ?? undefined}
                                                >
                                                    <RowControls className={styles.inlineActions}>
                                                        <Button
                                                            size="sm"
                                                            variant="filled"
                                                            color="secondary"
                                                            isDisabled={
                                                                pending ||
                                                                (!signInMethods.password &&
                                                                    !signInMethods.identities.some(
                                                                        other =>
                                                                            other.provider !== identity.provider &&
                                                                            providers.includes(other.provider)
                                                                    ))
                                                            }
                                                            onPress={() =>
                                                                openConfirmModal({
                                                                    title: m.web_disconnect_title({
                                                                        provider: PROVIDER_NAMES[identity.provider],
                                                                    }),
                                                                    message: m.web_disconnect_message(),
                                                                    confirmLabel: m.web_disconnect(),
                                                                    destructive: true,
                                                                    initialFocus: 'cancel',
                                                                    onConfirm: () =>
                                                                        run(async () => {
                                                                            await webAuth.request('social/unlink', {
                                                                                provider: identity.provider,
                                                                            });
                                                                            await refreshProviders();
                                                                        }),
                                                                })
                                                            }
                                                        >
                                                            {m.web_disconnect()}
                                                        </Button>
                                                    </RowControls>
                                                </SettingsLayout.Row>
                                            </Slot>
                                        </GridListItem>
                                    );
                                }}
                            </GridList>
                        </SettingsLayout.Card>
                    ) : null}
                    {signInMethods &&
                        providers.some(
                            provider => !signInMethods.identities.some(identity => identity.provider === provider)
                        ) && (
                            <SettingsLayout.ListActions>
                                <MenuTrigger>
                                    <Button variant="filled" color="secondary" size="sm" isDisabled={pending}>
                                        {m.web_add_account()}
                                    </Button>
                                    <Popover placement="bottom start">
                                        <Menu aria-label={m.web_add_account()}>
                                            {providers
                                                .filter(
                                                    provider =>
                                                        !signInMethods.identities.some(
                                                            identity => identity.provider === provider
                                                        )
                                                )
                                                .map(provider => {
                                                    const ProviderIcon = PROVIDER_ICONS[provider];
                                                    return (
                                                        <MenuItem
                                                            key={provider}
                                                            id={provider}
                                                            icon={<ProviderIcon size={14} aria-hidden />}
                                                            text={PROVIDER_NAMES[provider]}
                                                            onAction={() =>
                                                                void run(async () => {
                                                                    if (!browserAccount && externalAccountUrl) {
                                                                        openExternalUrl(externalAccountUrl);
                                                                        return;
                                                                    }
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
                                                    );
                                                })}
                                        </Menu>
                                    </Popover>
                                </MenuTrigger>
                            </SettingsLayout.ListActions>
                        )}
                </SettingsLayout.Section>
            )}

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
                                message: root.isWebPage
                                    ? m.desktop_connections_sign_out_browser_message()
                                    : [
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
        </>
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

function browserIconOf(ua: string, browser?: string) {
    if (/SamsungBrowser/i.test(ua)) return BrowserSamsungInternet;
    if (/OPR\/|Opera/i.test(ua)) return BrowserOpera;
    if (/Vivaldi/i.test(ua)) return BrowserVivaldi;
    if (/Brave/i.test(ua)) return BrowserBrave;
    if (/Arc\//i.test(ua)) return BrowserArc;
    if (browser === 'Edge' || /Edg(?:A|iOS)?\//i.test(ua)) return BrowserEdge;
    if (browser === 'Firefox' || /Firefox\/|FxiOS\//i.test(ua)) return BrowserFirefox;
    if (/Chromium/i.test(ua)) return BrowserChromium;
    if (browser === 'Chrome' || /Chrome\/|CriOS\//i.test(ua)) return BrowserChrome;
    if (browser === 'Safari' || /Safari\//i.test(ua)) return BrowserSafari;
    return undefined;
}

function platformBadgeIconOf(platform?: string) {
    if (!platform) return undefined;
    if (platform === 'Android') return OsAndroid;
    if (platform === 'Windows') return OsWindows;
    if (platform === 'Linux') return OsLinux;
    if (platform === 'macOS' || platform.includes('iOS') || platform.includes('iPadOS')) return Apple;
    return undefined;
}

function sessionInfo(item: SessionItem): {
    icon: typeof Devices;
    iconSize: number;
    badgeIcon?: typeof Devices;
    title: string;
    system?: string;
} {
    if (item.path === 'credential-revoke') {
        return {
            icon: item.platform ? systemIcon({ platform: item.platform }) : Devices,
            iconSize: 16,
            title: item.name || m.web_desktop_app(),
            system: item.platform ? platformLabel(item.platform) : undefined,
        };
    }
    const ua = item.userAgent ?? '';
    const { browser, platform } = describeClientAgent(ua);
    const browserIcon = browserIconOf(ua, browser);
    return {
        icon: browserIcon ?? (/iPhone|Android.*Mobile/.test(ua) ? Mobile : /iPad|Android/.test(ua) ? Tablet : Laptop),
        iconSize: browserIcon ? 18 : 16,
        badgeIcon: platformBadgeIconOf(platform),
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
    onSignOut,
}: {
    title: string;
    items: SessionItem[];
    trust?: BackendClientTrustStatus;
    pending: boolean;
    onSignOut: (item: SessionItem) => void;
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
                    dependencies={[trust, pending, onSignOut]}
                    items={items}
                >
                    {item => {
                        const { icon: Icon, iconSize, badgeIcon: BadgeIcon, title: name, system } = sessionInfo(item);
                        const clientId = clientIdOf(item);
                        const trusted = trust?.clients.some(client => client.id === clientId);
                        return (
                            <GridListItem id={item.id} textValue={name}>
                                <Slot as="div" slot="label">
                                    <SettingsLayout.Row
                                        className={styles.sessionRow}
                                        icon={
                                            <span className={styles.sessionBadge}>
                                                <Icon size={iconSize} aria-hidden />
                                                {BadgeIcon && (
                                                    <span className={styles.sessionOsBadge}>
                                                        <BadgeIcon size={10} aria-hidden />
                                                    </span>
                                                )}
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
                                            <Button
                                                size="sm"
                                                variant="filled"
                                                color="secondary"
                                                isDisabled={pending}
                                                className={styles.sessionSignOut}
                                                onPress={() => onSignOut(item)}
                                            >
                                                {m.web_sign_out()}
                                            </Button>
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
    const [items, setItems] = useState<SessionItem[]>();
    const [trust, setTrust] = useState<BackendClientTrustStatus>();
    const { run, pending, setError, feedback } = useWebAction(webAuth);
    useEffect(() => {
        let active = true;
        setError('');
        void loadSessions(webAuth)
            .then(loaded => {
                if (active) setItems(loaded);
            })
            .catch(cause => {
                if (!active) return;
                if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
                setError(cause instanceof Error ? cause.message : m.web_couldn_t_complete_this_request());
            });
        return () => {
            active = false;
        };
    }, [webAuth, setError]);

    const confirmSessionAction = (
        options: Pick<OpenConfirmModalOptions, 'title' | 'description' | 'message' | 'confirmLabel' | 'onConfirm'>
    ) => {
        openConfirmModal({
            ...options,
            destructive: true,
            initialFocus: 'cancel',
            errorIn: 'dialog',
            onConfirm: async () => {
                try {
                    await options.onConfirm();
                } catch (cause) {
                    if (webAuth.statusOfError?.(cause) === 401) webAuth.onAccountChange();
                    throw cause;
                }
            },
        });
    };

    const describeSession = (item: SessionItem) => {
        const { title, system } = sessionInfo(item);
        const details = sessionDetails(system, item.updatedAt);
        return (
            <>
                {title}
                {details && (
                    <>
                        <br />
                        {details}
                    </>
                )}
            </>
        );
    };

    const signOut = (item: SessionItem) => {
        const endsLastDeviceSession =
            item.machineId && !items?.some(other => other.id !== item.id && other.machineId === item.machineId);
        let message = m.web_sign_out_desktop_session_message();
        if (item.path === 'revoke') message = m.desktop_connections_sign_out_browser_message();
        else if (endsLastDeviceSession) message = m.web_sign_out_remote_device_message();
        else if (item.current) message = m.web_sign_out_current_desktop_message();
        confirmSessionAction({
            title: m.web_sign_out_session_title(),
            description: describeSession(item),
            message,
            confirmLabel: m.web_sign_out(),
            onConfirm: async () => {
                await webAuth.request(item.current ? 'logout' : item.path, item.current ? {} : { id: item.id });
                if (item.current) webAuth.onSignedOut();
                else {
                    setItems(current =>
                        current?.filter(session => session.path !== item.path || session.id !== item.id)
                    );
                    void run(async () => setItems(await loadSessions(webAuth)));
                }
            },
        });
    };

    const signOutOthers = () => {
        confirmSessionAction({
            title: m.web_sign_out_others_title(),
            message: m.web_sign_out_others_remote_message(),
            confirmLabel: m.web_sign_out_others(),
            onConfirm: async () => {
                await webAuth.request('revoke-others', {});
                setItems(current => current?.filter(item => item.current));
                void run(async () => setItems(await loadSessions(webAuth)));
            },
        });
    };

    const lists = { trust, pending, onSignOut: signOut };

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
                        <Button color="danger" variant="ghost" size="sm" isDisabled={pending} onPress={signOutOthers}>
                            {m.web_sign_out_others()}
                        </Button>
                    )
                }
            >
                {!items && !feedback && <SettingsLayout.Loading label={m.web_loading_sessions()} />}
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

/** Settings > Account: cloud connection card, profile avatar/name, verified email, password recovery, linked OAuth providers, and sessions. */
export const AccountPage = observer(function AccountPage() {
    const root = useRootStore();
    const { push, stack } = useSettingsLayout();
    const webAuth = root.webAuth;
    const backendStore = root.backends ?? backends;
    const hasCloud = Boolean(backendStore.bridge) && root.ownsSignIn;
    const sessionsLabel = m.web_active_sessions();

    useEffect(() => {
        if (root.ui.settingsAccountSection === 'sessions') {
            if (webAuth && !stack.some(item => item.id === 'sessions')) {
                push({ id: 'sessions', label: sessionsLabel });
            }
            root.ui.setSettingsAccountSection(null);
        }
    }, [root.ui, root.ui.settingsAccountSection, webAuth, push, stack, sessionsLabel]);

    if (!webAuth && !hasCloud) return null;
    const showingSessions = Boolean(webAuth) && stack.some(item => item.id === 'sessions');
    const cloudHasSignOut = hasCloudCardSignOut(backendStore);

    return (
        <>
            <SettingsLayout.Pane paneKey={showingSessions ? 'sessions' : undefined}>
                {showingSessions && webAuth && (
                    <SessionsPane
                        key={JSON.stringify([
                            webAuth.session.backendId,
                            webAuth.session.userId,
                            backendStore.activeRemote?.url,
                        ])}
                        webAuth={webAuth}
                    />
                )}
            </SettingsLayout.Pane>
            <SettingsLayout.Page
                description={
                    webAuth
                        ? m.web_choose_how_you_sign_in_to_clowdy()
                        : m.desktop_connections_sync_your_spaces_and_access_your_machines_from_anywhere()
                }
            >
                <CloudSection />
                {webAuth && (
                    <>
                        <ProfileSection webAuth={webAuth} onRefreshBackends={() => void backendStore.refresh()} />
                        <SecuritySection
                            webAuth={webAuth}
                            showSignOut={!cloudHasSignOut}
                            onOpenSessions={() => push({ id: 'sessions', label: sessionsLabel })}
                        />
                    </>
                )}
            </SettingsLayout.Page>
        </>
    );
});
