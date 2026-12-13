import { Button } from '@clowdy/components/Button';
import { Checkbox } from '@clowdy/components/Checkbox';
import { Chip } from '@clowdy/components/Chip';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Modal } from '@clowdy/components/Modal';
import { ConfirmModalContent, openConfirmModal, Z_INDEX } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { EditPen, LinkBroken, More, Plug, Refresh, Server, Trash } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { openEnvironmentDialog } from '../remote/EnvironmentDialog';
import { EnvironmentNotice } from '../remote/EnvironmentNotice';
import { reasonOf } from '../remote/remoteActions';
import { remoteEnvironments } from '../remote/remoteStore';
import { addressOf, failureAdvice, type StatusView, statusView } from '../remote/remoteView';
import styles from './Backends.module.css';

import type { RemoteBridge, RemoteEnvironment, RemoteStatus } from '../../../shared/remote';

export interface RemoteMachineSshRowProps {
    bridge: RemoteBridge;
    environment: RemoteEnvironment;
    status: RemoteStatus;
    isInstalling?: boolean;
    isUpdating?: boolean;
    isUninstalling?: boolean;
    updateResult?: { message: string; failed: boolean };
    isInstallationRunning?: boolean;
}

function sshStatusDisplay(
    status: RemoteStatus,
    environment: RemoteEnvironment,
    isInstalling: boolean,
    isUpdating: boolean,
    isUninstalling: boolean,
    checkingInstall: boolean,
    installChecked: boolean
): StatusView & { busy?: boolean } {
    if (isInstalling) return { label: 'Installing', tone: 'neutral', busy: true };
    if (isUpdating) return { label: 'Updating', tone: 'neutral', busy: true };
    if (isUninstalling) return { label: 'Uninstalling', tone: 'neutral', busy: true };
    if (status.state === 'connected') return { label: 'Online', tone: 'success' };
    if (status.state === 'idle') return { label: 'Offline', tone: 'neutral' };
    if (status.state === 'connecting') return { label: 'Connecting', tone: 'neutral', busy: true };
    if (status.state === 'reconnecting') return { label: 'Reconnecting', tone: 'warning', busy: true };
    if (environment.transport !== 'direct' && status.state === 'failed' && status.failure === 'no-daemon') {
        if (installChecked) return { label: 'Not installed', tone: 'neutral' };
        if (checkingInstall) return { label: 'Checking', tone: 'neutral', busy: true };
    }
    return statusView(status, environment);
}

function isSshConnected(status: RemoteStatus, environment: RemoteEnvironment): boolean {
    if (environment.transport === 'direct') return false;
    if (status.state === 'connected') return true;
    return status.state === 'failed' && (status.failure === 'no-daemon' || status.failure === 'protocol-mismatch');
}

function removeSshMachine(bridge: RemoteBridge, environment: RemoteEnvironment): void {
    openConfirmModal({
        title: `Remove ${environment.name}?`,
        message: 'Clowdy forgets this environment and the host key you trusted. Nothing changes on the server.',
        confirmLabel: 'Remove machine',
        destructive: true,
        onConfirm: async () => {
            await bridge.remove(environment.id);
        },
    });
}

function UninstallServerModal({
    bridge,
    environment,
    onUninstalled,
}: {
    bridge: RemoteBridge;
    environment: RemoteEnvironment;
    onUninstalled: () => void;
}) {
    const [purge, setPurge] = useState(false);

    return (
        <ConfirmModalContent
            title={`Uninstall Clowdy server from ${environment.name}?`}
            message={
                <div className={styles.uninstallBody}>
                    <Text variant="sm" color="secondary">
                        {`Stops and removes the Clowdy server service and binaries on ${environment.host}`}
                    </Text>
                    <Checkbox isSelected={purge} onChange={setPurge}>
                        Also delete server chats, tasks, and credentials
                    </Checkbox>
                    <Text variant="xs" color="secondary">
                        {purge
                            ? 'Deletes ~/.local/share/clowdy/daemon and server config; project folders stay untouched'
                            : 'Keeps existing chats and credentials on the host; check above to reinstall automatically later'}
                    </Text>
                </div>
            }
            confirmLabel="Uninstall server"
            destructive
            initialFocus="cancel"
            errorIn="dialog"
            onConfirm={async () => {
                try {
                    await bridge.uninstall(environment.id, purge);
                    onUninstalled();
                } catch (error) {
                    throw new Error(reasonOf(error));
                }
            }}
        />
    );
}

