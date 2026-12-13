import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { inlineLink, Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ArrowUpRight, Cloud, EditPen, Laptop, Plus, Server, Trash } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useRef, useState } from 'react';

import {
    type BackendConnection,
    type BackendsBridge,
    CLOUD_BACKEND_CONNECTION_ID,
    CLOUD_BACKEND_NAME,
    isBuiltinConnection,
} from '../../../shared/backends';
import { reasonOf } from '../remote/remoteActions';
import { openAddBackendDialog, openRenameBackendDialog } from './BackendDialog';
import styles from './Backends.module.css';
import { backends } from './backendsStore';
import { connectionName, connectionStatus, needsCredential } from './backendsView';
import { CloudSignInHero, SignInButton } from './CloudSignInHero';
import { ManageAdministration } from './ManageAdministration';
import { RowTitle } from './RowTitle';
import { SignInWaiting } from './SignInWaiting';
import { UserAvatar } from './UserAvatar';
import { useSignInPending } from './useSignInPending';
import { Waiting } from './Waiting';

/** Inline link opening the dialog to add a self-hosted collaboration server. */
function ConnectSelfHostedLink({ bridge, className }: { bridge: BackendsBridge; className?: string }) {
    return (
        <Text variant="sm" className={className}>
            <Button
                variant="inline"
                color="secondary"
                className={inlineLink}
                onPress={() => openAddBackendDialog(bridge)}
            >
                {m.desktop_connections_connect_to_a_self_hosted_server()}
            </Button>
        </Text>
    );
}

/** Opens the dialog to add a self-hosted collaboration server. */
function AddServerButton({ bridge }: { bridge: BackendsBridge }) {
    return (
        <Button variant="bordered" color="secondary" size="sm" onPress={() => openAddBackendDialog(bridge)}>
            <Plus aria-hidden="true" />
            {m.desktop_connections_add_server()}
        </Button>
    );
}

