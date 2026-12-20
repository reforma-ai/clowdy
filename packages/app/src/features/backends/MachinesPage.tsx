import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Menu, MenuItem, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import {
    Cloud,
    Desktop,
    EditPen,
    Laptop,
    More,
    Mug,
    Plug,
    Plus,
    Refresh,
    Sliders,
    TerminalSquare,
    Trash,
} from '@clowdy/icons/14';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect, useId, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../bridge/backends';
import { useOptionalRootStore } from '../../stores';
import { reasonOf } from '../remote/remoteActions';
import { remoteEnvironments } from '../remote/remoteStore';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import { formatAgo } from '../tasks/taskView';
import styles from './Backends.module.css';
import { CloudSection } from './BackendsPage';
import {
    createControllerPairing,
    disableRemoteControl,
    enableRemoteControl,
    revokeControllerDevice,
    unpairMachine,
} from './backendActions';
import { backends } from './backendsStore';
import { isConnected, isThisComputer, localPlatform, machineDescription, platformLabel } from './backendsView';
import { openMachineSharingDialog } from './MachineSharingDialog';
import { type ConnectTab, openConnectMachineDialog, openRemoteControlDialog } from './RemoteControlDialogs';
import { RemoteMachineSshRow } from './RemoteMachineSshRow';
import { openRenameMachineDialog } from './RenameMachineDialog';

import type { BackendMachineController, BackendMachineView, SleepMode } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { ComputerInfo } from '../../bridge/bridge';

const PLATFORM_ICONS = { darwin: Apple, linux: OsLinux, windows: OsWindows };
const POLL_MS = 10_000;

function findMachineOn(connection: BackendConnection | undefined): BackendMachineView | undefined {
    if (!connection || !isConnected(connection)) return undefined;
    const machines = backends.directories.get(connection.id)?.machines ?? [];
    return machines.find(machine => isThisComputer(machine, connection.backendId, backends.worker.memberships));
}

function findFallbackLocalMachine(): BackendMachineView | undefined {
    const ordered = [
        ...backends.connected.filter(connection => connection.kind === 'local'),
        ...backends.connected.filter(connection => connection.kind !== 'local'),
    ];
    for (const connection of ordered) {
        const match = findMachineOn(connection);
        if (match) return match;
    }
    return undefined;
}

function controllerDetails(controller: BackendMachineController): string {
    return `${platformLabel(controller.platform)}, ${controller.userName}`;
}

function splitModel(model: string | undefined): { title?: string; detail?: string } {
    if (!model) return {};
    const trimmed = model.trim();
    const match = /^(.+?)\s*\(([^)]+)\)$/.exec(trimmed);
    if (!match) return { title: trimmed };
    const detail = match[2]?.split(',')[0]?.trim();
    return { title: match[1]?.trim(), ...(detail && { detail }) };
}

function machineSubtitle(
    osSummary: string,
    computerInfo: ComputerInfo | undefined,
    modelDetail: string | undefined
): string {
    if (!computerInfo) return m.desktop_connections_your_current_device_v0({ v0: osSummary });
    const parts: string[] = [];
    if (modelDetail) parts.push(modelDetail);
    if (computerInfo.memory) parts.push(computerInfo.memory);
    if (computerInfo.chip) parts.push(computerInfo.chip.replace(/^Apple\s+/i, ''));
    parts.push(computerInfo.osVersion ?? osSummary);
    return parts.join(', ');
}

/**
 * Settings > Connections: shows this computer, lets you attach other devices to control it through Clowdy Cloud,
 * and lists every approved device that can control it.
 */
