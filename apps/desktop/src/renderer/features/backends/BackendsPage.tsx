import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { EditPen, Laptop, Plus, Server, Trash } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { type BackendConnection, type BackendsBridge, isBuiltinConnection } from '../../../shared/backends';
import { reasonOf } from '../remote/remoteActions';
import { openAddBackendDialog, openRenameBackendDialog } from './BackendDialog';
import styles from './Backends.module.css';
import { backends } from './backendsStore';
import { connectionName, connectionStatus, needsCredential } from './backendsView';
import { ManageAdministration } from './ManageAdministration';
import { RowTitle } from './RowTitle';
import { SignInWaiting } from './SignInWaiting';
import { useSignInPending } from './useSignInPending';
import { Waiting } from './Waiting';

const DESCRIPTION = 'Connect to backends and manage sign-in on this computer';

/** Add backend, the main action of the Backends page: the window puts it at the end of the title's line. Nothing where the app has no backends. */
export function AddBackendButton() {
    const { bridge } = backends;

    if (!bridge) return null;

    return (
        <Button variant="filled" color="contrast" size="sm" onPress={() => openAddBackendDialog(bridge)}>
            <Plus />
            Add backend
        </Button>
    );
}

/** Asks, then forgets the connection and its credential on this computer; the backend and its data stay. */
function removeBackend(bridge: BackendsBridge, connection: BackendConnection): void {
    openConfirmModal({
        title: `Remove ${connection.name}?`,
        message: 'Clowdy forgets this backend and its credential on this computer. Its data stays on the backend.',
        confirmLabel: 'Remove backend',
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
    openConfirmModal({
        title: `Sign out of ${connection.name}?`,
        message:
            'Clowdy revokes this sign-in on the backend and removes its credential from this computer. Machine enrollment is kept.',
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

function BackendRow({ bridge, connection }: { bridge: BackendsBridge; connection: BackendConnection }) {
    const [retrying, setRetrying] = useState(false);
    const [signingIn, setSigningIn] = useState(false);
    const cancelled = useRef(false);
    const pending = useSignInPending(bridge);
    const status = connectionStatus(connection);
    const local = connection.kind === 'local';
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

    const signIn = async () => {
        cancelled.current = false;
        setSigningIn(true);

        try {
            await bridge.signIn({ connectionId: connection.id });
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
    const signedOut = connection.status === 'signedOut';
    const ssh = !!connection.ssh;
    const needsSignIn = !local && (signedOut || connection.status === 'unauthorized');
    // SSH has no browser sign-in: a member credential entered in the edit form is the way back.
    const enterCredential = needsCredential(connection);

    return (
        <SettingsLayout.Card as="section" aria-label={name}>
            <SettingsLayout.Row
                title={
                    <RowTitle
                        icon={local ? <Laptop /> : <Server />}
                        name={name}
                        chips={[{ label: status.label, tone: status.tone }]}
                    />
                }
                description={
                    (summary || status.detail) && (
                        <span className={styles.address}>
                            {summary}
                            {status.detail && (
                                <Text
                                    variant="sm"
                                    color={connection.status === 'unavailable' || signedOut ? 'secondary' : 'danger'}
                                    role="status"
                                >
                                    {summary ? ': ' : ''}
                                    {status.detail}
                                </Text>
                            )}
                        </span>
                    )
                }
            >
                <SettingsLayout.RowActions className={styles.actions}>
                    {/* The backend on this computer has no web pages: its settings are the ones in this window. */}
                    {!local && (
                        <ManageAdministration
                            bridge={bridge}
                            connectionId={connection.id}
                            label="Manage backend"
                            disabled={ssh || connection.status !== 'connected'}
                            disabledReason={
                                ssh
                                    ? 'Browser administration is unavailable over SSH'
                                    : needsSignIn
                                      ? 'Sign in first'
                                      : 'Available when the backend is connected'
                            }
                        />
                    )}
                    {signingIn && (
                        <SignInWaiting
                            code={pending?.connectionId === connection.id ? pending.verificationCode : undefined}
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
                                variant="bordered"
                                color="secondary"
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
                        <Button
                            variant="bordered"
                            color="secondary"
                            size="sm"
                            onPress={() => signOut(bridge, connection)}
                        >
                            Sign out
                        </Button>
                    )}
                    {!signedOut && connection.status !== 'connected' && connection.status !== 'starting' && (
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
                    {!builtin && (
                        <>
                            <Button
                                variant="filling"
                                color="secondary"
                                size="sm"
                                iconOnly
                                aria-label={ssh ? `Edit ${connection.name}` : `Rename ${connection.name}`}
                                tooltip={ssh ? 'Edit' : 'Rename'}
                                onPress={() => openRenameBackendDialog(bridge, connection)}
                            >
                                <EditPen />
                            </Button>
                            <Button
                                variant="filling"
                                color="secondary"
                                size="sm"
                                iconOnly
                                aria-label={`Remove ${connection.name}`}
                                tooltip="Remove"
                                onPress={() => removeBackend(bridge, connection)}
                            >
                                <Trash />
                            </Button>
                        </>
                    )}
                </SettingsLayout.RowActions>
            </SettingsLayout.Row>
        </SettingsLayout.Card>
    );
}

/**
 * Settings > Backends: every collaboration backend this app is connected to. Built-in backends (`This computer` and `Clowdy Cloud`)
 * are always listed and cannot be removed; the others are self-hosted ones the person signed in to with the browser or added with a member credential.
 */
export function BackendsPage() {
    const { bridge, loaded, readFailed, connections } = backends;

    if (!bridge) {
        return (
            <SettingsLayout.Page description={DESCRIPTION}>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title="Backends are unavailable"
                        description="This version of Clowdy can't connect to a backend"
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
                        Couldn't read the backends
                    </Text>
                ) : (
                    <Waiting />
                )}
            </SettingsLayout.Page>
        );
    }

    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            <div className={styles.list}>
                {connections.map(connection => (
                    <BackendRow key={connection.id} bridge={bridge} connection={connection} />
                ))}
            </div>
        </SettingsLayout.Page>
    );
}
