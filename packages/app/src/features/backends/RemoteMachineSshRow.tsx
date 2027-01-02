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
import * as m from '@clowdy/i18n/messages';
import { Business, LinkBroken, More, Plug, Refresh, Settings, Sliders, Trash } from '@clowdy/icons/14';
import { Download } from '@clowdy/icons/16';
import { useEffect, useRef, useState } from 'react';

import { sshDaemonId } from '../../bridge/daemons';
import { useOptionalRootStore } from '../../stores';
import { openEnvironmentDialog } from '../remote/EnvironmentDialog';
import { EnvironmentNotice } from '../remote/EnvironmentNotice';
import { fieldsOf, inputOf, NAME_MAX_LENGTH } from '../remote/environmentFields';
import { reasonOf } from '../remote/remoteActions';
import { remoteEnvironments } from '../remote/remoteStore';
import { addressOf, failureAdvice, type StatusView, sshDistroOf, statusView } from '../remote/remoteView';
import styles from './Backends.module.css';
import { renameMachine, unpairMachine } from './backendActions';
import { backends } from './backendsStore';
import { systemIcon } from './DeviceIcon';
import { DeviceName } from './DeviceName';
import { type DeviceSettingsTarget, openDeviceSettingsDialog } from './DeviceSettingsDialog';
import { openRenameDeviceDialog } from './RenameMachineDialog';
import {
    ServerAutoUpdateMenuSection,
    type ServerAutoUpdateRequest,
    ServerUpdateMenuSection,
    type ServerUpdateRequest,
} from './ServerAutoUpdateMenu';
import { openShareMachineDialog, type ShareMachineAccessProps } from './ShareMachineDialog';
import { leavesOrganizations } from './sharedOrganizations';

import type { BackendMachineView } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { BackendConnection } from '../../bridge/backends';
import type { RemoteBridge, RemoteEnvironment, RemoteStatus } from '../../bridge/remote';

export interface PairedMachineRef {
    connection: BackendConnection;
    machine: BackendMachineView;
}

export interface PairedSshMachine {
    connection: BackendConnection;
    machine: BackendMachineView;
    isOwner: boolean;
    needsCode: boolean;
}

export interface RemoteMachineSshRowProps {
    bridge: RemoteBridge;
    environment: RemoteEnvironment;
    status: RemoteStatus;
    paired?: PairedSshMachine;
    sharedWithLabel?: string;
    organizationAccess?: ShareMachineAccessProps;
    showShareOrganizations?: boolean;
    trailingActions?: ReactNode;
    accountMenuItem?: ReactNode;
    cloudUpdate?: ServerUpdateRequest;
    cloudAutoUpdate?: ServerAutoUpdateRequest;
    cloudAutoUpdateKey?: string;
    unpairTargets?: readonly PairedMachineRef[];
    /** The organizations that lose the device once it is removed. */
    sharedOrganizations?: readonly string[];
    onConfirmClient?: (connection: BackendConnection) => void;
    isInstalling?: boolean;
    isUpdating?: boolean;
    isUninstalling?: boolean;
    isInstallationRunning?: boolean;
}

export function sshDeviceSettings(
    bridge: RemoteBridge,
    environment: RemoteEnvironment,
    paired?: PairedSshMachine,
    access?: ShareMachineAccessProps
): DeviceSettingsTarget {
    const canRename = !paired || (paired.isOwner && !paired.needsCode);
    return {
        daemonId: sshDaemonId(environment.id),
        name: paired?.machine.name ?? environment.name,
        access,
        ...(canRename && {
            rename: {
                maxLength: NAME_MAX_LENGTH,
                save: async name => {
                    if (paired) await renameMachine(backends, paired.connection, paired.machine, name);
                    const current =
                        bridge === remoteEnvironments.bridge
                            ? remoteEnvironments.environments.find(item => item.id === environment.id)
                            : environment;
                    if (!current) throw new Error(m.desktop_connections_couldn_t_read_saved_ssh_machines());
                    await bridge.save({ ...inputOf(fieldsOf(current), current.id), name });
                },
            },
        }),
    };
}

