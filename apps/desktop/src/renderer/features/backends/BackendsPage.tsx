import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { inlineLink, Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ArrowUpRight, Cloud, EditPen, Laptop, Plus, Server, Trash } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import {
    type BackendConnection,
    type BackendsBridge,
    CLOUD_BACKEND_CONNECTION_ID,
    isBuiltinConnection,
} from '../../../shared/backends';
import { reasonOf } from '../remote/remoteActions';
import { openAddBackendDialog, openRenameBackendDialog } from './BackendDialog';
import styles from './Backends.module.css';
import { backends } from './backendsStore';
import { connectionName, connectionStatus, needsCredential } from './backendsView';
import { CloudSignInHero } from './CloudSignInHero';
import { ManageAdministration } from './ManageAdministration';
import { RowTitle } from './RowTitle';
import { SignInWaiting } from './SignInWaiting';
import { UserAvatar } from './UserAvatar';
import { useSignInPending } from './useSignInPending';
import { Waiting } from './Waiting';

const DESCRIPTION = 'Sync your Spaces and access your machines from anywhere';

/** Opens the dialog to add a self-hosted collaboration server. */
function AddServerButton({ bridge }: { bridge: BackendsBridge }) {
    return (
        <Button variant="bordered" color="secondary" size="sm" onPress={() => openAddBackendDialog(bridge)}>
            <Plus aria-hidden="true" />
            Add server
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
        title: `Remove ${connection.name}?`,
        message: 'Clowdy forgets this server and its credential on this computer. Its data stays on the server.',
        confirmLabel: 'Remove server',
        destructive: true,
        errorIn: 'dialog',
        onConfirm: async () => {
            try {
                await bridge.remove(connection.id);
            } catch (error) {
                throw new Error(reasonOf(error));
            }
        },
    });
}

