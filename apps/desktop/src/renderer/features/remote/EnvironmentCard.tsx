import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Cloud, EditPen, Laptop, Trash } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import styles from './EnvironmentCard.module.css';
import { openEnvironmentDialog } from './EnvironmentDialog';
import { EnvironmentNotice } from './EnvironmentNotice';
import { reasonOf } from './remoteActions';
import { addressOf, type StatusView, statusView, thisComputerName } from './remoteView';

import type { ReactNode } from 'react';
import type { RemoteBridge, RemoteEnvironment, RemoteStatus } from '../../../shared/remote';

/**
 * Runs one call of the bridge and tells which one is running, so its button waits. A refusal of the main process is a toast with its own words; the window may reload when the call
 * ends (the active environment changed), which leaves nothing to clean up.
 */
function useBridgeCall() {
    const [running, setRunning] = useState<string>();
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

    return { running, call };
}

/** The name of an environment, with its mark and its badge: the title of its row. */
function CardTitle({ icon, name, badge }: { icon: ReactNode; name: string; badge?: StatusView }) {
    return (
        <span className={styles.title}>
            <span className={styles.icon} aria-hidden>
                {icon}
            </span>
            <span className={styles.name}>{name}</span>
            {badge && (
                <Chip tone={badge.tone} size="xs" shape="pill">
                    {badge.label}
                </Chip>
            )}
        </span>
    );
}

/** This computer's connection is up whenever it is the active one. */
const LOCAL_BADGE: StatusView = { label: 'Connected', tone: 'success' };

/** This computer's own daemon, always the first of the list: it is the one in use while no remote environment is active. */
export function LocalCard({ isActive }: { isActive: boolean }) {
    const name = thisComputerName();

    return (
        <SettingsLayout.Card as="section" aria-label={name} divided>
            <SettingsLayout.Row
                title={<CardTitle icon={<Laptop />} name={name} badge={isActive ? LOCAL_BADGE : undefined} />}
                description="Runs on this computer"
            />
        </SettingsLayout.Card>
    );
}

/** Asks, then removes the environment and its trusted host key; the server and what runs on it stay as they are. */
function removeEnvironment(bridge: RemoteBridge, environment: RemoteEnvironment, isActive: boolean): void {
    openConfirmModal({
        title: `Remove ${environment.name}?`,
        message: `Clowdy forgets this environment and the host key you trusted. Nothing changes on the server.${
            isActive ? ` You go back to ${thisComputerName()}.` : ''
        }`,
        confirmLabel: 'Remove environment',
        destructive: true,
        onConfirm: async () => {
            await bridge.remove(environment.id);
        },
    });
}

export interface EnvironmentCardProps {
    bridge: RemoteBridge;
    environment: RemoteEnvironment;
    /** The status of this environment: the connection's while it is the active one, idle otherwise. */
    status: RemoteStatus;
    isActive: boolean;
    isInstalling?: boolean;
    isUpdating?: boolean;
    updateResult?: { message: string; failed: boolean };
    isInstallationRunning?: boolean;
}

