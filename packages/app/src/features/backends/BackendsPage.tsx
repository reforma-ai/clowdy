import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { inlineLink, Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Server } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import {
    type BackendConnection,
    type BackendsBridge,
    CLOUD_BACKEND_CONNECTION_ID,
    CLOUD_BACKEND_NAME,
} from '../../bridge/backends';
import { useOptionalRootStore } from '../../stores';
import { reasonOf } from '../remote/remoteActions';
import { backendFieldProblems, normalizeBackendUrl, openRenameBackendDialog } from './BackendDialog';
import styles from './Backends.module.css';
import { backends } from './backendsStore';
import { connectionName, connectionStatus, isThisComputer, needsCredential } from './backendsView';
import { CloudSignInHero, SignInButton } from './CloudSignInHero';
import { SignInWaiting } from './SignInWaiting';
import { leavesOrganizations, sharedOrganizationNames } from './sharedOrganizations';
import { UserAvatar } from './UserAvatar';
import { useSignInPending } from './useSignInPending';

import type { WebAuthBridge } from '../../bridge/webAuth';

/** Tracks browser sign-in progress and cancellation for one existing connection. */
function useConnectionSignIn(bridge: BackendsBridge, connectionId: string, onBeforeSignIn?: () => Promise<void>) {
    const [signingIn, setSigningIn] = useState(false);
    const cancelled = useRef(false);
    const pending = useSignInPending(bridge);

    const signIn = async () => {
        cancelled.current = false;
        setSigningIn(true);

        try {
            await onBeforeSignIn?.();
            await bridge.signIn({ connectionId });
        } catch (error) {
            if (!cancelled.current) toast.error({ message: reasonOf(error) });
        } finally {
            setSigningIn(false);
        }
    };

    const cancelSignIn = () => {
        cancelled.current = true;
        void bridge.cancelSignIn().catch(error => toast.error({ message: reasonOf(error) }));
    };

    const activePending = pending?.connectionId === connectionId ? pending : undefined;

    return {
        signingIn,
        verificationCode: activePending?.verificationCode,
        loopback: activePending?.loopback === true,
        authorizeUrl: activePending?.authorizeUrl,
        signIn,
        cancelSignIn,
    };
}

/** Asks, then forgets the custom server and its credential on this computer; the server and its data stay. */
function removeBackend(bridge: BackendsBridge, connection: BackendConnection): void {
    openConfirmModal({
        title: m.desktop_connections_confirm_remove({ v0: connection.name }),
        message:
            m.desktop_connections_clowdy_forgets_this_server_and_its_credential_on_this_computer_its_data_stays_on_the_server(),
        confirmLabel: m.desktop_connections_remove_server(),
        destructive: true,
        errorIn: 'dialog',
        onConfirm: async () => {
            await bridge.remove(connection.id);
        },
    });
}

/** Asks, then ends the sign-in and, with it, this computer's enrollment. The connection stays. */
function signOut(
    bridge: BackendsBridge,
    connection: BackendConnection,
    isWebPage = false,
    store = backends,
    webAuth?: WebAuthBridge
): void {
    const isCloud = connection.id === CLOUD_BACKEND_CONNECTION_ID;
    const directory = store.directories.get(connection.id);
    const thisDevice = directory?.machines.find(machine =>
        isThisComputer(machine, connection.backendId, store.worker.memberships)
    );

    openConfirmModal({
        title: m.desktop_connections_sign_out_of_v0({ v0: connection.name }),
        message: isWebPage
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
            if (webAuth && webAuth.session.backendId === connection.backendId) {
                await webAuth.request('logout', {});
                webAuth.onSignedOut();
            } else {
                await bridge.signOut(connection.id);
            }
        },
    });
}

/** Signed-out Clowdy Cloud hero card. */
function CloudSignInCard({
    bridge,
    connection,
    staleCustom,
}: {
    bridge: BackendsBridge;
    connection: BackendConnection;
    staleCustom?: BackendConnection;
}) {
    const clearStaleCustom = async () => {
        if (staleCustom?.status === 'signedOut') {
            await bridge.remove(staleCustom.id).catch(() => undefined);
        }
    };
    const { signingIn, verificationCode, loopback, authorizeUrl, signIn, cancelSignIn } = useConnectionSignIn(
        bridge,
        connection.id,
        clearStaleCustom
    );
    const name = connectionName(connection);

    return (
        <SettingsLayout.Card as="section" aria-label={name}>
            {/* One child: the card draws a line between two. */}
            <div>
                <CloudSignInHero
                    title={m.desktop_connections_connect_to_clowdy_cloud()}
                    description={m.desktop_connections_connect_your_devices_and_keep_your_spaces_and_tasks_in_sync()}
                    signingIn={signingIn}
                    verificationCode={verificationCode}
                    authorizeUrl={authorizeUrl}
                    serverName={name}
                    loopback={loopback}
                    signInLabel={m.desktop_connections_sign_in()}
                    onSignIn={() => void signIn()}
                    onCancelSignIn={() => void cancelSignIn()}
                />
            </div>
        </SettingsLayout.Card>
    );
}