/** Tracks browser sign-in progress and cancellation for one connection. */
function useConnectionSignIn(bridge: BackendsBridge, connectionId: string) {
    const [signingIn, setSigningIn] = useState(false);
    const cancelled = useRef(false);
    const pending = useSignInPending(bridge);

    const signIn = async () => {
        cancelled.current = false;
        setSigningIn(true);

        try {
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
        signIn,
        cancelSignIn,
    };
}

/** Asks, then forgets the connection and its credential on this computer; the server and its data stay. */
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

/** Asks, then forgets the credential on this computer; the connection stays, and this computer's enrollment is not touched. */
function signOut(bridge: BackendsBridge, connection: BackendConnection): void {
    const isCloud = connection.id === CLOUD_BACKEND_CONNECTION_ID;

    openConfirmModal({
        title: m.desktop_connections_sign_out_of_v0({ v0: connection.name }),
        message: isCloud
            ? m.desktop_connections_clowdy_revokes_this_sign_in_on_clowdy_cloud_and_removes_its_credential_from_this_computer_machine_enrollment_is_kept()
            : m.desktop_connections_clowdy_revokes_this_sign_in_on_the_server_and_removes_its_credential_from_this_computer_machine_enrollment_is_kept(),
        confirmLabel: m.desktop_connections_sign_out(),
        confirmColor: 'contrast',
        errorIn: 'dialog',
        onConfirm: async () => {
            await bridge.signOut(connection.id);
        },
    });
}

/** Signed-out Clowdy Cloud card: centered cloud emblem, headline, and pill Sign in action. */
function CloudSignInCard({ bridge, connection }: { bridge: BackendsBridge; connection: BackendConnection }) {
    const { signingIn, verificationCode, loopback, signIn, cancelSignIn } = useConnectionSignIn(bridge, connection.id);
    const name = connectionName(connection);

    return (
        <SettingsLayout.Card as="section" aria-label={name}>
            <CloudSignInHero
                title={m.desktop_connections_connect_to_clowdy_cloud()}
                description={m.desktop_connections_connect_your_devices_and_keep_your_spaces_and_tasks_in_sync()}
                signingIn={signingIn}
                verificationCode={verificationCode}
                loopback={loopback}
                signInLabel={m.desktop_connections_sign_in()}
                onSignIn={() => void signIn()}
                onCancelSignIn={() => void cancelSignIn()}
            />
        </SettingsLayout.Card>
    );
}

/** Connected Clowdy Cloud card: user avatar, name and email, status pill, and a bottom Manage / Sign out bar. */
function CloudAccountCard({ bridge, connection }: { bridge: BackendsBridge; connection: BackendConnection }) {
    const [retrying, setRetrying] = useState(false);
    const { signingIn, verificationCode, loopback, signIn, cancelSignIn } = useConnectionSignIn(bridge, connection.id);
    const status = connectionStatus(connection);
    const name = connectionName(connection);
    const user = connection.user;
    const displayName = user?.name && user.name !== user.id ? user.name : name;
    const email = user?.email?.trim() || undefined;
    const needsSignIn = connection.status === 'unauthorized';
    const canManage = connection.status === 'connected';
    const canRetry =
        connection.status !== 'connected' && connection.status !== 'starting' && connection.status !== 'unavailable';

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

    return (
        <SettingsLayout.Card as="section" aria-label={name} divided>
            <SettingsLayout.Block className={styles.cloudAccountTop}>
                <div className={styles.cloudAccountHeader}>
                    <div className={styles.cloudAccountUser}>
                        {user && (
                            <UserAvatar userId={user.id} avatar={user.avatar} rounded className={styles.cloudAvatar} />
                        )}
                        <div className={styles.cloudAccountIdentity}>
                            <Text variant="heading-5" truncate>
                                {displayName}
                            </Text>
                            <Text variant="sm" color="secondary" truncate>
                                {email ?? name}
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
                    <Chip tone={status.tone} size="sm" shape="pill">
                        {status.label}
                    </Chip>
                </div>
                {signingIn && verificationCode && !loopback && <SignInWaiting code={verificationCode} />}
            </SettingsLayout.Block>
            <SettingsLayout.Block className={styles.cloudAccountBar}>
                <div className={styles.cloudAccountLeft}>
                    {canManage && (
                        <ManageAdministration
                            bridge={bridge}
                            connectionId={connection.id}
                            label={m.desktop_connections_manage_account()}
                            iconRight={<ArrowUpRight aria-hidden="true" />}
                            rounded
                        />
                    )}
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
                </div>
                {!signingIn && (
                    <Button
                        variant="filled"
                        color="secondary"
                        size="sm"
                        rounded
                        onPress={() => signOut(bridge, connection)}
                    >
                        {m.desktop_connections_sign_out()}
                    </Button>
                )}
            </SettingsLayout.Block>
        </SettingsLayout.Card>
    );
}

function BackendRow({
    bridge,
    connection,
    as = 'div',
}: {
    bridge: BackendsBridge;
    connection: BackendConnection;
    as?: 'div' | 'li';
}) {
    const [retrying, setRetrying] = useState(false);
    const { signingIn, verificationCode, loopback, signIn, cancelSignIn } = useConnectionSignIn(bridge, connection.id);
    const status = connectionStatus(connection);
    const local = connection.kind === 'local';
    const isCloud = connection.id === CLOUD_BACKEND_CONNECTION_ID;
    const builtin = isBuiltinConnection(connection);
    const name = connectionName(connection);
    const summary = builtin
        ? connection.user
            ? local
                ? connection.user.name
                : m.desktop_connections_signed_in_as_v0({ v0: connection.user.name })
            : ''
        : `${connection.url}${connection.ssh ? m.desktop_connections__via_ssh_v0({ v0: connection.ssh.host }) : ''}${connection.user ? m.desktop_connections__as_v0({ v0: connection.user.name }) : ''}`;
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

    const signedOut = connection.status === 'signedOut';
    const ssh = !!connection.ssh;
    const needsSignIn = !local && (signedOut || connection.status === 'unauthorized');
    // SSH has no browser sign-in: a member credential entered in the edit form is the way back.
    const enterCredential = needsCredential(connection);
    const canManage = !local && !ssh && connection.status === 'connected';

    return (
        <SettingsLayout.Row
            as={as}
            aria-label={as === 'li' ? name : undefined}
            title={
                <RowTitle
                    icon={isCloud ? <Cloud /> : local ? <Laptop /> : <Server />}
                    name={name}
                    chips={[{ label: status.label, tone: status.tone }]}
                />
            }
            description={
                (summary || status.detail) && (
                    <span className={styles.description}>
                        {summary && <span className={styles.address}>{summary}</span>}
                        {status.detail && (
                            <Text
                                variant="sm"
                                color={connection.status === 'unavailable' || signedOut ? 'secondary' : 'danger'}
                                role="status"
                            >
                                {status.detail}
                            </Text>
                        )}
                    </span>
                )
            }
            footer={signingIn && verificationCode && !loopback ? <SignInWaiting code={verificationCode} /> : undefined}
        >
            <div className={styles.actions}>
                {!builtin && (
                    <SettingsLayout.RowActions>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={
                                ssh
                                    ? m.desktop_connections_edit_v0({ v0: connection.name })
                                    : m.desktop_connections_rename_v0({ v0: connection.name })
                            }
                            tooltip={ssh ? m.desktop_settings_copy_edit() : 'Rename'}
                            onPress={() => openRenameBackendDialog(bridge, connection)}
                        >
                            <EditPen aria-hidden="true" />
                        </Button>
                        <Button
                            variant="filling"
                            color="danger"
                            size="sm"
                            iconOnly
                            aria-label={m.desktop_connections_remove_v0({ v0: connection.name })}
                            tooltip={m.common_remove()}
                            onPress={() => removeBackend(bridge, connection)}
                        >
                            <Trash aria-hidden="true" />
                        </Button>
                    </SettingsLayout.RowActions>
                )}
                {/* The backend on this computer has no web pages; SSH and signed-out connections have nothing to open in the browser. */}
                {canManage && (
                    <ManageAdministration
                        bridge={bridge}
                        connectionId={connection.id}
                        label={isCloud ? m.desktop_connections_manage_account() : m.desktop_connections_manage_server()}
                    />
                )}
                {needsSignIn && !ssh && (
                    <SignInButton
                        signingIn={signingIn}
                        verificationCode={verificationCode}
                        loopback={loopback}
                        label={m.desktop_connections_sign_in()}
                        variant={isCloud ? 'filled' : 'bordered'}
                        color={isCloud ? 'contrast' : 'secondary'}
                        size="sm"
                        onSignIn={() => void signIn()}
                        onCancelSignIn={cancelSignIn}
                    />
                )}
                {enterCredential && (
                    <Button
                        variant="bordered"
                        color="secondary"
                        size="sm"
                        onPress={() => openRenameBackendDialog(bridge, connection, 'credential')}
                    >
                        {m.desktop_connections_enter_credential()}
                    </Button>
                )}
                {!local && !signedOut && !signingIn && (
                    <Button variant="bordered" color="secondary" size="sm" onPress={() => signOut(bridge, connection)}>
                        {m.desktop_connections_sign_out()}
                    </Button>
                )}
                {!signedOut &&
                    connection.status !== 'connected' &&
                    connection.status !== 'starting' &&
                    connection.status !== 'unavailable' && (
                        <Button
                            variant="bordered"
                            color="secondary"
                            size="sm"
                            isPending={retrying}
                            onPress={() => void retry()}
                        >
                            {m.common_retry()}
                        </Button>
                    )}
            </div>
        </SettingsLayout.Row>
    );
}

/**
 * Clowdy Cloud sign-in or connected account section, with the self-hosted entry in the header action until any
 * self-hosted server is added. Returns nothing inside combined Settings when the bridge is unavailable or loading.
 */
export const CloudSection = observer(function CloudSection({ standalone = false }: { standalone?: boolean }) {
    const { bridge, loaded, readFailed, connections } = backends;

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
            <Waiting />
        );
    }

    const cloud = connections.find(
        connection => connection.kind !== 'local' && connection.id === CLOUD_BACKEND_CONNECTION_ID
    );
    if (!cloud) return null;

    const hasSelfHosted = connections.some(
        connection => connection.kind !== 'local' && connection.id !== CLOUD_BACKEND_CONNECTION_ID
    );

    return (
        <SettingsLayout.Section
            title={CLOUD_BACKEND_NAME}
            action={!hasSelfHosted && <ConnectSelfHostedLink bridge={bridge} className={styles.selfHostedAction} />}
        >
            {cloud.status === 'signedOut' ? (
                <CloudSignInCard bridge={bridge} connection={cloud} />
            ) : (
                <CloudAccountCard bridge={bridge} connection={cloud} />
            )}
        </SettingsLayout.Section>
    );
});

