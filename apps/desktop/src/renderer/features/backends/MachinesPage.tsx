import { Button } from '@clowdy/components/Button';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Refresh } from '@clowdy/icons/14';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { Fragment, useEffect, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../../shared/backends';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import { formatAgo } from '../tasks/taskView';
import styles from './Backends.module.css';
import { createControllerPairing, disableRemoteControl, revokeControllerDevice } from './backendActions';
import { backends } from './backendsStore';
import { isConnected, isThisComputer, platformLabel } from './backendsView';
import { openRemoteControlDialog } from './RemoteControlDialogs';
import { RowTitle } from './RowTitle';

import type { BackendMachineController, BackendMachinePlatform, BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { ComputerInfo } from '../../../shared/bridge';

const DESCRIPTION = 'Control this computer remotely and manage your machines';
const PLATFORM_ICONS = { darwin: Apple, linux: OsLinux, windows: OsWindows };
const POLL_MS = 10_000;

function localPlatform(platform: string | undefined = globalThis.window?.desktop?.platform): BackendMachinePlatform {
    if (platform === 'win32') return 'windows';
    if (platform === 'linux') return 'linux';
    return 'darwin';
}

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

function controllerDetails(controller: BackendMachineController, now: number): string {
    const parts = [platformLabel(controller.platform), controller.userName];
    if (controller.lastSeenAt !== null) parts.push(`active ${formatAgo(controller.lastSeenAt, now)}`);
    return parts.join(', ');
}

function splitModel(model: string | undefined): { title?: string; subtitle?: string } {
    if (!model) return {};
    const trimmed = model.trim();
    const match = /^(.+?)\s*\(([^)]+)\)$/.exec(trimmed);
    if (!match) return { title: trimmed };
    return { title: match[1]?.trim(), subtitle: match[2]?.trim() };
}

function machineSpecs(
    name: string,
    platform: BackendMachinePlatform,
    osSummary: string,
    computerInfo: ComputerInfo | undefined,
    modelTitle: string | undefined
): { label: string; value: string }[] {
    const specs: { label: string; value: string }[] = [];
    if (modelTitle && name !== modelTitle) specs.push({ label: 'Name', value: name });
    if (computerInfo?.chip) specs.push({ label: 'Chip', value: computerInfo.chip });
    if (computerInfo?.memory) specs.push({ label: 'Memory', value: computerInfo.memory });
    if (platform === 'darwin' && computerInfo?.osVersion?.startsWith('macOS ')) {
        specs.push({ label: 'macOS', value: computerInfo.osVersion.slice('macOS '.length) });
    } else {
        specs.push({ label: 'System', value: computerInfo?.osVersion ?? osSummary });
    }
    return specs;
}

/**
 * Settings > Machines: shows this computer, lets you attach other devices to control it through Clowdy Cloud,
 * and lists every approved device that can control it.
 */
export const MachinesPage = observer(function MachinesPage() {
    const [openingPairing, setOpeningPairing] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [computerInfo, setComputerInfo] = useState<ComputerInfo>();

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
    const { title: modelTitle, subtitle: modelSubtitle } = splitModel(computerInfo?.model);
    const headline = modelTitle ?? name;
    const subtitle = modelSubtitle ?? 'Your current device';
    const specs = machineSpecs(name, platform, osSummary, computerInfo, modelTitle);
    const remoteControlOn = Boolean(cloud && isConnected(cloud) && cloudMachine?.controllerRequired);
    const controllers = cloudMachine?.controllers ?? [];

    const openPairingCode = async () => {
        if (!cloud || !cloudMachine || openingPairing) return;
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

    const confirmTurnOffRemoteControl = () => {
        if (!cloud || !cloudMachine) return;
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

    const onToggleRemoteControl = (next: boolean) => {
        if (next) {
            openRemoteControlDialog({ store: backends });
            return;
        }
        confirmTurnOffRemoteControl();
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

    const addDeviceButton = (
        <Button
            variant="bordered"
            color="secondary"
            size="sm"
            isPending={openingPairing}
            onPress={() => void openPairingCode()}
        >
            Add device
        </Button>
    );

    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            <SettingsLayout.Section
                title={computerTitle}
                description={`Let another computer or phone connect to ${computerPhrase} remotely`}
            >
                <SettingsLayout.Card as="section" divided aria-label={name}>
                    <SettingsLayout.Block className={styles.computerCard}>
                        <div className={styles.computerHeader}>
                            <div className={styles.computerBadge} aria-hidden>
                                <PlatformIcon size={20} />
                            </div>
                            <div className={styles.computerIdentity}>
                                <RowTitle
                                    name={headline}
                                    chips={
                                        remoteControlOn
                                            ? [{ label: 'Remote access on', tone: 'success' }]
                                            : [{ label: 'Local only', tone: 'neutral' }]
                                    }
                                />
                                <Text variant="xs" color="secondary">
                                    {subtitle}
                                </Text>
                            </div>
                        </div>
                        <dl className={styles.computerSpecs}>
                            {specs.map(spec => (
                                <Fragment key={spec.label}>
                                    <Text as="dt" variant="xs" className={styles.computerSpecLabel}>
                                        {spec.label}
                                    </Text>
                                    <Text as="dd" variant="xs" weight="medium" className={styles.computerSpecValue}>
                                        {spec.value}
                                    </Text>
                                </Fragment>
                            ))}
                        </dl>
                    </SettingsLayout.Block>
                    {backends.bridge && cloud && (
                        <SettingsLayout.Row
                            title={`Allow remote connections to ${computerPhrase}`}
                            description={
                                remoteControlOn
                                    ? `Approved devices can connect through Clowdy Cloud and control ${computerPhrase}`
                                    : `Turn on to attach another device and control ${computerPhrase} remotely`
                            }
                        >
                            <Switch size="sm" isSelected={remoteControlOn} onChange={onToggleRemoteControl} />
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>

            {remoteControlOn && (
                <SettingsLayout.Section
                    title={`Devices that can control ${computerPhrase}`}
                    description="Only devices paired with a code can connect"
                    action={
                        <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            aria-label="Refresh devices"
                            isPending={refreshing}
                            onPress={() => void refreshDevices()}
                        >
                            <Refresh size={14} aria-hidden />
                        </Button>
                    }
                >
                    {controllers.length === 0 ? (
                        <SettingsLayout.EmptyCard
                            label={`Add a device to control ${computerPhrase} remotely`}
                            action={addDeviceButton}
                        />
                    ) : (
                        <>
                            <SettingsLayout.Card divided>
                                {controllers.map(controller => {
                                    const ControllerIcon = PLATFORM_ICONS[controller.platform];
                                    return (
                                        <SettingsLayout.Row
                                            key={controller.id}
                                            title={
                                                <RowTitle
                                                    icon={<ControllerIcon size={14} aria-hidden />}
                                                    name={controller.name}
                                                />
                                            }
                                            description={controllerDetails(controller, backends.now)}
                                        >
                                            <Button
                                                variant="bordered"
                                                color="secondary"
                                                size="sm"
                                                aria-label={`Remove ${controller.name}`}
                                                onPress={() => confirmRevokeController(controller)}
                                            >
                                                Remove
                                            </Button>
                                        </SettingsLayout.Row>
                                    );
                                })}
                            </SettingsLayout.Card>
                            <SettingsLayout.ListActions>{addDeviceButton}</SettingsLayout.ListActions>
                        </>
                    )}
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
});