export const MachinesPage = observer(function MachinesPage() {
    const root = useOptionalRootStore();
    const connectOptionsId = useId();
    const [openingPairing, setOpeningPairing] = useState(false);
    const [togglingRemote, setTogglingRemote] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [computerInfo, setComputerInfo] = useState<ComputerInfo>();
    const [sleepMode, setSleepMode] = useState<SleepMode>();
    const [savingSleep, setSavingSleep] = useState(false);

    useEffect(() => {
        if (!root?.transport || root.cloudOnly) return;
        let active = true;
        void root.transport
            .getPowerSettings()
            .then(settings => {
                if (active) setSleepMode(settings.sleepMode);
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, [root]);

    useEffect(() => {
        let active = true;
        void window.desktop
            ?.computerInfo?.()
            .then(info => {
                if (active) setComputerInfo(info);
            })
            .catch(() => undefined);
        return () => {
            active = false;
        };
    }, []);

    useEffect(() => {
        if (!backends.bridge) return;
        const tick = () => {
            if (document.visibilityState !== 'hidden') void backends.refresh();
        };
        const onVisibility = () => {
            if (document.visibilityState === 'visible') tick();
        };
        tick();
        const timer = setInterval(tick, POLL_MS);
        document.addEventListener('visibilitychange', onVisibility);
        return () => {
            clearInterval(timer);
            document.removeEventListener('visibilitychange', onVisibility);
        };
    }, []);

    const cloud = backends.activeRemote;
    const cloudMachine = findMachineOn(cloud);
    const machine = cloudMachine ?? findFallbackLocalMachine();
    const computerTitle = thisComputerName();
    const computerPhrase = thisComputerInSentence();
    const name = machine?.name ?? computerTitle;
    const platform = machine?.platform ?? localPlatform();
    const PlatformIcon = PLATFORM_ICONS[platform];
    const osSummary = machine?.arch ? `${platformLabel(platform)} (${machine.arch})` : platformLabel(platform);
    const { title: modelTitle, detail: modelDetail } = splitModel(computerInfo?.model);
    const headline = modelTitle ?? name;
    const subtitle = machineSubtitle(osSummary, computerInfo, modelDetail);
    const remoteControlOn = Boolean(cloud && isConnected(cloud) && cloudMachine?.controllerRequired);
    const controllers = cloudMachine?.controllers ?? [];
    const remoteConnections = [
        ...(cloud && isConnected(cloud) ? [cloud] : []),
        ...backends.connected.filter(c => c.kind !== 'local' && c.id !== CLOUD_BACKEND_CONNECTION_ID),
    ];
    const remoteMachines: Array<{ connection: BackendConnection; machine: BackendMachineView; teamName?: string }> = [];
    const seenMachineIds = new Set<string>();
    for (const connection of remoteConnections) {
        const directory = backends.directories.get(connection.id);
        for (const item of directory?.machines ?? []) {
            if (isThisComputer(item, connection.backendId, backends.worker.memberships)) continue;
            if (seenMachineIds.has(item.id)) continue;
            seenMachineIds.add(item.id);
            const teamName = item.teamId ? directory?.teams.find(t => t.id === item.teamId)?.name : undefined;
            remoteMachines.push({ connection, machine: item, teamName });
        }
    }
    const sshBridge = remoteEnvironments.bridge;
    const sshState = remoteEnvironments.state;
    const sshEnvironments = remoteEnvironments.environments;
    const hasPairing = Boolean(backends.bridge && cloud);
    const hasSsh = Boolean(sshBridge);
    const hasMachines = remoteMachines.length > 0 || sshEnvironments.length > 0;

    const connectOtherMachine = (initialTab?: ConnectTab) => {
        openConnectMachineDialog({
            store: backends,
            sshBridge,
            initialTab,
            onConnected: (targetMachine, connection) => {
                if (targetMachine.online && root?.openEnrolledDaemon) {
                    void root
                        .openEnrolledDaemon({
                            connectionId: connection.id,
                            machineId: targetMachine.id,
                            ...(connection.backendId && { backendId: connection.backendId }),
                        })
                        .catch(() => undefined);
                }
            },
        });
    };

    const openPairingCode = async () => {
        if (!cloud || !cloudMachine || openingPairing || togglingRemote) return;
        setOpeningPairing(true);
        try {
            const pairing = await createControllerPairing(backends, cloud, cloudMachine.id);
            openRemoteControlDialog({ store: backends, initialPairing: { machineId: cloudMachine.id, pairing } });
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setOpeningPairing(false);
        }
    };

    const refreshDevices = async () => {
        if (!backends.bridge || refreshing) return;
        setRefreshing(true);
        try {
            await backends.refresh();
        } finally {
            setRefreshing(false);
        }
    };

    const confirmTurnOffRemoteControl = async () => {
        if (!cloud || !cloudMachine || togglingRemote) return;
        if (controllers.length === 0) {
            setTogglingRemote(true);
            try {
                await disableRemoteControl(backends, cloud, cloudMachine);
            } catch (error) {
                toast.error({ message: reasonOf(error) });
            } finally {
                setTogglingRemote(false);
            }
            return;
        }
        openConfirmModal({
            title: m.desktop_connections_turn_off_remote_connections_to_v0({ v0: computerPhrase }),
            message: m.desktop_connections_connected_devices_will_lose_remote_access_to_v0_immediately({
                v0: computerPhrase,
            }),
            confirmLabel: m.desktop_connections_turn_off(),
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                await disableRemoteControl(backends, cloud, cloudMachine);
            },
        });
    };

    const onToggleRemoteControl = async (next: boolean) => {
        if (!next) {
            void confirmTurnOffRemoteControl();
            return;
        }
        if (!cloud || !isConnected(cloud)) {
            openRemoteControlDialog({ store: backends });
            return;
        }
        if (togglingRemote || openingPairing) return;
        setTogglingRemote(true);
        try {
            const enabled = await enableRemoteControl(backends, cloud);
            openRemoteControlDialog({ store: backends, initialPairing: enabled });
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setTogglingRemote(false);
        }
    };

    const confirmRevokeController = (controller: BackendMachineController) => {
        if (!cloud || !cloudMachine) return;
        openConfirmModal({
            title: m.desktop_connections_confirm_remove({ v0: controller.name }),
            message: m.desktop_connections__v0_will_no_longer_be_able_to_control_v1({
                v0: controller.name,
                v1: computerPhrase,
            }),
            confirmLabel: m.common_remove(),
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                await revokeControllerDevice(backends, cloud, cloudMachine.id, controller.id);
            },
        });
    };

    const confirmRemoveMachine = (connection: BackendConnection, item: BackendMachineView) => {
        openConfirmModal({
            title: m.desktop_connections_confirm_remove({ v0: item.name }),
            message:
                m.desktop_connections_the_machine_loses_its_access_to_this_backend_and_its_runs_are_stopped_its_data_stays_on_the_backend(),
            confirmLabel: m.desktop_connections_remove_machine(),
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                await unpairMachine(backends, connection, item);
            },
        });
    };

    const onToggleKeepAwake = async (next: boolean) => {
        if (!root?.transport || savingSleep) return;
        setSavingSleep(true);
        try {
            const updated = await root.transport.setSleepMode(next ? 'always' : 'while-working');
            setSleepMode(updated.sleepMode);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setSavingSleep(false);
        }
    };

    const connectSshMachine = () => connectOtherMachine('ssh');

    return (
        <SettingsLayout.Page description={m.desktop_machine_page_description()}>
            <CloudSection />
            {!root?.cloudOnly && (
                <SettingsLayout.Section title={m.desktop_connections_this_device()}>
                    <SettingsLayout.Card as="section" divided={false} aria-label={name}>
                        <SettingsLayout.Block className={styles.deviceCard}>
                            <div className={styles.computerHeader}>
                                <div className={styles.pairedBadge} aria-hidden>
                                    <PlatformIcon size={16} />
                                </div>
                                <div className={styles.computerIdentity}>
                                    <Text variant="heading-4" truncate>
                                        {headline}
                                    </Text>
                                    <Text variant="xs" color="secondary">
                                        {subtitle}
                                    </Text>
                                </div>
                            </div>
                            {backends.bridge && cloud && (
                                <>
                                    <SettingsLayout.Card divided>
                                        <SettingsLayout.Row
                                            icon={<Plug size={16} />}
                                            title={m.desktop_connections_remote_access()}
                                            description={m.desktop_connections_allow_other_devices_to_control_v0({
                                                v0: computerPhrase,
                                            })}
                                        >
                                            <Switch
                                                size="sm"
                                                isDisabled={openingPairing}
                                                isPending={togglingRemote}
                                                isSelected={remoteControlOn}
                                                onChange={next => void onToggleRemoteControl(next)}
                                            />
                                        </SettingsLayout.Row>
                                        {remoteControlOn && (
                                            <SettingsLayout.Row
                                                icon={<Mug size={16} />}
                                                title={m.desktop_connections_keep_v0_awake({ v0: computerPhrase })}
                                                description={m.desktop_connections_prevent_idle_sleep_while_remote_access_is_enabled()}
                                            >
                                                <Switch
                                                    size="sm"
                                                    isDisabled={
                                                        !root?.transport || sleepMode === undefined || savingSleep
                                                    }
                                                    isSelected={sleepMode === 'always'}
                                                    onChange={next => void onToggleKeepAwake(next)}
                                                />
                                            </SettingsLayout.Row>
                                        )}
                                        {cloudMachine &&
                                            isConnected(cloud) &&
                                            Boolean(cloud.user && cloudMachine.ownerUserId === cloud.user.id) && (
                                                <SettingsLayout.Row
                                                    icon={<Sliders size={16} />}
                                                    title={m.desktop_connections_scoped_sharing()}
                                                    description={m.desktop_connections_organization_and_space_sharing_allows_scoped_work_and_does_not_grant_full_workspace_access()}
                                                >
                                                    <Button
                                                        variant="bordered"
                                                        size="sm"
                                                        onPress={() =>
                                                            openMachineSharingDialog(
                                                                backends,
                                                                cloud,
                                                                cloudMachine,
                                                                true
                                                            )
                                                        }
                                                    >
                                                        {m.desktop_settings_delegation_configure()}
                                                    </Button>
                                                </SettingsLayout.Row>
                                            )}
                                    </SettingsLayout.Card>

                                    {remoteControlOn &&
                                        (controllers.length === 0 ? (
                                            <SettingsLayout.Card divided={false} className={styles.pairEmptyCard}>
                                                <Laptop size={20} className={styles.pairEmptyIcon} aria-hidden />
                                                <Text variant="md" weight="medium">
                                                    {m.desktop_machine_devices_can_control({
                                                        computer: computerPhrase,
                                                    })}
                                                </Text>
                                                <Text variant="xs" color="secondary">
                                                    {m.desktop_machine_use_pairing_code()}
                                                </Text>
                                                <Button
                                                    variant="ghost"
                                                    color="secondary"
                                                    size="sm"
                                                    className={styles.pairEmptyAction}
                                                    isPending={openingPairing}
                                                    onPress={() => void openPairingCode()}
                                                >
                                                    {m.desktop_machine_get_pairing_code()}
                                                </Button>
                                            </SettingsLayout.Card>
                                        ) : (
                                            <div className={styles.pairedSection}>
                                                <div className={styles.pairedHeader}>
                                                    <div className={styles.pairedTitle}>
                                                        <Text variant="heading-5">
                                                            {m.desktop_connections_paired_devices()}
                                                        </Text>
                                                        <Text variant="sm" color="secondary">
                                                            {controllers.length}
                                                        </Text>
                                                    </div>
                                                    <div className={styles.devicesActions}>
                                                        <Button
                                                            variant="filling"
                                                            color="secondary"
                                                            size="xs"
                                                            iconOnly
                                                            aria-label={m.desktop_connections_refresh_devices()}
                                                            isPending={refreshing}
                                                            onPress={() => void refreshDevices()}
                                                        >
                                                            <Refresh size={14} aria-hidden />
                                                        </Button>
                                                        <Button
                                                            variant="filling"
                                                            color="secondary"
                                                            size="sm"
                                                            isPending={openingPairing}
                                                            onPress={() => void openPairingCode()}
                                                        >
                                                            <Plus size={14} aria-hidden />
                                                            {m.desktop_connections_pair_device()}
                                                        </Button>
                                                    </div>
                                                </div>
                                                <SettingsLayout.Card as="ul" divided>
                                                    {controllers.map(controller => {
                                                        const ControllerIcon = PLATFORM_ICONS[controller.platform];
                                                        return (
                                                            <li key={controller.id} className={styles.pairedRow}>
                                                                <div className={styles.pairedDevice}>
                                                                    <div className={styles.pairedBadge} aria-hidden>
                                                                        <ControllerIcon size={16} />
                                                                    </div>
                                                                    <div className={styles.pairedIdentity}>
                                                                        <Text variant="sm" weight="medium" truncate>
                                                                            {controller.name}
                                                                        </Text>
                                                                        <Text variant="xs" color="secondary" truncate>
                                                                            {controllerDetails(controller)}
                                                                        </Text>
                                                                    </div>
                                                                </div>
                                                                <div className={styles.pairedMeta}>
                                                                    {controller.lastSeenAt !== null && (
                                                                        <Text variant="xs" color="secondary">
                                                                            {m.desktop_connections_last_seen_v0({
                                                                                v0: formatAgo(
                                                                                    controller.lastSeenAt,
                                                                                    backends.now
                                                                                ),
                                                                            })}
                                                                        </Text>
                                                                    )}
                                                                    <Button
                                                                        variant="bordered"
                                                                        color="secondary"
                                                                        size="sm"
                                                                        onPress={() =>
                                                                            confirmRevokeController(controller)
                                                                        }
                                                                    >
                                                                        {m.desktop_connections_revoke_access()}
                                                                    </Button>
                                                                </div>
                                                            </li>
                                                        );
                                                    })}
                                                </SettingsLayout.Card>
                                            </div>
                                        ))}
                                </>
                            )}
                        </SettingsLayout.Block>
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            {(hasPairing || hasSsh) && (
                <SettingsLayout.Section
                    title={m.desktop_connections_remote_machines()}
                    description={m.desktop_connections_connect_to_another_computer_or_server_remotely()}
                >
                    {remoteEnvironments.readFailed && sshEnvironments.length === 0 && (
                        <Text variant="xs" color="danger" role="alert">
                            {m.desktop_connections_couldn_t_read_saved_ssh_machines()}
                        </Text>
                    )}
                    {!hasMachines ? (
                        <SettingsLayout.Card divided={false} className={styles.remoteEmptyCard}>
                            <div className={styles.remoteEmptyHeader}>
                                <Desktop size={20} className={styles.pairEmptyIcon} aria-hidden />
                                <Text variant="md" weight="medium">
                                    {m.desktop_connections_connect_to_a_machine()}
                                </Text>
                                <Text variant="xs" color="secondary">
                                    {m.desktop_connections_run_agents_on_another_computer_or_server()}
                                </Text>
                            </div>
                            <div className={styles.connectOptions}>
                                {hasPairing && (
                                    <Button
                                        variant="bordered"
                                        color="secondary"
                                        size="unset"
                                        fullWidth
                                        aria-label={m.desktop_connections_clowdy_cloud()}
                                        aria-describedby={`${connectOptionsId}-cloud-platforms ${connectOptionsId}-cloud-desc`}
                                        className={styles.connectOptionCard}
                                        contentClassName={styles.connectOptionContent}
                                        onPress={() => connectOtherMachine('desktop')}
                                    >
                                        <span className={styles.connectOptionIcon} aria-hidden>
                                            <Cloud size={16} />
                                        </span>
                                        <span className={styles.connectOptionBody}>
                                            <span className={styles.connectOptionHeader}>
                                                <Text variant="sm" weight="medium">
                                                    {m.desktop_connections_clowdy_cloud()}
                                                </Text>
                                                <span
                                                    className={styles.connectOptionPlatforms}
                                                    data-platforms="all"
                                                    aria-hidden="true"
                                                >
                                                    <Apple size={13} aria-hidden />
                                                    <OsWindows size={13} aria-hidden />
                                                    <OsLinux size={13} aria-hidden />
                                                </span>
                                            </span>
                                            <span
                                                id={`${connectOptionsId}-cloud-platforms`}
                                                className={styles.visuallyHidden}
                                            >
                                                {m.desktop_connections_supported_on_macos_windows_and_linux()}
                                            </span>
                                            <Text id={`${connectOptionsId}-cloud-desc`} variant="xs" color="secondary">
                                                {m.desktop_connections_available_from_all_your_devices_through_cloud()}
                                            </Text>
                                        </span>
                                    </Button>
                                )}
                                {hasSsh && (
                                    <Button
                                        variant="bordered"
                                        color="secondary"
                                        size="unset"
                                        fullWidth
                                        aria-label="SSH"
                                        aria-describedby={`${connectOptionsId}-ssh-platforms ${connectOptionsId}-ssh-desc`}
                                        className={styles.connectOptionCard}
                                        contentClassName={styles.connectOptionContent}
                                        onPress={connectSshMachine}
                                    >
                                        <span className={styles.connectOptionIcon} aria-hidden>
                                            <TerminalSquare size={16} />
                                        </span>
                                        <span className={styles.connectOptionBody}>
                                            <span className={styles.connectOptionHeader}>
                                                <Text variant="sm" weight="medium">
                                                    SSH
                                                </Text>
                                                <span
                                                    className={styles.connectOptionPlatforms}
                                                    data-platforms="linux"
                                                    aria-hidden="true"
                                                >
                                                    <OsLinux size={13} aria-hidden />
                                                </span>
                                            </span>
                                            <span
                                                id={`${connectOptionsId}-ssh-platforms`}
                                                className={styles.visuallyHidden}
                                            >
                                                {m.desktop_connections_supported_on_linux_only()}
                                            </span>
                                            <Text id={`${connectOptionsId}-ssh-desc`} variant="xs" color="secondary">
                                                {m.desktop_connections_faster_direct_connection_only_from_devices_with_keys_and_host_access()}
                                            </Text>
                                        </span>
                                    </Button>
                                )}
                            </div>
                        </SettingsLayout.Card>
                    ) : (
                        <ul className={styles.machinesList}>
                            {remoteMachines.map(({ connection, machine: item, teamName }) => {
                                const ItemIcon = PLATFORM_ICONS[item.platform];
                                const access = item.workspace?.access;
                                const canControl = access === 'owner' || access === 'granted';
                                const isOwner = Boolean(connection.user && item.ownerUserId === connection.user.id);
                                const needsCode = Boolean(item.controllerRequired && !canControl);
                                const details = [
                                    machineDescription(item, backends.now),
                                    teamName,
                                    needsCode ? m.desktop_connections_pairing_code_required() : undefined,
                                ]
                                    .filter(Boolean)
                                    .join(', ');

                                return (
                                    <SettingsLayout.Card
                                        key={`${connection.id}:${item.id}`}
                                        as="li"
                                        divided={false}
                                        className={styles.pairedRow}
                                        aria-label={item.name}
                                    >
                                        <div className={styles.pairedDevice}>
                                            <div className={styles.pairedBadge} aria-hidden>
                                                <ItemIcon size={16} />
                                            </div>
                                            <div className={styles.pairedIdentity}>
                                                <div className={styles.pairedNameRow}>
                                                    <Text variant="sm" weight="medium" truncate>
                                                        {item.name}
                                                    </Text>
                                                    {!needsCode && (
                                                        <Chip size="xs">{m.desktop_connections_paired()}</Chip>
                                                    )}
                                                </div>
                                                <Text variant="xs" color="secondary" truncate>
                                                    {details}
                                                </Text>
                                            </div>
                                        </div>
                                        <div className={styles.pairedMeta}>
                                            <Chip tone={item.online ? 'success' : 'neutral'} size="sm" shape="pill">
                                                {item.online
                                                    ? m.desktop_connections_online()
                                                    : m.desktop_conversation_offline()}
                                            </Chip>
                                            {needsCode && (
                                                <Button
                                                    variant="bordered"
                                                    color="secondary"
                                                    size="sm"
                                                    onPress={() => connectOtherMachine('desktop')}
                                                >
                                                    {m.desktop_connections_enter_code()}
                                                </Button>
                                            )}
                                            {isOwner && (
                                                <MenuTrigger>
                                                    <Button
                                                        variant="filling"
                                                        color="secondary"
                                                        size="sm"
                                                        iconOnly
                                                        aria-label={`${item.name} actions`}
                                                    >
                                                        <More size={14} aria-hidden />
                                                    </Button>
                                                    <Popover placement="bottom end" width={180}>
                                                        <Menu
                                                            aria-label={`${item.name} actions`}
                                                            size="md"
                                                            onAction={key => {
                                                                if (key === 'rename') {
                                                                    openRenameMachineDialog(backends, connection, item);
                                                                } else if (key === 'sharing') {
                                                                    openMachineSharingDialog(
                                                                        backends,
                                                                        connection,
                                                                        item,
                                                                        false
                                                                    );
                                                                } else if (key === 'remove') {
                                                                    confirmRemoveMachine(connection, item);
                                                                }
                                                            }}
                                                        >
                                                            <MenuItem
                                                                id="rename"
                                                                text={m.common_rename()}
                                                                icon={<EditPen />}
                                                            />
                                                            <MenuItem
                                                                id="sharing"
                                                                text={m.desktop_connections_scoped_sharing()}
                                                                icon={<Sliders />}
                                                            />
                                                            <MenuSeparator />
                                                            <MenuItem
                                                                id="remove"
                                                                text={m.common_remove()}
                                                                icon={<Trash />}
                                                                isDanger
                                                            />
                                                        </Menu>
                                                    </Popover>
                                                </MenuTrigger>
                                            )}
                                        </div>
                                    </SettingsLayout.Card>
                                );
                            })}
                            {sshBridge &&
                                sshEnvironments.map(environment => (
                                    <RemoteMachineSshRow
                                        key={environment.id}
                                        bridge={sshBridge}
                                        environment={environment}
                                        status={remoteEnvironments.statusOf(environment.id)}
                                        isInstalling={sshState?.installingId === environment.id}
                                        isUpdating={sshState?.updatingId === environment.id}
                                        isUninstalling={sshState?.uninstallingId === environment.id}
                                        isInstallationRunning={
                                            sshState?.installingId !== undefined ||
                                            sshState?.updatingId !== undefined ||
                                            sshState?.uninstallingId !== undefined
                                        }
                                    />
                                ))}
                        </ul>
                    )}
                    {hasMachines && (
                        <SettingsLayout.ListActions>
                            <Button color="contrast" size="sm" onPress={() => connectOtherMachine()}>
                                <Plus size={14} aria-hidden="true" />
                                {m.desktop_connections_connect_machine()}
                            </Button>
                        </SettingsLayout.ListActions>
                    )}
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
});