/** Asks, then forgets the credential on this computer; the connection stays, and this computer's enrollment is not touched. */
function signOut(bridge: BackendsBridge, connection: BackendConnection): void {
    const isCloud = connection.id === CLOUD_BACKEND_CONNECTION_ID;

    openConfirmModal({
        title: `Sign out of ${connection.name}?`,
        message: isCloud
            ? 'Clowdy revokes this sign-in on Clowdy Cloud and removes its credential from this computer. Machine enrollment is kept.'
            : 'Clowdy revokes this sign-in on the server and removes its credential from this computer. Machine enrollment is kept.',
        confirmLabel: 'Sign out',
        confirmColor: 'contrast',
        errorIn: 'dialog',
        onConfirm: async () => {
            try {
                await bridge.signOut(connection.id);
            } catch (error) {
                throw new Error(reasonOf(error));
            }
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
                title="Connect to Clowdy Cloud"
                description="Connect your devices and keep your Spaces and tasks in sync"
                signingIn={signingIn}
                verificationCode={verificationCode}
                loopback={loopback}
                signInLabel="Sign in"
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
                {signingIn && <SignInWaiting code={verificationCode} loopback={loopback} />}
            </SettingsLayout.Block>
            <SettingsLayout.Block className={styles.cloudAccountBar}>
                <div className={styles.cloudAccountLeft}>
                    {canManage && (
                        <ManageAdministration
                            bridge={bridge}
                            connectionId={connection.id}
                            label="Manage account"
                            iconRight={<ArrowUpRight aria-hidden="true" />}
                            rounded
                        />
                    )}
                    {needsSignIn && (
                        <>
                            {signingIn && (
                                <Button variant="bordered" color="secondary" size="sm" rounded onPress={cancelSignIn}>
                                    Cancel sign-in
                                </Button>
                            )}
                            <Button
                                variant={signingIn ? 'bordered' : 'filled'}
                                color={signingIn ? 'secondary' : 'contrast'}
                                size="sm"
                                rounded
                                isPending={signingIn}
                                onPress={() => void signIn()}
                            >
                                Sign in
                            </Button>
                        </>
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
                            Retry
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
                        Sign out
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
                : `Signed in as ${connection.user.name}`
            : ''
        : `${connection.url}${connection.ssh ? ` via SSH ${connection.ssh.host}` : ''}${connection.user ? ` as ${connection.user.name}` : ''}`;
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
            footer={signingIn ? <SignInWaiting code={verificationCode} loopback={loopback} /> : undefined}
        >
            <div className={styles.actions}>
                {!builtin && (
                    <SettingsLayout.RowActions>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={ssh ? `Edit ${connection.name}` : `Rename ${connection.name}`}
                            tooltip={ssh ? 'Edit' : 'Rename'}
                            onPress={() => openRenameBackendDialog(bridge, connection)}
                        >
                            <EditPen aria-hidden="true" />
                        </Button>
                        <Button
                            variant="filling"
                            color="danger"
                            size="sm"
                            iconOnly
                            aria-label={`Remove ${connection.name}`}
                            tooltip="Remove"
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
                        label={isCloud ? 'Manage account' : 'Manage server'}
                    />
                )}
                {needsSignIn && !ssh && (
                    <>
                        {signingIn && (
                            <Button variant="bordered" color="secondary" size="sm" onPress={cancelSignIn}>
                                Cancel sign-in
                            </Button>
                        )}
                        <Button
                            variant={isCloud && !signingIn ? 'filled' : 'bordered'}
                            color={isCloud && !signingIn ? 'contrast' : 'secondary'}
                            size="sm"
                            isPending={signingIn}
                            onPress={() => void signIn()}
                        >
                            Sign in
                        </Button>
                    </>
                )}
                {enterCredential && (
                    <Button
                        variant="bordered"
                        color="secondary"
                        size="sm"
                        onPress={() => openRenameBackendDialog(bridge, connection, 'credential')}
                    >
                        Enter credential
                    </Button>
                )}
                {!local && !signedOut && !signingIn && (
                    <Button variant="bordered" color="secondary" size="sm" onPress={() => signOut(bridge, connection)}>
                        Sign out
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
                            Retry
                        </Button>
                    )}
            </div>
        </SettingsLayout.Row>
    );
}

/**
 * Settings > Clowdy Cloud: Clowdy Cloud sign-in card at the top, with self-hosted servers collapsed to a subtle
 * link while empty and expanded into a section once any custom server is added. The local daemon backend is omitted.
 */
export function BackendsPage() {
    const { bridge, loaded, readFailed, connections } = backends;

    if (!bridge) {
        return (
            <SettingsLayout.Page description={DESCRIPTION}>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Clowdy Cloud is unavailable"
                        description="This version of Clowdy can't connect to Clowdy Cloud or self-hosted servers"
                    />
                </SettingsLayout.Card>
            </SettingsLayout.Page>
        );
    }

    if (!loaded) {
        return (
            <SettingsLayout.Page description={DESCRIPTION}>
                {readFailed ? (
                    <Text variant="sm" color="danger" role="alert">
                        Couldn't read your connections
                    </Text>
                ) : (
                    <Waiting />
                )}
            </SettingsLayout.Page>
        );
    }

    const visible = connections.filter(connection => connection.kind !== 'local');
    const cloud = visible.find(connection => connection.id === CLOUD_BACKEND_CONNECTION_ID);
    const selfHosted = visible.filter(connection => connection.id !== CLOUD_BACKEND_CONNECTION_ID);

    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            {cloud &&
                (cloud.status === 'signedOut' ? (
                    <CloudSignInCard bridge={bridge} connection={cloud} />
                ) : (
                    <CloudAccountCard bridge={bridge} connection={cloud} />
                ))}
            {selfHosted.length === 0 ? (
                <div className={styles.selfHostedLink}>
                    <Text variant="sm">
                        <Button
                            variant="inline"
                            color="secondary"
                            className={inlineLink}
                            onPress={() => openAddBackendDialog(bridge)}
                        >
                            Connect to a self-hosted server
                        </Button>
                    </Text>
                </div>
            ) : (
                <SettingsLayout.Section
                    title="Self-hosted"
                    description="Connect your own collaboration servers over HTTPS or SSH"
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
            )}
        </SettingsLayout.Page>
    );
}
