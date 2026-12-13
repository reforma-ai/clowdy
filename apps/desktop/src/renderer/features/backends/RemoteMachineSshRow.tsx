import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { EditPen, LinkBroken, More, Plug, Refresh, Server, Trash } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { openEnvironmentDialog } from '../remote/EnvironmentDialog';
import { EnvironmentNotice } from '../remote/EnvironmentNotice';
import { reasonOf } from '../remote/remoteActions';
import { addressOf, failureAdvice, type StatusView, statusView } from '../remote/remoteView';
import styles from './Backends.module.css';

import type { RemoteBridge, RemoteEnvironment, RemoteStatus } from '../../../shared/remote';

export interface RemoteMachineSshRowProps {
    bridge: RemoteBridge;
    environment: RemoteEnvironment;
    status: RemoteStatus;
    isInstalling?: boolean;
    isUpdating?: boolean;
    updateResult?: { message: string; failed: boolean };
    isInstallationRunning?: boolean;
}

function sshStatusDisplay(
    status: RemoteStatus,
    environment: RemoteEnvironment,
    isInstalling: boolean,
    isUpdating: boolean,
    checkingInstall: boolean,
    installChecked: boolean
): StatusView & { busy?: boolean } {
    if (isInstalling) return { label: 'Installing', tone: 'neutral', busy: true };
    if (isUpdating) return { label: 'Updating', tone: 'neutral', busy: true };
    if (status.state === 'connected') return { label: m.desktop_connections_online(), tone: 'success' };
    if (status.state === 'idle') return { label: m.desktop_conversation_offline(), tone: 'neutral' };
    if (status.state === 'connecting')
        return { label: m.desktop_connections_connecting(), tone: 'neutral', busy: true };
    if (status.state === 'reconnecting')
        return { label: m.desktop_connections_reconnecting(), tone: 'warning', busy: true };
    if (environment.transport !== 'direct' && status.state === 'failed' && status.failure === 'no-daemon') {
        if (installChecked) return { label: m.desktop_connections_not_installed(), tone: 'neutral' };
        if (checkingInstall) return { label: 'Checking', tone: 'neutral', busy: true };
    }
    return statusView(status, environment);
}

function removeSshMachine(bridge: RemoteBridge, environment: RemoteEnvironment): void {
    openConfirmModal({
        title: m.desktop_connections_confirm_remove({ v0: environment.name }),
        message:
            m.desktop_connections_clowdy_forgets_this_environment_and_the_host_key_you_trusted_nothing_changes_on_the_server(),
        confirmLabel: m.desktop_connections_remove_machine(),
        destructive: true,
        onConfirm: async () => {
            await bridge.remove(environment.id);
        },
    });
}