/** Signed-out Self-hosted server hero card with a single server address field and browser sign-in. */
function SelfHostedSignInCard({ bridge, existing }: { bridge: BackendsBridge; existing?: BackendConnection }) {
    const [url, setUrl] = useState(existing?.url ?? '');
    const [submitted, setSubmitted] = useState(false);
    const [signingIn, setSigningIn] = useState(false);
    const [failure, setFailure] = useState<string | Error>('');
    const waitingRef = useRef(false);
    const cancelledRef = useRef(false);
    const pending = useSignInPending(bridge);

    useEffect(() => {
        if (existing?.url && !url) setUrl(existing.url);
    }, [existing?.url, url]);

    useEffect(
        () => () => {
            if (waitingRef.current) void bridge.cancelSignIn().catch(() => undefined);
        },
        [bridge]
    );

    const normalized = normalizeBackendUrl(url);
    const matchesExisting = Boolean(existing && normalized === existing.url);
    const isPending = Boolean(
        pending &&
            ((matchesExisting && pending.connectionId === existing?.id) ||
                (pending.connectionId === null && pending.url === normalized))
    );
    const waiting = signingIn || isPending;
    const problems = submitted ? backendFieldProblems({ url, token: '' }, false) : {};
    const activeFailure = failure ? reasonOf(failure) : '';

    const signIn = async () => {
        setSubmitted(true);
        setFailure('');
        if (backendFieldProblems({ url, token: '' }, false).url) return;

        cancelledRef.current = false;
        waitingRef.current = true;
        setSigningIn(true);

        try {
            const address = normalizeBackendUrl(url);
            if (existing && address !== existing.url && existing.status === 'signedOut') {
                await bridge.remove(existing.id).catch(() => undefined);
            }
            await bridge.signIn(
                existing && address === existing.url
                    ? { connectionId: existing.id }
                    : { url: address, name: new URL(address).host }
            );
            waitingRef.current = false;
        } catch (error) {
            waitingRef.current = false;
            if (!cancelledRef.current) setFailure(error instanceof Error ? error : String(error));
        } finally {
            setSigningIn(false);
        }
    };

    const cancelSignIn = () => {
        cancelledRef.current = true;
        void bridge.cancelSignIn().catch(error => setFailure(error instanceof Error ? error : String(error)));
    };

    return (
        <SettingsLayout.Card as="section" aria-label={m.desktop_connections_self_hosted()}>
            <div className={styles.cloudHero}>
                <div className={styles.cloudBadge} aria-hidden="true">
                    <Server size={22} />
                </div>
                <div className={styles.cloudCopy}>
                    <Text as="h2" variant="heading-4" align="center">
                        {m.desktop_connections_connect_to_a_self_hosted_server()}
                    </Text>
                    <Text variant="sm" color="secondary" align="center">
                        {m.desktop_connections_sign_in_to_a_self_hosted_server_in_your_browser()}
                    </Text>
                </div>
                <form
                    className={styles.selfHostedHeroForm}
                    onSubmit={event => {
                        event.preventDefault();
                        void signIn();
                    }}
                >
                    <div className={styles.selfHostedInputRow}>
                        <FormField
                            layout="vertical"
                            isInvalid={Boolean(problems.url)}
                            className={styles.selfHostedUrlField}
                        >
                            <Input
                                type="text"
                                aria-label={m.desktop_connections_server_url()}
                                placeholder="https://server.example:8443"
                                value={url}
                                autoCapitalize="off"
                                autoCorrect="off"
                                spellCheck={false}
                                isDisabled={waiting}
                                onChange={next => {
                                    setUrl(next);
                                    setFailure('');
                                }}
                            />
                            <FormField.Error>{problems.url}</FormField.Error>
                        </FormField>
                        <SignInButton
                            type="submit"
                            signingIn={waiting}
                            verificationCode={isPending ? pending?.verificationCode : undefined}
                            loopback={isPending ? pending?.loopback : undefined}
                            label={m.desktop_connections_sign_in()}
                            variant="filled"
                            color="contrast"
                            size="md"
                            className={styles.cloudSignIn}
                            onCancelSignIn={cancelSignIn}
                        />
                    </div>
                    {activeFailure && (
                        <Text variant="sm" color="danger" align="center" role="alert">
                            {activeFailure}
                        </Text>
                    )}
                    {waiting && isPending && !pending?.loopback && pending?.verificationCode && (
                        <SignInWaiting
                            code={pending.verificationCode}
                            authorizeUrl={pending.authorizeUrl}
                            serverName={existing ? connectionName(existing) : new URL(pending.url).host}
                        />
                    )}
                </form>
            </div>
        </SettingsLayout.Card>
    );
}