function sshStatusDisplay(
    status: RemoteStatus,
    environment: RemoteEnvironment,
    isInstalling: boolean,
    updating: boolean,
    isUninstalling: boolean,
    checkingUpdate: boolean,
    pairedOnline: boolean
): StatusView & { busy?: boolean } {
    if (isInstalling) return { label: m.desktop_installing(), tone: 'neutral', busy: true };
    if (isUninstalling) return { label: m.desktop_ssh_uninstalling(), tone: 'neutral', busy: true };
    if (updating) return { label: m.desktop_updating(), tone: 'neutral', busy: true };
    if (checkingUpdate) return { label: m.desktop_settings_checking(), tone: 'neutral', busy: true };
    if (status.state === 'connected') return { label: m.desktop_connections_online(), tone: 'success' };
    if (status.state === 'idle') {
        return pairedOnline
            ? { label: m.desktop_connections_online(), tone: 'success' }
            : { label: m.desktop_conversation_offline(), tone: 'neutral' };
    }
    if (status.state === 'connecting')
        return { label: m.desktop_connections_connecting(), tone: 'neutral', busy: true };
    if (status.state === 'reconnecting')
        return { label: m.desktop_connections_reconnecting(), tone: 'warning', busy: true };
    if (environment.transport !== 'direct' && status.state === 'failed' && status.failure === 'no-daemon')
        return { label: m.desktop_connections_connected(), tone: 'success' };
    return statusView(status, environment);
}

function isSshConnected(status: RemoteStatus, environment: RemoteEnvironment): boolean {
    if (environment.transport === 'direct') return false;
    if (status.state === 'connected') return true;
    return status.state === 'failed' && status.failure === 'no-daemon';
}