/** One saved SSH server inside the unified Remote machines list. */
export function RemoteMachineSshRow({
    bridge,
    environment,
    status,
    isInstalling = false,
    isUpdating = false,
    updateResult,
    isInstallationRunning = false,
}: RemoteMachineSshRowProps) {
    const [running, setRunning] = useState<string>();
    const [updateCheck, setUpdateCheck] = useState<{ version: number; available: boolean }>();
    const [updateError, setUpdateError] = useState<string | Error>('');
    const [checkingUpdate, setCheckingUpdate] = useState(false);
    const [updated, setUpdated] = useState(false);
    const [installChecked, setInstallChecked] = useState(false);
    const [checkingInstall, setCheckingInstall] = useState(false);
    const [checkError, setCheckError] = useState<string | Error>('');
    const [installError, setInstallError] = useState('');
    const [checkAttempt, setCheckAttempt] = useState(0);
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
    const canRetry = status.state === 'failed' && status.failure !== 'host-key-changed';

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

    const connect = () => {
        void call('connect', async () => {
            setInstallChecked(false);
            setCheckError('');
            setInstallError('');
            await bridge.connect(environment.id);
            setCheckAttempt(attempt => attempt + 1);
        });
    };

    const confirmInstallServer = () => {
        openConfirmModal({
            title: m.desktop_connections_install_clowdy_server_on_v0({ v0: environment.name }),
            message: m.desktop_connections_clowdy_will_download_and_install_the_linux_server_package_on_v0_over_ssh({
                v0: environment.host,
            }),
            confirmLabel: m.desktop_connections_install_server(),
            errorIn: 'dialog',
            onConfirm: async () => {
                setInstallError('');
                setRunning('install');
                try {
                    await bridge.install(environment.id);
                } catch (error) {
                    const message = reasonOf(error);
                    setInstallError(message);
                    throw new Error(message);
                } finally {
                    setRunning(undefined);
                }
            },
        });
    };

    const triggerUpdate = () => {
        if (updateCheck?.available) {
            setUpdateCheck(undefined);
            void call('update', async () => {
                await bridge.update(environment.id);
                setUpdated(true);
            });
            return;
        }
        setCheckingUpdate(true);
        setUpdateError('');
        setUpdated(false);
        void bridge
            .checkUpdate(environment.id)
            .then(setUpdateCheck, error => setUpdateError(error instanceof Error ? error : String(error)))
            .finally(() => setCheckingUpdate(false));
    };

    const badge = sshStatusDisplay(status, environment, isInstalling, isUpdating, checkingInstall, installChecked);
    const showNotInstalled = Boolean(needsInstallCheck && !isInstalling && !checkingInstall && installChecked);
    const showFailureRow = Boolean(!isInstalling && !checkingInstall && !showNotInstalled && status.state === 'failed');
    const showUpdateStatus = Boolean(isUpdating || updateError || updateCheck || updated || updateResult);
    const showInstallError = Boolean(showNotInstalled && installError);
    const showInstallingNote = Boolean(isInstalling && status.state !== 'failed');
    const showNotice = Boolean(
        !isInstalling &&
            (status.state === 'needs-trust' ||
                status.state === 'reconnecting' ||
                (status.state === 'connected' && Boolean(status.notice)))
    );
    const showDetails =
        showNotInstalled || showFailureRow || showUpdateStatus || showInstallError || showInstallingNote || showNotice;
    const failureText =
        status.state === 'failed'
            ? (needsInstallCheck && checkError && reasonOf(checkError)) ||
              status.message ||
              failureAdvice(status.failure, environment).title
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
                            <Chip size="xs">SSH</Chip>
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
                            {running === 'connect'
                                ? m.desktop_connections_connecting()
                                : m.desktop_connections_connect()}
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
                                    else if (key === 'remove') removeSshMachine(bridge, environment);
                                }}
                            >
                                {(status.state === 'idle' || canRetry) && (
                                    <MenuItem
                                        id="connect"
                                        text={canRetry ? 'Reconnect' : m.desktop_connections_connect()}
                                        icon={<Plug />}
                                        isDisabled={isInstallationRunning || running === 'connect'}
                                    />
                                )}
                                {live && !waiting && (
                                    <MenuItem
                                        id="disconnect"
                                        text={m.desktop_connections_disconnect()}
                                        icon={<LinkBroken />}
                                        isDisabled={running === 'disconnect'}
                                    />
                                )}
                                {environment.transport !== 'direct' && status.state === 'connected' && !isUpdating && (
                                    <MenuItem
                                        id="update"
                                        text={
                                            updateCheck?.available
                                                ? m.desktop_connections_update_server()
                                                : m.desktop_connections_check_for_server_updates()
                                        }
                                        icon={<Refresh />}
                                        isDisabled={isInstallationRunning || checkingUpdate || running === 'update'}
                                    />
                                )}
                                <MenuItem
                                    id="edit"
                                    text={m.desktop_settings_copy_edit()}
                                    icon={<EditPen />}
                                    isDisabled={live || waiting}
                                />
                                <MenuSeparator />
                                <MenuItem
                                    id="remove"
                                    text={m.common_remove()}
                                    icon={<Trash />}
                                    isDanger
                                    isDisabled={isInstalling || isUpdating}
                                />
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                </div>
            </div>
            {showDetails && (
                <div className={styles.sshDetails}>
                    {showUpdateStatus && (
                        <Text
                            variant="sm"
                            color={updateError || updateResult?.failed ? 'danger' : 'secondary'}
                            role={updateError || updateResult?.failed ? 'alert' : 'status'}
                        >
                            {isUpdating
                                ? m.desktop_connections_updating_server()
                                : (updateError ? reasonOf(updateError) : '') ||
                                  (updated
                                      ? m.desktop_connections_server_updated()
                                      : updateCheck
                                        ? updateCheck.available
                                            ? m.desktop_connections_server_v0_can_be_updated({
                                                  v0: updateCheck.version,
                                              })
                                            : m.desktop_connections_server_v0_is_up_to_date({ v0: updateCheck.version })
                                        : updateResult?.message)}
                        </Text>
                    )}
                    {showNotInstalled && (
                        <div className={styles.sshInstallRow}>
                            <Text variant="sm" color="secondary" className={styles.sshDetailText}>
                                {m.desktop_connections_clowdy_server_is_not_installed_on_v0_yet_install_it_to_run_spaces_and_agents_remotely(
                                    { v0: environment.host }
                                )}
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
                                {isInstalling || running === 'install'
                                    ? 'Installing'
                                    : m.desktop_connections_install_server()}
                            </Button>
                        </div>
                    )}
                    {showInstallError && (
                        <Text variant="sm" color="danger" className={styles.sshDetailText} role="alert">
                            {installError}
                        </Text>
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
                                    onPress={() => setCheckAttempt(attempt => attempt + 1)}
                                >
                                    {checkingInstall ? 'Checking' : m.desktop_connections_check_again()}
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
                                        {running === 'connect' ? m.desktop_connections_connecting() : 'Reconnect'}
                                    </Button>
                                )
                            )}
                        </div>
                    )}
                    {showInstallingNote && (
                        <Text variant="sm" color="secondary" role="status">
                            {m.desktop_connections_installing_server()}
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