/** Connected or active remote server card (Clowdy Cloud or self-hosted). */
function CloudAccountCard({ bridge, connection }: { bridge: BackendsBridge; connection: BackendConnection }) {
    const [retrying, setRetrying] = useState(false);
    const { signingIn, verificationCode, loopback, authorizeUrl, signIn, cancelSignIn } = useConnectionSignIn(
        bridge,
        connection.id
    );
    const status = connectionStatus(connection);
    const isCloud = connection.id === CLOUD_BACKEND_CONNECTION_ID;
    const ssh = Boolean(connection.ssh);
    const name = connectionName(connection);
    const user = connection.user;
    const displayName = user?.name && user.name !== user.id ? user.name : name;
    const email = user?.email?.trim() || undefined;
    const subtitle = isCloud
        ? (email ?? name)
        : connection.ssh
          ? `${connection.url}${m.desktop_connections__via_ssh_v0({ v0: connection.ssh.host })}`
          : connection.url;
    const needsSignIn = !ssh && connection.status === 'unauthorized';
    const enterCredential = needsCredential(connection);
    const canRetry =
        connection.status !== 'connected' && connection.status !== 'starting' && connection.status !== 'unavailable';
    const canSignOut =
        !ssh && !signingIn && (connection.status === 'connected' || connection.status === 'unauthorized');
    const canRemove = !isCloud && (ssh || connection.status !== 'connected') && !signingIn;

    const retry = async () => {
        setRetrying(true);

        try {
            await bridge.retry(connection.id);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setRetrying(false);
        }
    };

    const hasActions = needsSignIn || enterCredential || canRetry || canRemove || canSignOut;
    const root = useOptionalRootStore();
    const store = root?.backends ?? backends;

    return (
        <SettingsLayout.Card as="section" aria-label={name}>
            <SettingsLayout.Block className={styles.cloudAccountTop}>
                <div className={styles.cloudAccountHeader}>
                    <div className={styles.cloudAccountUser}>
                        {user && (
                            <UserAvatar userId={user.id} avatar={user.avatar} rounded className={styles.cloudAvatar} />
                        )}
                        <div className={styles.cloudAccountIdentity}>
                            <div className={styles.cloudAccountTitleRow}>
                                <Text variant="heading-5" truncate>
                                    {displayName}
                                </Text>
                                <Chip tone={status.tone} size="xs" shape="pill">
                                    {status.label}
                                </Chip>
                            </div>
                            <Text variant="sm" color="secondary" truncate>
                                {subtitle}
                            </Text>
                            {status.detail && connection.status !== 'connected' && (
                                <Text
                                    variant="sm"
                                    color={connection.status === 'unavailable' ? 'secondary' : 'danger'}
                                    role="status"
                                >
                                    {status.detail}
                                </Text>
                            )}
                        </div>
                    </div>
                    {hasActions && (
                        <div className={styles.cloudAccountActions}>
                            {needsSignIn && (
                                <SignInButton
                                    signingIn={signingIn}
                                    verificationCode={verificationCode}
                                    loopback={loopback}
                                    label={m.desktop_connections_sign_in()}
                                    variant="filled"
                                    color="contrast"
                                    size="sm"
                                    rounded
                                    onSignIn={() => void signIn()}
                                    onCancelSignIn={cancelSignIn}
                                />
                            )}
                            {enterCredential && (
                                <Button
                                    variant="filled"
                                    color="contrast"
                                    size="sm"
                                    rounded
                                    onPress={() => openRenameBackendDialog(bridge, connection, 'credential')}
                                >
                                    {m.desktop_connections_enter_credential()}
                                </Button>
                            )}
                            {canRetry && (
                                <Button
                                    variant="bordered"
                                    color="secondary"
                                    size="sm"
                                    rounded
                                    isPending={retrying}
                                    onPress={() => void retry()}
                                >
                                    {m.common_retry()}
                                </Button>
                            )}
                            {canRemove && (
                                <Button
                                    variant="bordered"
                                    color="secondary"
                                    size="sm"
                                    rounded
                                    onPress={() => removeBackend(bridge, connection)}
                                >
                                    {m.desktop_connections_remove_server()}
                                </Button>
                            )}
                            {canSignOut && (
                                <Button
                                    variant="filled"
                                    color="secondary"
                                    size="sm"
                                    rounded
                                    onPress={() => signOut(bridge, connection, root?.isWebPage, store, root?.webAuth)}
                                >
                                    {m.desktop_connections_sign_out()}
                                </Button>
                            )}
                        </div>
                    )}
                </div>
                {signingIn && verificationCode && !loopback && (
                    <SignInWaiting
                        code={verificationCode}
                        authorizeUrl={authorizeUrl}
                        serverName={connectionName(connection)}
                    />
                )}
            </SettingsLayout.Block>
        </SettingsLayout.Card>
    );
}