/** One saved SSH server inside the unified Remote machines list. */
export function RemoteMachineSshRow({
    bridge,
    environment,
    status,
    isInstalling = false,
    isUpdating = false,
    isUninstalling = false,
    updateResult,
    isInstallationRunning = false,
}: RemoteMachineSshRowProps) {
    const [running, setRunning] = useState<string>();
    const useSharedCache = bridge === remoteEnvironments.bridge;
    const cachedUpdate = useSharedCache ? remoteEnvironments.updateCheckOf(environment.id) : undefined;
    const [updateCheck, setUpdateCheck] = useState<{ version: number; available: boolean } | undefined>(
        cachedUpdate && 'available' in cachedUpdate ? cachedUpdate : undefined
    );
    const [manualUpdateNotice, setManualUpdateNotice] = useState(false);
    const [updateError, setUpdateError] = useState('');
    const [checkingUpdate, setCheckingUpdate] = useState(false);
    const [updated, setUpdated] = useState(false);
    const cachedCheck = useSharedCache ? remoteEnvironments.installCheckOf(environment.id) : undefined;
    const [installChecked, setInstallChecked] = useState(cachedCheck === 'not-installed');
    const [checkingInstall, setCheckingInstall] = useState(false);
    const [checkError, setCheckError] = useState(
        cachedCheck && cachedCheck !== 'not-installed' ? cachedCheck.error : ''
    );
    const [checkAttempt, setCheckAttempt] = useState(0);
    const checkedKeyRef = useRef<string | undefined>(undefined);
    const updateCheckedKeyRef = useRef<string | undefined>(undefined);
    const bridgeRef = useRef(bridge);
    bridgeRef.current = bridge;

    const call = async (name: string, run: () => Promise<unknown>) => {
        setRunning(name);
        try {
            await run();
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setRunning(undefined);
        }
    };

    const waiting = status.state === 'needs-trust';
    const live = status.state === 'connected' || status.state === 'connecting' || status.state === 'reconnecting';
    const needsInstallCheck =
        environment.transport !== 'direct' && status.state === 'failed' && status.failure === 'no-daemon';
    const needsUpdateCheck = environment.transport !== 'direct' && status.state === 'connected';
    const canUninstall =
        environment.transport !== 'direct' &&
        (status.state === 'connected' ||
            (status.state === 'failed' &&
                (status.failure === 'protocol-mismatch' || (status.failure === 'no-daemon' && !installChecked))));
    const canRetry = status.state === 'failed' && status.failure !== 'host-key-changed';

    useEffect(() => {
        if (!needsUpdateCheck) {
            updateCheckedKeyRef.current = undefined;
            setUpdateCheck(undefined);
            setManualUpdateNotice(false);
            return;
        }
        if (isUpdating || isUninstalling || updateCheckedKeyRef.current === environment.id) return;
        const cached =
            bridgeRef.current === remoteEnvironments.bridge
                ? remoteEnvironments.updateCheckOf(environment.id)
                : undefined;
        if (cached !== undefined) {
            updateCheckedKeyRef.current = environment.id;
            if ('available' in cached) setUpdateCheck(cached);
            return;
        }
        updateCheckedKeyRef.current = environment.id;
        let current = true;
        let settled = false;
        void bridgeRef.current
            .checkUpdate(environment.id)
            .then(
                result => {
                    if (bridgeRef.current === remoteEnvironments.bridge) {
                        remoteEnvironments.setUpdateCheck(environment.id, result);
                    }
                    if (current) setUpdateCheck(result);
                },
                error => {
                    if (bridgeRef.current === remoteEnvironments.bridge) {
                        remoteEnvironments.setUpdateCheck(environment.id, { error: reasonOf(error) });
                    }
                }
            )
            .finally(() => {
                settled = true;
            });
        return () => {
            current = false;
            if (!settled) updateCheckedKeyRef.current = undefined;
        };
    }, [environment.id, needsUpdateCheck, isUpdating, isUninstalling]);

    useEffect(() => {
        if (!needsInstallCheck) {
            checkedKeyRef.current = undefined;
            return;
        }
        const key = `${environment.id}:${checkAttempt}`;
        if (isInstalling || checkedKeyRef.current === key) return;
        const cached =
            bridgeRef.current === remoteEnvironments.bridge
                ? remoteEnvironments.installCheckOf(environment.id)
                : undefined;
        if (cached !== undefined) {
            checkedKeyRef.current = key;
            setInstallChecked(cached === 'not-installed');
            setCheckError(cached === 'not-installed' ? '' : cached.error);
            return;
        }
        checkedKeyRef.current = key;
        let current = true;
        let settled = false;
        setInstallChecked(false);
        setCheckError('');
        setCheckingInstall(true);
        void bridgeRef.current
            .checkInstall(environment.id)
            .then(
                () => {
                    if (bridgeRef.current === remoteEnvironments.bridge) {
                        remoteEnvironments.setInstallCheck(environment.id, 'not-installed');
                    }
                    if (current) setInstallChecked(true);
                },
                error => {
                    const message = reasonOf(error);
                    if (bridgeRef.current === remoteEnvironments.bridge) {
                        remoteEnvironments.setInstallCheck(environment.id, { error: message });
                    }
                    if (current) setCheckError(message);
                }
            )
            .finally(() => {
                settled = true;
                if (current) setCheckingInstall(false);
            });
        return () => {
            current = false;
            if (!settled) checkedKeyRef.current = undefined;
        };
    }, [environment.id, needsInstallCheck, isInstalling, checkAttempt]);

    const checkAgain = () => {
        if (useSharedCache) remoteEnvironments.setInstallCheck(environment.id, undefined);
        setInstallChecked(false);
        setCheckError('');
        setCheckAttempt(attempt => attempt + 1);
    };

    const connect = () => {
        void call('connect', async () => {
            if (useSharedCache) remoteEnvironments.setInstallCheck(environment.id, undefined);
            setInstallChecked(false);
            setCheckError('');
            await bridge.connect(environment.id);
            setCheckAttempt(attempt => attempt + 1);
        });
    };

    const confirmInstallServer = () => {
        openConfirmModal({
            title: `Install Clowdy server on ${environment.name}?`,
            message: `Clowdy will download and install the Linux server package on ${environment.host} over SSH`,
            confirmLabel: 'Install server',
            errorIn: 'dialog',
            onConfirm: async () => {
                setRunning('install');
                try {
                    await bridge.install(environment.id);
                } catch (error) {
                    throw new Error(reasonOf(error));
                } finally {
                    setRunning(undefined);
                }
            },
        });
    };

    const triggerUpdate = () => {
        if (updateCheck?.available) {
            if (useSharedCache) remoteEnvironments.setUpdateCheck(environment.id, undefined);
            setUpdateCheck(undefined);
            setManualUpdateNotice(false);
            void call('update', async () => {
                await bridge.update(environment.id);
                setUpdated(true);
            });
            return;
        }
        if (useSharedCache) remoteEnvironments.setUpdateCheck(environment.id, undefined);
        setCheckingUpdate(true);
        setManualUpdateNotice(true);
        setUpdateError('');
        setUpdated(false);
        void bridge
            .checkUpdate(environment.id)
            .then(
                result => {
                    if (useSharedCache) remoteEnvironments.setUpdateCheck(environment.id, result);
                    setUpdateCheck(result);
                },
                error => setUpdateError(reasonOf(error))
            )
            .finally(() => setCheckingUpdate(false));
    };

    const confirmUninstallServer = () => {
        Modal.create({
            shadow: true,
            width: 380,
            clickOut: true,
            closeOnEscape: true,
            closeButton: false,
            role: 'alertdialog',
            zIndex: Z_INDEX.confirm,
            component: (
                <UninstallServerModal
                    bridge={bridge}
                    environment={environment}
                    onUninstalled={() => {
                        if (useSharedCache) {
                            remoteEnvironments.setInstallCheck(environment.id, undefined);
                            remoteEnvironments.setUpdateCheck(environment.id, undefined);
                        }
                        setUpdateCheck(undefined);
                        setInstallChecked(false);
                        setCheckError('');
                        setCheckAttempt(attempt => attempt + 1);
                    }}
                />
            ),
        });
    };

    const badge = sshStatusDisplay(
        status,
        environment,
        isInstalling,
        isUpdating,
        isUninstalling,
        checkingInstall,
        installChecked
    );
    const sshConnected = isSshConnected(status, environment);
    const showNotInstalled = Boolean(
        needsInstallCheck && !isInstalling && !isUninstalling && !checkingInstall && installChecked
    );
    const showFailureRow = Boolean(
        !isInstalling && !isUninstalling && !checkingInstall && !showNotInstalled && status.state === 'failed'
    );
    const showUpdateAvailable = Boolean(
        status.state === 'connected' && !isUpdating && !isUninstalling && !updated && updateCheck?.available
    );
    const showUpdateStatus = Boolean(
        isUpdating ||
            updateError ||
            updated ||
            updateResult ||
            (manualUpdateNotice && updateCheck && !updateCheck.available)
    );
    const showInstallingNote = Boolean(isInstalling && status.state !== 'failed');
    const showUninstallingNote = Boolean(isUninstalling);
    const showNotice = Boolean(
        !isInstalling &&
            !isUninstalling &&
            (status.state === 'needs-trust' ||
                status.state === 'reconnecting' ||
                (status.state === 'connected' && Boolean(status.notice)))
    );
    const showDetails =
        showNotInstalled ||
        showFailureRow ||
        showUpdateAvailable ||
        showUpdateStatus ||
        showInstallingNote ||
        showUninstallingNote ||
        showNotice;
    const failureText =
        status.state === 'failed'
            ? (needsInstallCheck && checkError) || status.message || failureAdvice(status.failure, environment).title
            : '';

    return (
        <SettingsLayout.Card as="li" divided className={styles.sshItem} aria-label={environment.name}>
            <div className={styles.pairedRow}>
                <div className={styles.pairedDevice}>
                    <div className={styles.pairedBadge} aria-hidden>
                        <Server size={16} />
                    </div>
                    <div className={styles.pairedIdentity}>
                        <div className={styles.pairedNameRow}>
                            <Text variant="sm" weight="medium" truncate>
                                {environment.name}
                            </Text>
                            <Chip size="xs" tone={sshConnected ? 'success' : undefined}>
                                SSH
                            </Chip>
                        </div>
                        <Text variant="xs" color="secondary" truncate>
                            {addressOf(environment)}
                        </Text>
                    </div>
                </div>
                <div className={styles.pairedMeta}>
                    <Chip
                        tone={badge.tone}
                        icon={badge.busy ? <Spinner size="xs" aria-hidden="true" /> : undefined}
                        size="sm"
                        shape="pill"
                    >
                        {badge.label}
                    </Chip>
                    {status.state === 'idle' && (
                        <Button
                            variant="bordered"
                            color="secondary"
                            size="sm"
                            spinnerPlacement="start"
                            isPending={running === 'connect'}
                            isDisabled={isInstallationRunning}
                            onPress={() => void call('connect', () => bridge.connect(environment.id))}
                        >
                            {running === 'connect' ? 'Connecting' : 'Connect'}
                        </Button>
                    )}
                    <MenuTrigger>
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={`${environment.name} actions`}
                        >
                            <More size={14} aria-hidden />
                        </Button>
                        <Popover placement="bottom end" width={220}>
                            <Menu
                                aria-label={`${environment.name} actions`}
                                size="md"
                                onAction={key => {
                                    if (key === 'connect') connect();
                                    else if (key === 'disconnect') {
                                        void call('disconnect', () => bridge.disconnect(environment.id));
                                    } else if (key === 'update') triggerUpdate();
                                    else if (key === 'edit') openEnvironmentDialog({ bridge, environment });
                                    else if (key === 'uninstall') confirmUninstallServer();
                                    else if (key === 'remove') removeSshMachine(bridge, environment);
                                }}
                            >
                                {(status.state === 'idle' || canRetry) && (
                                    <MenuItem
                                        id="connect"
                                        text={canRetry ? 'Reconnect' : 'Connect'}
                                        icon={<Plug />}
                                        isDisabled={isInstallationRunning || running === 'connect'}
                                    />
                                )}
                                {live && !waiting && (
                                    <MenuItem
                                        id="disconnect"
                                        text="Disconnect"
                                        icon={<LinkBroken />}
                                        isDisabled={running === 'disconnect'}
                                    />
                                )}
                                {environment.transport !== 'direct' && status.state === 'connected' && !isUpdating && (
                                    <MenuItem
                                        id="update"
                                        text={updateCheck?.available ? 'Update server' : 'Check for server updates'}
                                        icon={<Refresh />}
                                        isDisabled={isInstallationRunning || checkingUpdate || running === 'update'}
                                    />
                                )}
                                <MenuItem
                                    id="edit"
                                    text="Edit"
                                    icon={<EditPen />}
                                    isDisabled={live || waiting || isUninstalling}
                                />
                                <MenuSeparator />
                                {canUninstall && (
                                    <MenuItem
                                        id="uninstall"
                                        text="Uninstall server…"
                                        icon={<Trash />}
                                        isDanger
                                        isDisabled={isInstallationRunning}
                                    />
                                )}
                                <MenuItem
                                    id="remove"
                                    text="Remove…"
                                    icon={<Trash />}
                                    isDanger
                                    isDisabled={isInstalling || isUpdating || isUninstalling}
                                />
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                </div>
            </div>
            {showDetails && (
                <div className={styles.sshDetails}>
                    {showUpdateAvailable && updateCheck && (
                        <div className={styles.sshInstallRow}>
                            <Text variant="sm" color="secondary" className={styles.sshDetailText}>
                                {`A newer Clowdy server (${updateCheck.version}) is available for ${environment.host}`}
                            </Text>
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                spinnerPlacement="start"
                                isPending={isUpdating || running === 'update'}
                                isDisabled={isInstallationRunning || (running !== undefined && running !== 'update')}
                                onPress={triggerUpdate}
                            >
                                {isUpdating || running === 'update' ? 'Updating' : 'Update server'}
                            </Button>
                        </div>
                    )}
                    {showUpdateStatus && (
                        <Text
                            variant="sm"
                            color={updateError || updateResult?.failed ? 'danger' : 'secondary'}
                            role={updateError || updateResult?.failed ? 'alert' : 'status'}
                        >
                            {isUpdating
                                ? 'Updating server…'
                                : updateError ||
                                  (updated
                                      ? 'Server updated'
                                      : updateCheck && !updateCheck.available
                                        ? `Server ${updateCheck.version} is up to date`
                                        : updateResult?.message)}
                        </Text>
                    )}
                    {showNotInstalled && (
                        <div className={styles.sshInstallRow}>
                            <Text variant="sm" color="secondary" className={styles.sshDetailText}>
                                {`Clowdy server is not installed on ${environment.host} yet. Install it to run Spaces and agents remotely.`}
                            </Text>
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                spinnerPlacement="start"
                                isPending={isInstalling || running === 'install'}
                                isDisabled={running !== undefined && running !== 'install'}
                                onPress={confirmInstallServer}
                            >
                                {isInstalling || running === 'install' ? 'Installing' : 'Install server'}
                            </Button>
                        </div>
                    )}
                    {showFailureRow && (
                        <div className={styles.sshInstallRow}>
                            <Text variant="sm" color="danger" className={styles.sshDetailText} role="alert">
                                {failureText}
                            </Text>
                            {needsInstallCheck ? (
                                <Button
                                    variant="bordered"
                                    color="secondary"
                                    size="sm"
                                    spinnerPlacement="start"
                                    isPending={checkingInstall}
                                    isDisabled={running !== undefined}
                                    onPress={checkAgain}
                                >
                                    {checkingInstall ? 'Checking' : 'Check again'}
                                </Button>
                            ) : (
                                canRetry && (
                                    <Button
                                        variant="bordered"
                                        color="secondary"
                                        size="sm"
                                        spinnerPlacement="start"
                                        isPending={running === 'connect'}
                                        isDisabled={isInstalling}
                                        onPress={connect}
                                    >
                                        {running === 'connect' ? 'Connecting' : 'Reconnect'}
                                    </Button>
                                )
                            )}
                        </div>
                    )}
                    {showInstallingNote && (
                        <Text variant="sm" color="secondary" role="status">
                            Installing server…
                        </Text>
                    )}
                    {showUninstallingNote && (
                        <Text variant="sm" color="secondary" role="status">
                            Uninstalling server…
                        </Text>
                    )}
                    {showNotice && (
                        <EnvironmentNotice
                            environment={environment}
                            status={status}
                            isBusy={running === 'trust' || running === 'cancel'}
                            onTrust={fingerprint => void call('trust', () => bridge.trust(environment.id, fingerprint))}
                            onCancel={() => void call('cancel', () => bridge.disconnect(environment.id))}
                        />
                    )}
                </div>
            )}
        </SettingsLayout.Card>
    );
}
