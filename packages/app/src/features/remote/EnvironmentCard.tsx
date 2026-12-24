import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Cloud, EditPen, Trash } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import styles from './EnvironmentCard.module.css';
import { openEnvironmentDialog } from './EnvironmentDialog';
import { EnvironmentNotice } from './EnvironmentNotice';
import { reasonOf } from './remoteActions';
import { addressOf, type StatusView, statusView } from './remoteView';

import type { ReactNode } from 'react';
import type { RemoteBridge, RemoteEnvironment, RemoteStatus } from '../../bridge/remote';

/**
 * Runs one call of the bridge and tells which one is running, so its button waits. A refusal of the main process is a toast with its own words.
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

/** Asks, then removes the environment and its trusted host key; the server and what runs on it stay as they are. */
function removeEnvironment(bridge: RemoteBridge, environment: RemoteEnvironment): void {
    openConfirmModal({
        title: m.desktop_connections_confirm_remove({ v0: environment.name }),
        message:
            m.desktop_connections_clowdy_forgets_this_environment_and_the_host_key_you_trusted_nothing_changes_on_the_server(),
        confirmLabel: m.desktop_connections_remove_environment(),
        destructive: true,
        onConfirm: async () => {
            await bridge.remove(environment.id);
        },
    });
}

export interface EnvironmentCardProps {
    bridge: RemoteBridge;
    environment: RemoteEnvironment;
    status: RemoteStatus;
    isInstalling?: boolean;
    isUpdating?: boolean;
    updateResult?: { message: string; failed: boolean };
    isInstallationRunning?: boolean;
}

/** One SSH remote machine: its name, address and badge, connect/disconnect/install/update/edit/remove actions, and status details. */
export function EnvironmentCard({
    bridge,
    environment,
    status,
    isInstalling = false,
    isUpdating = false,
    updateResult,
    isInstallationRunning = false,
}: EnvironmentCardProps) {
    const { running, call } = useBridgeCall();
    const [updateCheck, setUpdateCheck] = useState<{ version: number; available: boolean }>();
    const [updateError, setUpdateError] = useState<string | Error>('');
    const [checkingUpdate, setCheckingUpdate] = useState(false);
    const [updateRequested, setUpdateRequested] = useState(false);
    const [installChecked, setInstallChecked] = useState(false);
    const [checkingInstall, setCheckingInstall] = useState(false);
    const [checkError, setCheckError] = useState<string | Error>('');
    const [checkAttempt, setCheckAttempt] = useState(0);
    const bridgeRef = useRef(bridge);
    bridgeRef.current = bridge;

    const waiting = status.state === 'needs-trust';
    const live = status.state === 'connected' || status.state === 'connecting' || status.state === 'reconnecting';
    const needsInstallCheck =
        environment.transport !== 'direct' && status.state === 'failed' && status.failure === 'no-daemon';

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
                    if (current) setCheckError(error instanceof Error ? error : String(error));
                }
            )
            .finally(() => {
                if (current) setCheckingInstall(false);
            });
        return () => {
            current = false;
        };
    }, [environment.id, needsInstallCheck, isInstalling, checkAttempt]);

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
                                  : statusView(status, environment)
                        }
                    />
                }
                description={<span className={styles.address}>{addressOf(environment)}</span>}
            >
                <SettingsLayout.RowActions className={styles.actions}>
                    {status.state === 'idle' && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'connect'}
                            isDisabled={isInstallationRunning}
                            onPress={() => void call('connect', () => bridge.connect(environment.id))}
                        >
                            {m.desktop_connections_connect()}
                        </Button>
                    )}
                    {canRetry && (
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
                            {m.desktop_try_again()}
                        </Button>
                    )}
                    {environment.transport !== 'direct' && status.state === 'connected' && !isUpdating && (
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
                                        setUpdateRequested(true);
                                    });
                                } else {
                                    setCheckingUpdate(true);
                                    setUpdateError('');
                                    setUpdateRequested(false);
                                    void bridge
                                        .checkUpdate(environment.id)
                                        .then(setUpdateCheck, error =>
                                            setUpdateError(error instanceof Error ? error : String(error))
                                        )
                                        .finally(() => setCheckingUpdate(false));
                                }
                            }}
                        >
                            {updateCheck?.available
                                ? m.desktop_connections_update_server()
                                : m.desktop_connections_check_for_server_updates()}
                        </Button>
                    )}
                    {needsInstallCheck && (
                        <Button
                            variant="filled"
                            color="contrast"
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
                                    ? m.desktop_connections_install_server()
                                    : m.desktop_connections_check_again()}
                        </Button>
                    )}
                    {live && !waiting && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            isPending={running === 'disconnect'}
                            onPress={() => void call('disconnect', () => bridge.disconnect(environment.id))}
                        >
                            {m.desktop_connections_disconnect()}
                        </Button>
                    )}
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        iconOnly
                        aria-label={m.desktop_connections_edit_v0({ v0: environment.name })}
                        tooltip={m.desktop_settings_copy_edit()}
                        isDisabled={isInstalling || isUpdating}
                        disabledReason={isUpdating ? m.desktop_updating() : m.desktop_installing()}
                        onPress={() => openEnvironmentDialog({ bridge, environment })}
                    >
                        <EditPen />
                    </Button>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="sm"
                        iconOnly
                        aria-label={m.desktop_connections_remove_v0({ v0: environment.name })}
                        tooltip={m.common_remove()}
                        isDisabled={isInstalling || isUpdating}
                        onPress={() => removeEnvironment(bridge, environment)}
                    >
                        <Trash />
                    </Button>
                </SettingsLayout.RowActions>
            </SettingsLayout.Row>
            {(isUpdating || updateError || updateCheck || updateRequested || updateResult) && (
                <SettingsLayout.Block>
                    <Text
                        variant="sm"
                        color={updateError || updateResult?.failed ? 'danger' : 'secondary'}
                        role={updateError || updateResult?.failed ? 'alert' : 'status'}
                    >
                        {isUpdating
                            ? m.desktop_connections_updating_server()
                            : (updateError ? reasonOf(updateError) : '') ||
                              (updateRequested
                                  ? m.desktop_connections_updating_server()
                                  : updateCheck
                                    ? updateCheck.available
                                        ? m.desktop_connections_server_v0_can_be_updated({ v0: updateCheck.version })
                                        : m.desktop_connections_server_v0_is_up_to_date({ v0: updateCheck.version })
                                    : updateResult?.message)}
                    </Text>
                </SettingsLayout.Block>
            )}
            {needsInstallCheck && !isInstalling && checkError && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="danger" role="alert">
                        {reasonOf(checkError)}
                    </Text>
                </SettingsLayout.Block>
            )}
            {isInstalling && status.state !== 'failed' && (
                <SettingsLayout.Block>
                    <Text variant="sm" color="secondary" role="status">
                        {m.desktop_connections_installing_server()}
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
                        onCancel={() => void call('cancel', () => bridge.disconnect(environment.id))}
                    />
                </SettingsLayout.Block>
            )}
        </SettingsLayout.Card>
    );
}