/** Whether `CloudSection` renders a sign-out button on its account card right now. */
export function hasCloudCardSignOut(store = backends): boolean {
    if (!store.bridge || !store.loaded) return false;
    const cloud = store.connections.find(connection => connection.id === CLOUD_BACKEND_CONNECTION_ID);
    const active = store.activeRemote ?? cloud;
    return Boolean(
        active &&
            active.status !== 'signedOut' &&
            !active.ssh &&
            (active.status === 'connected' || active.status === 'unauthorized')
    );
}

/** Unified Cloud section allowing either Clowdy Cloud or a single self-hosted server in its place. */
export const CloudSection = observer(function CloudSection({ standalone = false }: { standalone?: boolean }) {
    const store = useOptionalRootStore()?.backends ?? backends;
    const { bridge, loaded, readFailed, connections, activeRemote } = store;
    const custom =
        (activeRemote && activeRemote.id !== CLOUD_BACKEND_CONNECTION_ID ? activeRemote : undefined) ??
        [...connections].reverse().find(connection => connection.id !== CLOUD_BACKEND_CONNECTION_ID);
    const cloud = connections.find(connection => connection.id === CLOUD_BACKEND_CONNECTION_ID);
    const [mode, setMode] = useState<'cloud' | 'custom'>(() => (cloud && !custom ? 'cloud' : 'custom'));

    useEffect(() => {
        if (custom) setMode('custom');
        else if (cloud) setMode('cloud');
    }, [cloud, custom]);

    if (!bridge) {
        if (!standalone) return null;
        return (
            <SettingsLayout.Section title={CLOUD_BACKEND_NAME}>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title={m.desktop_connections_clowdy_cloud_is_unavailable()}
                        description={m.desktop_connections_this_version_of_clowdy_can_t_connect_to_clowdy_cloud_or_self_hosted_servers()}
                    />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
        );
    }

    if (!loaded) {
        if (!standalone) return null;
        return readFailed ? (
            <Text variant="sm" color="danger" role="alert">
                {m.desktop_connections_couldn_t_read_your_connections()}
            </Text>
        ) : (
            <SettingsLayout.Loading label={m.desktop_settings_copy_loading()} />
        );
    }

    const active = activeRemote ?? cloud;
    if (active && active.status !== 'signedOut') {
        const title = active.id === CLOUD_BACKEND_CONNECTION_ID ? CLOUD_BACKEND_NAME : active.name;
        return (
            <SettingsLayout.Section title={title} searchId="account.cloud">
                <CloudAccountCard bridge={bridge} connection={active} />
            </SettingsLayout.Section>
        );
    }

    const activeMode: 'cloud' | 'custom' = !cloud ? 'custom' : mode;

    const selectMode = (next: 'cloud' | 'custom') => {
        setMode(next);
        if (next === 'cloud' && custom?.status === 'signedOut') {
            void bridge.remove(custom.id).catch(() => undefined);
        }
    };

    return (
        <SettingsLayout.Section
            title={activeMode === 'custom' ? m.desktop_connections_self_hosted() : CLOUD_BACKEND_NAME}
            searchId="account.cloud"
            action={
                cloud && (
                    <Text variant="sm">
                        <Button
                            variant="inline"
                            color="secondary"
                            className={inlineLink}
                            onPress={() => selectMode(activeMode === 'custom' ? 'cloud' : 'custom')}
                        >
                            {activeMode === 'custom'
                                ? m.desktop_connections_connect_to_clowdy_cloud()
                                : m.desktop_connections_connect_to_self_hosted()}
                        </Button>
                    </Text>
                )
            }
        >
            {activeMode === 'cloud' && cloud ? (
                <CloudSignInCard bridge={bridge} connection={cloud} staleCustom={custom} />
            ) : (
                <SelfHostedSignInCard bridge={bridge} existing={custom} />
            )}
        </SettingsLayout.Section>
    );
});

/**
 * Settings > Account (cloud slice): rendered inside `AccountPage` and standalone in tests.
 */
export function BackendsPage() {
    return (
        <SettingsLayout.Page
            description={m.desktop_connections_sync_your_spaces_and_access_your_machines_from_anywhere()}
        >
            <CloudSection standalone />
        </SettingsLayout.Page>
    );
}