/** One remote environment: its name, address and badge, the buttons that connect, disconnect, edit and remove it, and under them what the person needs to know about its status. */
export function EnvironmentCard({
    bridge,
    environment,
    status,
    isActive,
    isInstalling = false,
    isUpdating = false,
    updateResult,
    isInstallationRunning = false,
}: EnvironmentCardProps) {
    const { running, call } = useBridgeCall();
    const [updateCheck, setUpdateCheck] = useState<{ version: number; available: boolean }>();
    const [updateError, setUpdateError] = useState('');
    const [checkingUpdate, setCheckingUpdate] = useState(false);
    const [updated, setUpdated] = useState(false);
    const [installChecked, setInstallChecked] = useState(false);
    const [checkingInstall, setCheckingInstall] = useState(false);
    const [checkError, setCheckError] = useState('');
    const [checkAttempt, setCheckAttempt] = useState(0);
    const bridgeRef = useRef(bridge);
    bridgeRef.current = bridge;
    const waiting = status.state === 'needs-trust';
    const needsInstallCheck =
        environment.transport !== 'direct' && isActive && status.state === 'failed' && status.failure === 'no-daemon';
    useEffect(() => {
        if (!needsInstallCheck || isInstalling) return;
        let current = true;
        setInstallChecked(false);
        setCheckError('');
        setCheckingInstall(true);
        void bridgeRef.current
            .checkInstall(environment.id)
            .then(
                () => {
                    if (current) setInstallChecked(true);
                },
                error => {
                    if (current) setCheckError(reasonOf(error));
                }
            )
            .finally(() => {
                if (current) setCheckingInstall(false);
            });
        return () => {
            current = false;
        };
    }, [environment.id, needsInstallCheck, isInstalling, checkAttempt]);
    // A changed host key is never accepted by trying again: the way is to remove the environment and add it again, which the notice says.
    const canRetry = status.state === 'failed' && status.failure !== 'host-key-changed';

    return (
        <SettingsLayout.Card as="section" aria-label={environment.name} divided>
            <SettingsLayout.Row
                title={
                    <CardTitle
                        icon={<Cloud />}
                        name={environment.name}
                        badge={
                            isInstalling
                                ? { label: 'Installing', tone: 'accent' }
                                : isUpdating
                                  ? { label: 'Updating', tone: 'accent' }
                                  : environment.transport === 'direct' &&
                                      status.state === 'failed' &&
                                      status.failure === 'auth'
                                    ? { label: 'Token refused', tone: 'danger' }
                                    : statusView(status)
                        }
                    />
                }
                description={<span className={styles.address}>{addressOf(environment)}</span>}
            >
                <div className={styles.actions}>
                    {!isActive && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'connect'}
                            isDisabled={isInstallationRunning}
                            onPress={() => void call('connect', () => bridge.connect(environment.id))}
                        >
                            Connect
                        </Button>
                    )}
                    {isActive && canRetry && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'connect'}
                            isDisabled={isInstalling}
                            onPress={() =>
                                void call('connect', async () => {
                                    setInstallChecked(false);
                                    setCheckError('');
                                    await bridge.connect(environment.id);
                                    setCheckAttempt(attempt => attempt + 1);
                                })
                            }
                        >
                            Try again
                        </Button>
                    )}
                    {environment.transport !== 'direct' && isActive && status.state === 'connected' && !isUpdating && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={checkingUpdate || running === 'update'}
                            isDisabled={isInstallationRunning}
                            onPress={() => {
                                if (updateCheck?.available) {
                                    setUpdateCheck(undefined);
                                    void call('update', async () => {
                                        await bridge.update(environment.id);
                                        setUpdated(true);
                                    });
                                } else {
                                    setCheckingUpdate(true);
                                    setUpdateError('');
                                    setUpdated(false);
                                    void bridge
                                        .checkUpdate(environment.id)
                                        .then(setUpdateCheck, error => setUpdateError(reasonOf(error)))
                                        .finally(() => setCheckingUpdate(false));
                                }
                            }}
                        >
                            {updateCheck?.available ? 'Update server' : 'Check for server updates'}
                        </Button>
                    )}
                    {needsInstallCheck && (
                        <Button
                            variant="filling"
                            color="primary"
                            size="sm"
                            isPending={isInstalling || running === 'install' || checkingInstall}
                            isDisabled={running !== undefined && running !== 'install'}
                            onPress={() =>
                                void (installChecked
                                    ? call('install', () => bridge.install(environment.id))
                                    : setCheckAttempt(attempt => attempt + 1))
                            }
                        >
                            {isInstalling || running === 'install'
                                ? 'Installing…'
                                : checkingInstall
                                  ? 'Checking…'
                                  : installChecked
                                    ? 'Install server'
                                    : 'Check again'}
                        </Button>
                    )}
                    {isActive && !waiting && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'disconnect'}
                            onPress={() => void call('disconnect', () => bridge.disconnect())}
                        >
                            Disconnect
                        </Button>
                    )}
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        iconOnly
                        aria-label={`Edit ${environment.name}`}
                        tooltip="Edit"
                        isDisabled={isActive}
                        disabledReason="Disconnect to edit"
                        onPress={() => openEnvironmentDialog({ bridge, environment })}
                    >
                        <EditPen />
                    </Button>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        iconOnly
                        aria-label={`Remove ${environment.name}`}
                        tooltip="Remove"
                        isDisabled={isInstalling || isUpdating}
                        onPress={() => removeEnvironment(bridge, environment, isActive)}
                    >
                        <Trash />
                    </Button>
                </div>
            </SettingsLayout.Row>
            {(isUpdating || updateError || updateCheck || updated || updateResult) && (
                <SettingsLayout.Block>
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
                                  : updateCheck
                                    ? updateCheck.available
                                        ? `Server ${updateCheck.version} can be updated`
                                        : `Server ${updateCheck.version} is up to date`
                                    : updateResult?.message)}
                    </Text>
                </SettingsLayout.Block>
            )}
            {needsInstallCheck && !isInstalling && checkError && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="danger" role="alert">
                        {checkError}
                    </Text>
                </SettingsLayout.Block>
            )}
            {isInstalling && status.state !== 'failed' && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="secondary" role="status">
                        Installing server…
                    </Text>
                </SettingsLayout.Block>
            )}
            {!isInstalling && status.state !== 'idle' && status.state !== 'connecting' && (
                <SettingsLayout.Block>
                    <EnvironmentNotice
                        environment={environment}
                        status={status}
                        isBusy={running === 'trust' || running === 'cancel'}
                        onTrust={fingerprint => void call('trust', () => bridge.trust(environment.id, fingerprint))}
                        onCancel={() => void call('cancel', () => bridge.disconnect())}
                    />
                </SettingsLayout.Block>
            )}
        </SettingsLayout.Card>
    );
}
