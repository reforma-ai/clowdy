import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ChevronDown } from '@clowdy/icons/8';
import { Desktop, Laptop, LinkChain, More, Mug, Plug, Plus, Refresh, TerminalSquare } from '@clowdy/icons/14';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../../shared/backends';
import { enrolledDaemonId } from '../../../shared/daemons';
import { openAddProject } from '../../shell/projectDialogs';
import { useOptionalRootStore } from '../../stores';
import { openEnvironmentDialog } from '../remote/EnvironmentDialog';
import { reasonOf } from '../remote/remoteActions';
import { remoteEnvironments } from '../remote/remoteStore';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import { formatAgo } from '../tasks/taskView';
import styles from './Backends.module.css';
import {
    createControllerPairing,
    disableRemoteControl,
    enableRemoteControl,
    revokeControllerDevice,
} from './backendActions';
import { backends } from './backendsStore';
import { isConnected, isThisComputer, localPlatform, machineDescription, platformLabel } from './backendsView';
import { openConnectMachineDialog, openRemoteControlDialog } from './RemoteControlDialogs';
import { RemoteMachineSshRow } from './RemoteMachineSshRow';

import type { BackendMachineController, BackendMachineView, SleepMode } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { ComputerInfo } from '../../../shared/bridge';

const DESCRIPTION = 'Control this computer remotely, or connect and run agents on other machines';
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
    if (!computerInfo) return `Your current device, ${osSummary}`;
    const parts: string[] = [];
    if (modelDetail) parts.push(modelDetail);
    if (computerInfo.memory) parts.push(computerInfo.memory);
    if (computerInfo.chip) parts.push(computerInfo.chip.replace(/^Apple\s+/i, ''));
    parts.push(computerInfo.osVersion ?? osSummary);
    return parts.join(', ');
}

/**
 * Settings > Machines: shows this computer, lets you attach other devices to control it through Clowdy Cloud,
 * and lists every approved device that can control it.
 */
