import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Trash } from '@clowdy/icons/14';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../../shared/backends';
import { CardRow } from '../../shared/CardRow';
import { reasonOf } from '../remote/remoteActions';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import { formatAgo } from '../tasks/taskView';
import styles from './Backends.module.css';
import { createControllerPairing, disableRemoteControl, revokeControllerDevice } from './backendActions';
import { backends } from './backendsStore';
import { isConnected, isThisComputer, platformLabel } from './backendsView';
import { openRemoteControlDialog } from './RemoteControlDialogs';

import type { BackendMachineController, BackendMachinePlatform, BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';

const DESCRIPTION = 'Manage the computers that run Clowdy and its agents';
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

/**
 * Settings > Machines: shows this computer, lets you enable/disable remote control through Clowdy Cloud,
 * and lists every approved device that can control this computer.
 */
export const MachinesPage = observer(function MachinesPage() {
    const [openingPairing, setOpeningPairing] = useState(false);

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
    const fallbackName = thisComputerName();
    const computerPhrase = thisComputerInSentence();
    const name = machine?.name ?? fallbackName;
    const platform = machine?.platform ?? localPlatform();
    const PlatformIcon = PLATFORM_ICONS[platform];
    const details = machine?.arch ? `${platformLabel(platform)}, ${machine.arch}` : platformLabel(platform);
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

    const confirmDisconnect = () => {
        if (!cloud || !cloudMachine) return;
        openConfirmModal({
            title: `Disconnect ${computerPhrase}?`,
            message: `Connected devices will lose remote access to ${computerPhrase} immediately`,
            confirmLabel: 'Disconnect',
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

    return (
        <SettingsLayout.Page description={DESCRIPTION}>
            <section aria-label={name}>
                <CardRow
                    icon={<PlatformIcon size={20} aria-hidden />}
                    title={
                        <Text variant="md" weight="medium" truncate>
                            {name}
                        </Text>
                    }
                    marks={
                        <>
                            {machine && machine.name !== fallbackName && (
                                <Chip size="xs" shape="pill" tone="accent">
                                    {fallbackName}
                                </Chip>
                            )}
                            {remoteControlOn && (
                                <Chip size="xs" shape="pill" tone="success">
                                    Remote control on
                                </Chip>
                            )}
                        </>
                    }
                    actions={
                        backends.bridge &&
                        cloud &&
                        (remoteControlOn ? (
                            <>
                                <Button
                                    variant="filling"
                                    color="secondary"
                                    size="sm"
                                    isPending={openingPairing}
                                    onPress={() => void openPairingCode()}
                                >
                                    Pair device
                                </Button>
                                <Button variant="bordered" color="secondary" size="sm" onPress={confirmDisconnect}>
                                    Disconnect
                                </Button>
                            </>
                        ) : (
                            <Button
                                variant="filled"
                                color="contrast"
                                size="sm"
                                onPress={() => openRemoteControlDialog({ store: backends })}
                            >
                                Connect another device
                            </Button>
                        ))
                    }
                >
                    <Text variant="sm" color="secondary">
                        {details}
                    </Text>
                </CardRow>
            </section>

            {remoteControlOn && (
                <SettingsLayout.Section
                    title={`Devices that can control ${computerPhrase}`}
                    description="Only devices approved with a pairing code can connect"
                >
                    {controllers.length === 0 ? (
                        <SettingsLayout.EmptyCard label="No devices connected yet" />
                    ) : (
                        <div className={styles.list}>
                            {controllers.map(controller => {
                                const ControllerIcon = PLATFORM_ICONS[controller.platform];
                                return (
                                    <section key={controller.id} aria-label={controller.name}>
                                        <CardRow
                                            icon={<ControllerIcon size={20} aria-hidden />}
                                            title={
                                                <Text variant="md" weight="medium" truncate>
                                                    {controller.name}
                                                </Text>
                                            }
                                            actions={
                                                <Button
                                                    variant="filling"
                                                    color="secondary"
                                                    size="sm"
                                                    iconOnly
                                                    aria-label={`Remove ${controller.name}`}
                                                    tooltip="Remove"
                                                    onPress={() => confirmRevokeController(controller)}
                                                >
                                                    <Trash />
                                                </Button>
                                            }
                                        >
                                            <Text variant="sm" color="secondary">
                                                {controllerDetails(controller, backends.now)}
                                            </Text>
                                        </CardRow>
                                    </section>
                                );
                            })}
                        </div>
                    )}
                </SettingsLayout.Section>
            )}
        </SettingsLayout.Page>
    );
});