/** Self-hosted collaboration servers section, shown once any custom server is added (or if no cloud row owns the link). */
export const SelfHostedSection = observer(function SelfHostedSection() {
    const { bridge, loaded, connections } = backends;
    if (!bridge || !loaded) return null;

    const hasCloud = connections.some(
        connection => connection.kind !== 'local' && connection.id === CLOUD_BACKEND_CONNECTION_ID
    );
    const selfHosted = connections.filter(
        connection => connection.kind !== 'local' && connection.id !== CLOUD_BACKEND_CONNECTION_ID
    );
    if (selfHosted.length === 0) {
        return hasCloud ? null : <ConnectSelfHostedLink bridge={bridge} />;
    }

    return (
        <SettingsLayout.Section
            title={m.desktop_connections_self_hosted()}
            description={m.desktop_connections_connect_your_own_collaboration_servers_over_https_or_ssh()}
        >
            <SettingsLayout.Card as="ul" divided>
                {selfHosted.map(connection => (
                    <BackendRow key={connection.id} as="li" bridge={bridge} connection={connection} />
                ))}
            </SettingsLayout.Card>
            <SettingsLayout.ListActions>
                <AddServerButton bridge={bridge} />
            </SettingsLayout.ListActions>
        </SettingsLayout.Section>
    );
});

/**
 * Settings > Cloud & Devices (cloud + self-hosted slice): rendered inside `MachinesPage` and standalone in tests.
 */
export function BackendsPage() {
    return (
        <SettingsLayout.Page
            description={m.desktop_connections_sync_your_spaces_and_access_your_machines_from_anywhere()}
        >
            <CloudSection standalone />
            <SelfHostedSection />
        </SettingsLayout.Page>
    );
}