export const MachinesPage = observer(function MachinesPage() {
    const root = useOptionalRootStore();
    const [openingPairing, setOpeningPairing] = useState(false);
    const [togglingRemote, setTogglingRemote] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [computerInfo, setComputerInfo] = useState<ComputerInfo>();
    const [sleepMode, setSleepMode] = useState<SleepMode>();
    const [savingSleep, setSavingSleep] = useState(false);

    useEffect(() => {
        if (!root?.transport) return;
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

    const cloud = backends.connectionOf(CLOUD_BACKEND_CONNECTION_ID);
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
    const connectOtherMachine = () => {
        openConnectMachineDialog({
            store: backends,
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
            title: `Turn off remote connections to ${computerPhrase}?`,
            message: `Connected devices will lose remote access to ${computerPhrase} immediately`,
            confirmLabel: 'Turn off',
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                try {
                    await disableRemoteControl(backends, cloud, cloudMachine);
                } catch (error) {
                    throw new Error(reasonOf(error));
                }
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
            title: `Remove ${controller.name}?`,
            message: `${controller.name} will no longer be able to control ${computerPhrase}`,
            confirmLabel: 'Remove',
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                try {
                    await revokeControllerDevice(backends, cloud, cloudMachine.id, controller.id);
                } catch (error) {
                    throw new Error(reasonOf(error));
                }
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

    const hasPairing = Boolean(backends.bridge && cloud);
    const sshBridge = remoteEnvironments.bridge;
    const sshState = remoteEnvironments.state;
    const sshEnvironments = remoteEnvironments.environments;
    const hasSsh = Boolean(sshBridge);
    const hasMachines = remoteMachines.length > 0 || sshEnvironments.length > 0;

    const connectSshMachine = () => {
        if (!sshBridge) return;
        openEnvironmentDialog({ bridge: sshBridge });
    };

    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            <SettingsLayout.Card as="section" divided={false} aria-label={name}>
                <SettingsLayout.Block className={styles.deviceCard}>
                    <div className={styles.computerHeader}>
                        <div className={styles.pairedBadge} aria-hidden>
                            <PlatformIcon size={16} />
                        </div>
                        <div className={styles.computerIdentity}>
                            <div className={styles.pairedNameRow}>
                                <Text variant="heading-4" truncate>
                                    {headline}
                                </Text>
                                <Chip size="xs">This device</Chip>
                            </div>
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
                                    title="Remote access"
                                    description={`Allow other devices to control ${computerPhrase}`}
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
                                        title={`Keep ${computerPhrase} awake`}
                                        description="Prevent idle sleep while remote access is enabled"
                                    >
                                        <Switch
                                            size="sm"
                                            isDisabled={!root?.transport || sleepMode === undefined || savingSleep}
                                            isSelected={sleepMode === 'always'}
                                            onChange={next => void onToggleKeepAwake(next)}
                                        />
                                    </SettingsLayout.Row>
                                )}
                            </SettingsLayout.Card>

                            {remoteControlOn &&
                                (controllers.length === 0 ? (
                                    <SettingsLayout.Card divided={false} className={styles.pairEmptyCard}>
                                        <Laptop size={20} className={styles.pairEmptyIcon} aria-hidden />
                                        <Text variant="md" weight="medium">
                                            {`Devices that can control ${computerPhrase} appear here`}
                                        </Text>
                                        <Text variant="xs" color="secondary">
                                            Use a pairing code to connect another device
                                        </Text>
                                        <Button
                                            variant="ghost"
                                            color="secondary"
                                            size="sm"
                                            className={styles.pairEmptyAction}
                                            isPending={openingPairing}
                                            onPress={() => void openPairingCode()}
                                        >
                                            Get pairing code
                                        </Button>
                                    </SettingsLayout.Card>
                                ) : (
                                    <div className={styles.pairedSection}>
                                        <div className={styles.pairedHeader}>
                                            <div className={styles.pairedTitle}>
                                                <Text variant="heading-5">Paired devices</Text>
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
                                                    aria-label="Refresh devices"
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
                                                    Pair device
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
                                                                    {`Last seen ${formatAgo(controller.lastSeenAt, backends.now)}`}
                                                                </Text>
                                                            )}
                                                            <Button
                                                                variant="bordered"
                                                                color="secondary"
                                                                size="sm"
                                                                onPress={() => confirmRevokeController(controller)}
                                                            >
                                                                Revoke access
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
            {(hasPairing || hasSsh) && (
                <SettingsLayout.Section
                    title="Remote machines"
                    description="Connect to another computer or server remotely"
                    action={
                        hasMachines ? (
                            <div className={styles.remoteSectionAction}>
                                <MenuTrigger>
                                    <Button variant="filling" color="secondary" size="sm">
                                        <Plus size={14} aria-hidden />
                                        Connect machine
                                        <ChevronDown aria-hidden />
                                    </Button>
                                    <Popover placement="bottom end" width={200}>
                                        <Menu
                                            aria-label="Connect machine"
                                            size="md"
                                            onAction={key => {
                                                if (key === 'pairing') connectOtherMachine();
                                                else if (key === 'ssh') connectSshMachine();
                                            }}
                                        >
                                            {hasPairing && (
                                                <MenuItem id="pairing" text="Pairing code" icon={<LinkChain />} />
                                            )}
                                            {hasSsh && (
                                                <MenuItem id="ssh" text="SSH connection" icon={<TerminalSquare />} />
                                            )}
                                        </Menu>
                                    </Popover>
                                </MenuTrigger>
                            </div>
                        ) : undefined
                    }
                >
                    {remoteEnvironments.readFailed && sshEnvironments.length === 0 && (
                        <Text variant="xs" color="danger" role="alert">
                            Couldn&apos;t read saved SSH machines
                        </Text>
                    )}
                    {!hasMachines ? (
                        <SettingsLayout.Card divided={false} className={styles.remoteEmptyCard}>
                            <div className={styles.remoteEmptyHeader}>
                                <Desktop size={20} className={styles.pairEmptyIcon} aria-hidden />
                                <Text variant="md" weight="medium">
                                    Connect to a machine
                                </Text>
                                <Text variant="xs" color="secondary">
                                    Work on another computer or server remotely
                                </Text>
                            </div>
                            <div className={styles.connectOptions}>
                                {hasPairing && (
                                    <Button
                                        variant="bordered"
                                        color="secondary"
                                        size="unset"
                                        fullWidth
                                        aria-label="Pairing code"
                                        className={styles.connectOptionCard}
                                        contentClassName={styles.connectOptionContent}
                                        onPress={connectOtherMachine}
                                    >
                                        <span className={styles.connectOptionIcon} aria-hidden>
                                            <LinkChain size={16} />
                                        </span>
                                        <span className={styles.connectOptionBody}>
                                            <Text variant="sm" weight="medium">
                                                Pairing code
                                            </Text>
                                            <Text variant="xs" color="secondary">
                                                Connect to another Clowdy installation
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
                                        className={styles.connectOptionCard}
                                        contentClassName={styles.connectOptionContent}
                                        onPress={connectSshMachine}
                                    >
                                        <span className={styles.connectOptionIcon} aria-hidden>
                                            <TerminalSquare size={16} />
                                        </span>
                                        <span className={styles.connectOptionBody}>
                                            <Text variant="sm" weight="medium">
                                                SSH
                                            </Text>
                                            <Text variant="xs" color="secondary">
                                                Connect directly to a remote server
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
                                const needsCode = Boolean(item.controllerRequired && !canControl);
                                const details = [
                                    machineDescription(item, backends.now),
                                    teamName,
                                    needsCode ? 'Pairing code required' : undefined,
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
                                                    {!needsCode && <Chip size="xs">Paired</Chip>}
                                                </div>
                                                <Text variant="xs" color="secondary" truncate>
                                                    {details}
                                                </Text>
                                            </div>
                                        </div>
                                        <div className={styles.pairedMeta}>
                                            <Chip tone={item.online ? 'success' : 'neutral'} size="sm" shape="pill">
                                                {item.online ? 'Online' : 'Offline'}
                                            </Chip>
                                            {needsCode ? (
                                                <Button
                                                    variant="bordered"
                                                    color="secondary"
                                                    size="sm"
                                                    onPress={connectOtherMachine}
                                                >
                                                    Enter code
                                                </Button>
                                            ) : (
                                                root &&
                                                item.online &&
                                                canControl && (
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
                                                                    if (key === 'add-space') {
                                                                        openAddProject(root, {
                                                                            daemonId: enrolledDaemonId(
                                                                                connection.id,
                                                                                item.id
                                                                            ),
                                                                        });
                                                                    }
                                                                }}
                                                            >
                                                                <MenuItem
                                                                    id="add-space"
                                                                    text="Add space"
                                                                    icon={<Plus />}
                                                                />
                                                            </Menu>
                                                        </Popover>
                                                    </MenuTrigger>
                                                )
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
                                        updateResult={
                                            sshState?.updateResult?.id === environment.id
                                                ? sshState.updateResult
                                                : undefined
                                        }
                                        isInstallationRunning={
                                            sshState?.installingId !== undefined ||
                                            sshState?.updatingId !== undefined ||
                                            sshState?.uninstallingId !== undefined
                                        }
                                    />
                                ))}
                        </ul>
                    )}
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
});