function RemoveMachineModal({
    bridge,
    environment,
    paired,
    unpairTargets,
    sharedOrganizations = [],
    canUninstall,
    onRemoved,
}: {
    bridge: RemoteBridge;
    environment: RemoteEnvironment;
    paired?: PairedSshMachine;
    sharedWithLabel?: string;
    trailingActions?: ReactNode;
    unpairTargets?: readonly PairedMachineRef[];
    sharedOrganizations?: readonly string[];
    canUninstall: boolean;
    onRemoved: () => void;
}) {
    const [uninstall, setUninstall] = useState(false);
    const [purge, setPurge] = useState(false);
    const displayName = paired?.machine.name ?? environment.name;
    const targets =
        unpairTargets ?? (paired?.isOwner ? [{ connection: paired.connection, machine: paired.machine }] : []);

    const consequences = [
        ...(targets.some(({ machine }) => machine.hasDesktopSession)
            ? [m.desktop_connections_remove_signs_out_app()]
            : []),
        ...leavesOrganizations(sharedOrganizations),
    ];

    const unpairAll = async () => {
        for (const target of targets) {
            await unpairMachine(backends, target.connection, target.machine);
        }
    };

    return (
        <ConfirmModalContent
            title={m.desktop_connections_confirm_remove({ v0: displayName })}
            message={
                <div className={styles.uninstallBody}>
                    <Text variant="sm" color="secondary">
                        {[
                            uninstall
                                ? `${m.desktop_ssh_uninstall_explanation({ host: environment.host })}${consequences.length > 0 ? '.' : ''}`
                                : m.desktop_connections_clowdy_forgets_this_environment_and_the_host_key_you_trusted_nothing_changes_on_the_server(),
                            ...consequences,
                        ].join(' ')}
                    </Text>
                    {canUninstall && (
                        <Checkbox
                            isSelected={uninstall}
                            onChange={selected => {
                                setUninstall(selected);
                                if (!selected) setPurge(false);
                            }}
                        >
                            {m.desktop_ssh_uninstall_from_server()}
                        </Checkbox>
                    )}
                    {canUninstall && uninstall && (
                        <>
                            <Checkbox isSelected={purge} onChange={setPurge}>
                                {m.desktop_ssh_uninstall_delete_data()}
                            </Checkbox>
                            <Text variant="xs" color="secondary">
                                {purge
                                    ? m.desktop_ssh_uninstall_purge_description()
                                    : m.desktop_ssh_uninstall_keep_description()}
                            </Text>
                        </>
                    )}
                </div>
            }
            confirmLabel={m.desktop_connections_remove_machine()}
            destructive
            initialFocus="cancel"
            errorIn="dialog"
            onConfirm={async () => {
                if (!uninstall) {
                    try {
                        await unpairAll();
                        await bridge.remove(environment.id);
                        onRemoved();
                    } catch (error) {
                        throw new Error(reasonOf(error));
                    }
                    return;
                }
                const progress = toast.progress({
                    title: m.desktop_ssh_uninstalling_server(),
                    icon: Trash,
                    initialValue: null,
                });
                try {
                    await bridge.uninstall(environment.id, purge);
                    await unpairAll();
                    await bridge.remove(environment.id);
                    toast.success({ message: 'Server uninstalled' });
                    onRemoved();
                } catch (error) {
                    throw new Error(reasonOf(error));
                } finally {
                    progress.close();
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
    paired,
    sharedWithLabel,
    organizationAccess,
    showShareOrganizations,
    trailingActions,
    accountMenuItem,
    cloudAutoUpdate,
    cloudUpdate,
    cloudAutoUpdateKey,
    unpairTargets,
    sharedOrganizations,
    onConfirmClient,
    isInstalling = false,
    isUpdating = false,
    isUninstalling = false,
    isInstallationRunning = false,
}: RemoteMachineSshRowProps) {
    const root = useOptionalRootStore();
    const [running, setRunning] = useState<string>();
    const installing = isInstalling || running === 'install';
    const useSharedCache = bridge === remoteEnvironments.bridge;
    const cachedUpdate = useSharedCache ? remoteEnvironments.updateCheckOf(environment.id) : undefined;
    const [updateCheck, setUpdateCheck] = useState<{ version: number; available: boolean } | undefined>(
        cachedUpdate && 'available' in cachedUpdate ? cachedUpdate : undefined
    );
    const [checkingUpdate, setCheckingUpdate] = useState(false);
    const cachedCheck = useSharedCache ? remoteEnvironments.installCheckOf(environment.id) : undefined;
    const [installChecked, setInstallChecked] = useState(cachedCheck === 'not-installed');
    const [checkingInstall, setCheckingInstall] = useState(false);
    const [checkError, setCheckError] = useState<string | Error>(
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
    const managedUpdate =
        status.state === 'connected' && bridge.checkServerUpdate && bridge.applyServerUpdate
            ? {
                  check: (statusOnly?: boolean) => bridge.checkServerUpdate!(environment.id, statusOnly),
                  apply: (version: number) => bridge.applyServerUpdate!(environment.id, version),
              }
            : cloudUpdate;
    const needsUpdateCheck = !managedUpdate && environment.transport !== 'direct' && status.state === 'connected';
    const canUninstall =
        !installing &&
        !isUpdating &&
        environment.transport !== 'direct' &&
        (status.state === 'connected' ||
            (status.state === 'failed' &&
                (status.failure === 'protocol-mismatch' || (status.failure === 'no-daemon' && !installChecked))));
    const canRetry = status.state === 'failed' && status.failure !== 'host-key-changed';

    const updating = isUpdating || running === 'update';
    const editBlocked = isUninstalling
        ? m.desktop_ssh_uninstalling()
        : updating
          ? m.desktop_updating()
          : installing
            ? m.desktop_installing()
            : undefined;

    useEffect(() => {
        if (!needsUpdateCheck) {
            if (updating) return;
            updateCheckedKeyRef.current = undefined;
            setUpdateCheck(undefined);
            return;
        }
        if (updating || isUninstalling || updateCheckedKeyRef.current === environment.id) return;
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
    }, [environment.id, needsUpdateCheck, updating, isUninstalling]);

    useEffect(() => {
        if (!needsInstallCheck) {
            checkedKeyRef.current = undefined;
            return;
        }
        const key = `${environment.id}:${checkAttempt}`;
        if (installing || checkedKeyRef.current === key) return;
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
                    if (current) setCheckError(error instanceof Error ? error : message);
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
    }, [environment.id, needsInstallCheck, installing, checkAttempt]);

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

    const settings = sshDeviceSettings(bridge, environment, paired, organizationAccess);
    const displayName = settings.name;
    const rename =
        settings.rename && (() => openRenameDeviceDialog(displayName, settings.rename!.save, NAME_MAX_LENGTH));
    const confirmInstallServer = () => {
        openConfirmModal({
            title: m.desktop_connections_install_clowdy_server_on_v0({ v0: displayName }),
            message: m.desktop_connections_clowdy_will_download_and_install_the_linux_server_package_on_v0_over_ssh({
                v0: environment.host,
            }),
            confirmLabel: m.desktop_connections_install_server(),
            onConfirm: () => {
                void call('install', async () => {
                    const progress = toast.progress({
                        title: m.desktop_connections_installing_server(),
                        icon: Download,
                        initialValue: null,
                    });
                    try {
                        await bridge.install(environment.id);
                        toast.success({ message: m.desktop_connections_server_installed() });
                    } finally {
                        progress.close();
                    }
                });
            },
        });
    };

    const triggerUpdate = () => {
        if (updateCheck?.available) {
            void call('update', async () => {
                const progress = toast.progress({
                    title: m.desktop_connections_updating_server(),
                    icon: Refresh,
                    initialValue: null,
                });
                try {
                    await bridge.update(environment.id);
                    if (useSharedCache) remoteEnvironments.setUpdateCheck(environment.id, undefined);
                    setUpdateCheck(undefined);
                    toast.info({ message: m.desktop_connections_updating_server() });
                } finally {
                    progress.close();
                }
            });
            return;
        }
        if (useSharedCache) remoteEnvironments.setUpdateCheck(environment.id, undefined);
        setUpdateCheck(undefined);
        setCheckingUpdate(true);
        const progress = toast.progress({
            title: m.desktop_connections_check_for_server_updates(),
            icon: Refresh,
            initialValue: null,
        });
        void bridge
            .checkUpdate(environment.id)
            .then(
                result => {
                    if (useSharedCache) remoteEnvironments.setUpdateCheck(environment.id, result);
                    setUpdateCheck(result);
                    if (!result.available) {
                        toast.success({
                            message: m.desktop_connections_server_v0_is_up_to_date({ v0: result.version }),
                        });
                    }
                },
                error => {
                    toast.error({ message: reasonOf(error) });
                }
            )
            .finally(() => {
                progress.close();
                setCheckingUpdate(false);
            });
    };

    const confirmRemoveMachine = () => {
        Modal.create({
            shadow: true,
            width: 380,
            clickOut: true,
            closeOnEscape: true,
            closeButton: false,
            role: 'alertdialog',
            zIndex: Z_INDEX.confirm,
            component: (
                <RemoveMachineModal
                    bridge={bridge}
                    environment={environment}
                    paired={paired}
                    unpairTargets={unpairTargets}
                    sharedOrganizations={sharedOrganizations}
                    canUninstall={canUninstall}
                    onRemoved={() => {
                        if (useSharedCache) {
                            remoteEnvironments.setInstallCheck(environment.id, undefined);
                            remoteEnvironments.setUpdateCheck(environment.id, undefined);
                        }
                    }}
                />
            ),
        });
    };

    const badge = sshStatusDisplay(
        status,
        environment,
        installing,
        updating,
        isUninstalling,
        checkingUpdate,
        Boolean(paired?.machine.online)
    );
    const sshConnected = isSshConnected(status, environment);
    const address = { v0: addressOf(environment) };
    const viaCloud = paired && !paired.needsCode;
    const route = viaCloud
        ? sshConnected && paired.machine.online
            ? m.desktop_connections_connected_with_cloud_and_ssh_v0(address)
            : m.desktop_connections_cloud_and_ssh_v0(address)
        : sshConnected
          ? m.desktop_connections_connected_with_ssh_v0(address)
          : m.desktop_connections_ssh_address_v0(address);
    const subtitle = [route, sharedWithLabel, paired?.needsCode ? m.web_confirm_this_client() : undefined]
        .filter(Boolean)
        .join(', ');
    const showNotInstalled = Boolean(
        needsInstallCheck && !installing && !isUninstalling && !checkingInstall && installChecked
    );
    const showFailureRow = Boolean(
        !installing && !isUninstalling && !checkingInstall && !showNotInstalled && status.state === 'failed'
    );
    const showUpdateAvailable = Boolean(
        !managedUpdate && status.state === 'connected' && !updating && !isUninstalling && updateCheck?.available
    );
    const showNotice = Boolean(
        !installing && !isUninstalling && (status.state === 'needs-trust' || status.state === 'reconnecting')
    );
    const showDetails = showNotInstalled || showFailureRow || showUpdateAvailable || showNotice;
    const failureText =
        status.state === 'failed'
            ? (needsInstallCheck && checkError && reasonOf(checkError)) ||
              status.message ||
              failureAdvice(status.failure, environment).title
            : '';

    const RowIcon = systemIcon({
        platform: paired?.machine.platform,
        distro: sshDistroOf(environment, status) ?? paired?.machine.capabilities?.distro,
    });
    const sshAutoUpdate =
        environment.transport !== 'direct' &&
        status.state === 'connected' &&
        typeof bridge.serverAutoUpdate === 'function';
    const autoUpdate = sshAutoUpdate
        ? (enabled?: boolean) => bridge.serverAutoUpdate(environment.id, enabled)
        : cloudAutoUpdate;
    const showLegacyUpdate =
        !managedUpdate && environment.transport !== 'direct' && status.state === 'connected' && !isUpdating;
    const showAutoUpdate = Boolean(autoUpdate && !isInstalling && !isUpdating && !isUninstalling);
    const hasTopMenuActions = Boolean(
        status.state === 'idle' || canRetry || (live && !waiting) || showLegacyUpdate || managedUpdate || showAutoUpdate
    );

    return (
        <SettingsLayout.Card
            divided
            className={styles.sshItem}
            aria-label={displayName}
            data-settings-search-id={
                paired ? `machines.machine.${paired.machine.id}` : `machines.ssh.${environment.id}`
            }
        >
            <div className={styles.pairedRow}>
                <div className={styles.pairedDevice}>
                    <div className={styles.pairedBadge} aria-hidden>
                        <RowIcon size={16} />
                    </div>
                    <div className={styles.pairedIdentity}>
                        <DeviceName name={displayName} onRename={rename} />
                        <Text variant="xs" color="secondary" truncate>
                            {subtitle}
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
                    {trailingActions}
                    {paired?.needsCode && onConfirmClient && (
                        <Button
                            variant="bordered"
                            color="secondary"
                            size="sm"
                            onPress={() => onConfirmClient(paired.connection)}
                        >
                            {m.web_enter_confirmation_code()}
                        </Button>
                    )}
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
                            aria-label={`${displayName} actions`}
                        >
                            <More size={14} aria-hidden />
                        </Button>
                        <Popover placement="bottom end">
                            <Menu
                                aria-label={`${displayName} actions`}
                                size="md"
                                selectionAppearance="control"
                                onAction={key => {
                                    if (key === 'connect') connect();
                                    else if (key === 'disconnect') {
                                        void call('disconnect', () => bridge.disconnect(environment.id));
                                    } else if (key === 'update') triggerUpdate();
                                    else if (key === 'auto-update' || key === 'use-on-account') return;
                                    else if (key === 'settings') openDeviceSettingsDialog(root, settings);
                                    else if (key === 'organizations' && organizationAccess && showShareOrganizations)
                                        openShareMachineDialog(organizationAccess);
                                    else if (key === 'edit') {
                                        openEnvironmentDialog({
                                            bridge,
                                            environment,
                                            ...(paired?.isOwner &&
                                                !paired.needsCode && {
                                                    onSaved: async saved => {
                                                        if (
                                                            saved.name !== paired.machine.name &&
                                                            paired.connection.backendId &&
                                                            saved.remoteMachineIds?.[paired.connection.backendId] ===
                                                                paired.machine.id
                                                        ) {
                                                            await renameMachine(
                                                                backends,
                                                                paired.connection,
                                                                paired.machine,
                                                                saved.name
                                                            );
                                                        }
                                                    },
                                                }),
                                        });
                                    } else if (key === 'remove') confirmRemoveMachine();
                                }}
                            >
                                {(status.state === 'idle' || canRetry) && (
                                    <MenuItem
                                        id="connect"
                                        text={
                                            canRetry
                                                ? m.desktop_connections_reconnect()
                                                : m.desktop_connections_connect()
                                        }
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
                                {showLegacyUpdate && (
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
                                {managedUpdate && (
                                    <ServerUpdateMenuSection
                                        targetKey={`device:${environment.id}:${status.state}`}
                                        request={managedUpdate}
                                    />
                                )}
                                {showAutoUpdate && autoUpdate && (
                                    <ServerAutoUpdateMenuSection
                                        targetKey={
                                            sshAutoUpdate
                                                ? `ssh:${environment.id}`
                                                : `cloud:${cloudAutoUpdateKey ?? paired?.machine.id ?? environment.id}`
                                        }
                                        request={autoUpdate}
                                    />
                                )}
                                {hasTopMenuActions && accountMenuItem && <MenuSeparator />}
                                {accountMenuItem}
                                <MenuItem
                                    id="settings"
                                    text={m.desktop_settings_device_section()}
                                    icon={<Settings />}
                                />
                                {organizationAccess && showShareOrganizations && (
                                    <MenuItem
                                        id="organizations"
                                        text={m.device_sharing_menu_entry()}
                                        icon={<Business />}
                                    />
                                )}
                                <MenuItem
                                    id="edit"
                                    text={m.desktop_connections_edit_ssh_connection()}
                                    icon={<Sliders />}
                                    title={editBlocked}
                                    isDisabled={Boolean(editBlocked)}
                                />
                                <MenuSeparator />
                                <MenuItem
                                    id="remove"
                                    text={m.common_remove()}
                                    icon={<Trash />}
                                    isDanger
                                    isDisabled={isUninstalling}
                                />
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                </div>
            </div>
            {showDetails && (
                <div className={styles.sshDetails}>
                    {showUpdateAvailable && (
                        <div className={styles.sshInstallRow}>
                            <Text variant="sm" color="secondary" className={styles.sshDetailText}>
                                {m.desktop_settings_ssh_update_available()}
                            </Text>
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                isDisabled={isInstallationRunning}
                                onPress={triggerUpdate}
                            >
                                {m.desktop_connections_update_server()}
                            </Button>
                        </div>
                    )}
                    {showNotInstalled && (
                        <div className={styles.sshInstallRow}>
                            <Text variant="sm" color="secondary" className={styles.sshDetailText}>
                                {m.desktop_ssh_install_to_run_remotely()}
                            </Text>
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                isDisabled={isInstallationRunning || running !== undefined}
                                onPress={confirmInstallServer}
                            >
                                {m.desktop_connections_install_server()}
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
                                        isDisabled={installing}
                                        onPress={connect}
                                    >
                                        {running === 'connect' ? m.desktop_connections_connecting() : 'Reconnect'}
                                    </Button>
                                )
                            )}
                        </div>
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
