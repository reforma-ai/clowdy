import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { SortableList } from '@clowdy/components/SortableList';
import { Switch, SwitchIndicator } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { Business, Desktop, Devices, More, Plug, Plus, Settings, Trash } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useEffectEvent, useState } from 'react';

import { CLOUD_BACKEND_CONNECTION_ID } from '../../bridge/backends';
import { enrolledDaemonId, LOCAL_DAEMON_ID, parseEnrolledDaemonId, parseSshDaemonId } from '../../bridge/daemons';
import { TransportError } from '../../daemon/transport';
import { useNow } from '../../shared/useNow';
import { useOptionalRootStore } from '../../stores';
import { reasonOf } from '../remote/remoteActions';
import { remoteEnvironments } from '../remote/remoteStore';
import { thisComputerInSentence, thisComputerName } from '../remote/remoteView';
import styles from './Backends.module.css';
import {
    disableRemoteControl,
    enableRemoteControl,
    friendlyDeviceName,
    renameMachine,
    setAccountMachinePreference,
    unpairMachine,
} from './backendActions';
import { BackendRequestError, backends, isAway } from './backendsStore';
import {
    canManageCloudServerUpdates,
    cloudMachineDescription,
    findLocalMachineTarget,
    findThisComputerMachine,
    isConnected,
    isThisComputer,
    localPlatform,
    platformLabel,
} from './backendsView';
import { MachineAccess, openClientTrustConfirmation } from './ClientTrustNotice';
import { systemIcon } from './DeviceIcon';
import { DeviceName } from './DeviceName';
import { type DeviceSettingsRow, type DeviceSettingsTarget, openDeviceSettingsDialog } from './DeviceSettingsDialog';
import { deviceOrder } from './deviceOrder';
import { openCloudSignInDialog, openConnectMachineDialog } from './RemoteControlDialogs';
import {
    type PairedMachineRef,
    type PairedSshMachine,
    RemoteMachineSshRow,
    sshDeviceSettings,
} from './RemoteMachineSshRow';
import {
    openRenameMachineDialog,
    openRenameThisDeviceDialog,
    renameThisDevice as saveThisDeviceName,
} from './RenameMachineDialog';
import {
    cloudServerAutoUpdate,
    cloudServerUpdate,
    ServerAutoUpdateMenuSection,
    ServerUpdateMenuSection,
} from './ServerAutoUpdateMenu';
import { openShareMachineDialog, type ShareMachineAccessProps } from './ShareMachineDialog';
import { leavesOrganizations, sharedOrganizationNames } from './sharedOrganizations';
import { connectedTransport, deviceChoices } from './useDevice';
import { WorkPlaceRow } from './WorkPlaceRow';
import { openRemoteAccess } from './workPlace';

import type {
    BackendBrowserDirectory,
    BackendBrowserOrganization,
    BackendClientTrustStatus,
    BackendMachineView,
    WorkerPhysicalClientTrustCode,
} from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { BackendConnection } from '../../bridge/backends';
import type { ComputerInfo } from '../../bridge/bridge';
import type { RemoteEnvironment } from '../../bridge/remote';
import type { Transport } from '../../daemon/transport';

type RemoteDeviceItem =
    | {
          kind: 'cloud';
          key: string;
          orderKeys: readonly string[];
          name: string;
          connection: BackendConnection;
          machine: BackendMachineView;
      }
    | {
          kind: 'ssh';
          key: string;
          orderKeys: readonly string[];
          name: string;
          environment: RemoteEnvironment;
          paired?: PairedSshMachine;
          unpairTargets?: PairedMachineRef[];
      };

const POLL_MS = 10_000;
const WORKING_POLL_MS = 5_000;

function RemoteDevicesSection({
    connection,
    children,
}: {
    connection?: BackendConnection;
    children: (locked: boolean) => ReactNode;
}) {
    return (
        <SettingsLayout.Section
            title={m.desktop_connections_remote_machines()}
            description={m.desktop_connections_connect_to_another_computer_or_server_remotely()}
        >
            {connection?.user && isConnected(connection) ? (
                <MachineAccess
                    key={JSON.stringify([connection.id, connection.url, connection.backendId, connection.user.id])}
                    store={backends}
                    connection={connection}
                >
                    {children}
                </MachineAccess>
            ) : (
                children(false)
            )}
        </SettingsLayout.Section>
    );
}

function splitModel(model: string | undefined): { title?: string; detail?: string } {
    if (!model) return {};
    const trimmed = model.trim();
    const title = friendlyDeviceName(trimmed);
    const match = /^(.+?)\s*\(([^)]+)\)$/.exec(trimmed);
    const detail = match?.[2]?.split(',')[0]?.trim();
    return { ...(title && { title }), ...(detail && { detail }) };
}

type DeviceConfirmation = WorkerPhysicalClientTrustCode | { expiresAt: number; requestNewCode?: () => void };
const deviceCodes = new WeakMap<Transport, { key: string; value: WorkerPhysicalClientTrustCode }>();

function DeviceClientConfirmation({
    backendId,
    connectionId,
    transport,
    onReviewRequest,
}: {
    backendId: string;
    connectionId: string;
    transport: Transport;
    onReviewRequest: () => void;
}) {
    const [confirmation, setConfirmation] = useState<DeviceConfirmation>();
    const now = useNow(1000);

    useEffect(() => {
        let active = true;
        let running = false;
        let timer: ReturnType<typeof setTimeout>;
        let manualRequest: string | undefined;
        let supportsAutomaticCode = true;
        const alreadyIssued = new Set<string>();

        const poll = async () => {
            if (running || !active) return;
            running = true;
            clearTimeout(timer);
            const requestedByUser = manualRequest;
            manualRequest = undefined;
            let issuing: { id: string; automatic: boolean } | undefined;
            let readAgain = false;
            try {
                if (document.visibilityState !== 'visible') return;
                const status = await backends
                    .request<BackendClientTrustStatus>(connectionId, 'GET', '/v1/client-trust')
                    .catch(error => {
                        if (error instanceof BackendRequestError && error.status === 404) return undefined;
                        throw error;
                    });
                const requests = status?.trusted
                    ? status.requests.filter(item => item.clientId !== status.id)
                    : (await transport.listPhysicalClientTrustRequests(backendId)).requests;
                if (!active || document.visibilityState !== 'visible') return;

                const time = Date.now();
                const pending = requests
                    .filter(item => item.expiresAt > time)
                    .sort((a, b) => a.expiresAt - b.expiresAt);
                for (const id of alreadyIssued) {
                    if (!pending.some(item => item.id === id)) alreadyIssued.delete(id);
                }
                const cached = deviceCodes.get(transport);
                const keyFor = (requestId: string) =>
                    JSON.stringify([backendId, connectionId, Boolean(status?.trusted), requestId]);
                const request =
                    pending.find(item => item.id === requestedByUser) ??
                    pending.find(
                        item =>
                            item.numberMatch ||
                            (cached?.key === keyFor(item.id) && cached.value.codeRevision === item.codeRevision) ||
                            (supportsAutomaticCode && !item.codeRevision && !alreadyIssued.has(item.id))
                    ) ??
                    pending[0];
                if (!request || request.numberMatch) {
                    setConfirmation(request && { expiresAt: request.expiresAt });
                    return;
                }

                const key = keyFor(request.id);
                if (cached?.key === key && cached.value.codeRevision === request.codeRevision) {
                    setConfirmation(cached.value);
                    return;
                }

                const automatic = request.id !== requestedByUser;
                if (automatic && (!supportsAutomaticCode || request.codeRevision || alreadyIssued.has(request.id))) {
                    setConfirmation({
                        expiresAt: request.expiresAt,
                        requestNewCode: () => {
                            manualRequest = request.id;
                            void poll();
                        },
                    });
                    return;
                }

                setConfirmation(undefined);
                issuing = { id: request.id, automatic };
                const value = status?.trusted
                    ? await backends.request<WorkerPhysicalClientTrustCode>(
                          connectionId,
                          'POST',
                          '/v1/client-trust/code',
                          {
                              requestId: request.id,
                              ...(automatic && { ifUnissued: true }),
                          }
                      )
                    : await transport.showPhysicalClientTrustCode(backendId, request.id, automatic || undefined);
                const entry = { key, value };
                deviceCodes.set(transport, entry);
                setTimeout(
                    () => {
                        if (deviceCodes.get(transport) === entry) deviceCodes.delete(transport);
                    },
                    Math.max(0, value.expiresAt - Date.now())
                );
                if (active) setConfirmation(value);
            } catch (error) {
                if (issuing?.automatic && (error instanceof BackendRequestError || error instanceof TransportError)) {
                    if (error.status === 400) {
                        supportsAutomaticCode = false;
                        readAgain = true;
                    }
                    if (error.status === 409) {
                        alreadyIssued.add(issuing.id);
                        readAgain = true;
                    }
                }
                if (active) {
                    setConfirmation(undefined);
                    if (issuing && !issuing.automatic) toast.error({ message: reasonOf(error) });
                }
            } finally {
                running = false;
                if (active) timer = setTimeout(poll, manualRequest || readAgain ? 0 : POLL_MS);
            }
        };

        void poll();
        return () => {
            active = false;
            clearTimeout(timer);
        };
    }, [backendId, connectionId, transport]);

    if (!confirmation || confirmation.expiresAt <= now) return null;

    return (
        <div className={styles.localConfirmation}>
            {'code' in confirmation ? (
                <>
                    <Text as="code" variant="code" select="all">
                        {confirmation.code}
                    </Text>
                    <CopyButton value={confirmation.code} aria-label={m.common_copy()} variant="filling" size="xs" />
                </>
            ) : (
                <Button variant="filled" size="sm" onPress={confirmation.requestNewCode ?? onReviewRequest}>
                    {confirmation.requestNewCode ? m.desktop_connections_new_code() : m.web_review_sign_in()}
                </Button>
            )}
        </div>
    );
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

/** Why nothing can be asked of a backend that is away. */
const awayReason = (connection: BackendConnection): string =>
    connection.status === 'starting'
        ? m.desktop_connections_connecting()
        : m.desktop_connections_can_t_reach_v0({ v0: connection.name });

/**
 * Settings > Cloud & Devices shows this computer and the machines it can reach.
 */
export const MachinesPage = observer(function MachinesPage({
    settingsSearch,
    onSettingsSearchOpened,
}: {
    settingsSearch?: DeviceSettingsRow;
    onSettingsSearchOpened?: () => void;
}) {
    const root = useOptionalRootStore();
    const [togglingRemote, setTogglingRemote] = useState(false);
    const [organizations, setOrganizations] = useState<Record<string, BackendBrowserOrganization[]>>({});
    const [pendingPreference, setPendingPreference] = useState<string>();
    const [workingDaemons, setWorkingDaemons] = useState<Record<string, boolean>>({});
    const connectionKey = JSON.stringify(
        backends.connected.map(connection => [connection.id, connection.backendId, connection.user?.id, connection.url])
    );
    useEffect(() => {
        let active = true;
        setOrganizations({});
        for (const connection of backends.connected) {
            void backends
                .request<BackendBrowserDirectory>(connection.id, 'GET', '/v1/directory')
                .then(directory => {
                    if (active && directory.account.id === connection.user?.id)
                        setOrganizations(current => ({ ...current, [connection.id]: directory.organizations }));
                })
                .catch(() => undefined);
        }
        return () => {
            active = false;
        };
    }, [connectionKey]);
    const remoteDevicesPaused = Boolean(root?.remoteDevicesPaused);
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

    const cloud = backends.activeRemote;
    const cloudMachine = findThisComputerMachine(cloud, backends.directories, backends.worker.memberships);
    const thisDeviceTarget = findLocalMachineTarget({
        activeRemote: cloud,
        connected: backends.connected,
        directories: backends.directories,
        memberships: backends.worker.memberships,
    });
    const machine = thisDeviceTarget?.machine;
    const canRenameThisDevice = Boolean(
        thisDeviceTarget &&
            (!thisDeviceTarget.connection.user ||
                thisDeviceTarget.machine.ownerUserId === thisDeviceTarget.connection.user.id)
    );
    const computerTitle = thisComputerName();
    const computerPhrase = thisComputerInSentence();
    const platform = machine?.platform ?? localPlatform();
    const localDistro = computerInfo?.distro ?? cloudMachine?.capabilities?.distro ?? machine?.capabilities?.distro;
    const PlatformIcon = systemIcon({ platform, distro: localDistro });
    const osSummary = machine?.arch ? `${platformLabel(platform)} (${machine.arch})` : platformLabel(platform);
    const { title: modelTitle, detail: modelDetail } = splitModel(computerInfo?.model);
    const awayCloud = cloud && isAway(cloud) ? cloud : undefined;
    // While the backend is away, this computer is still the device it was at the last read.
    const awayCloudMachine =
        awayCloud &&
        backends.directories
            .get(awayCloud.id)
            ?.machines.find(item => isThisComputer(item, awayCloud.backendId, backends.worker.memberships));
    const headline = machine?.name ?? awayCloudMachine?.name ?? modelTitle ?? computerTitle;
    const subtitle = machineSubtitle(osSummary, computerInfo, modelDetail);
    const remoteControlOn = Boolean((cloudMachine ?? awayCloudMachine)?.controllerRequired);
    const remoteConnections = [
        ...(cloud && isConnected(cloud) ? [cloud] : []),
        ...backends.connected.filter(c => c.id !== CLOUD_BACKEND_CONNECTION_ID),
    ];
    const awayConnections = backends.connections.filter(
        connection =>
            isAway(connection) && (connection.id === cloud?.id || connection.id !== CLOUD_BACKEND_CONNECTION_ID)
    );
    const seenMachineIds = new Set<string>();
    const ownedMachinesOf = (connections: readonly BackendConnection[]): PairedMachineRef[] => {
        const owned: PairedMachineRef[] = [];
        for (const connection of connections) {
            for (const item of backends.directories.get(connection.id)?.machines ?? []) {
                if (!connection.user || item.ownerUserId !== connection.user.id) continue;
                if (isThisComputer(item, connection.backendId, backends.worker.memberships)) continue;
                if (seenMachineIds.has(item.id)) continue;
                seenMachineIds.add(item.id);
                owned.push({ connection, machine: item });
            }
        }
        return owned;
    };
    const ownedMachines = ownedMachinesOf(remoteConnections);
    // A device with Remote access off cannot be used from here.
    const remoteMachines = ownedMachines.filter(({ machine }) => machine.controllerRequired === true);
    const connectedPeerIds = root
        ? remoteMachines
              .map(({ connection, machine }) => enrolledDaemonId(connection.id, machine.id))
              .filter(daemonId => Boolean(connectedTransport(root, daemonId)))
        : [];
    const connectedPeerKey = connectedPeerIds.join(',');

    useEffect(() => {
        if (!root || !connectedPeerKey) {
            setWorkingDaemons(current => (Object.keys(current).length > 0 ? {} : current));
            return;
        }
        const ids = connectedPeerKey.split(',');
        const idSet = new Set(ids);
        setWorkingDaemons(current => {
            const entries = Object.entries(current).filter(([id]) => idSet.has(id));
            return entries.length === Object.keys(current).length ? current : Object.fromEntries(entries);
        });
        const request = new AbortController();
        const read = () => {
            for (const daemonId of ids) {
                const transport = connectedTransport(root, daemonId);
                if (!transport) continue;
                void transport.getHealth(request.signal).then(
                    ({ activeRuns }) => {
                        if (request.signal.aborted) return;
                        const working = Boolean(activeRuns);
                        setWorkingDaemons(current =>
                            current[daemonId] === working ? current : { ...current, [daemonId]: working }
                        );
                    },
                    () => undefined
                );
            }
        };
        read();
        const timer = setInterval(read, WORKING_POLL_MS);
        return () => {
            request.abort();
            clearInterval(timer);
        };
    }, [root, connectedPeerKey]);
    /** The devices of the last read of a backend that does not answer now: shown, with nothing to ask of them. */
    const awayMachines = ownedMachinesOf(awayConnections).filter(({ machine }) => machine.controllerRequired === true);
    const unreadAway = awayConnections.find(({ id }) => !backends.directories.has(id));
    const isReadingMachines = remoteConnections.some(({ id }) => !backends.directories.has(id));
    const machinesError = remoteConnections
        .map(({ id }) => backends.directories.get(id)?.machinesError)
        .find(error => error !== undefined);
    const organizationsOf = (connectionId: string, target: BackendMachineView | undefined) =>
        sharedOrganizationNames(target, organizations[connectionId] ?? backends.directories.get(connectionId)?.teams);
    const sshBridge = root?.isWebPage ? undefined : remoteEnvironments.bridge;
    const sshState = remoteEnvironments.state;
    const sshEnvironments = sshBridge ? remoteEnvironments.environments : [];
    const sshReadFailed = Boolean(sshBridge && remoteEnvironments.readFailed);
    const now = backends.now;
    void deviceOrder.order;
    const hasPairing = Boolean(backends.bridge && cloud);
    const hasSsh = Boolean(sshBridge);
    const confirmationConnection =
        root && (root.cloudOnly || remoteMachines.some(({ connection }) => connection.id === cloud?.id))
            ? cloud
            : undefined;

    const connectOtherMachine = (connectionId?: string, sshOnly = false) => {
        openConnectMachineDialog({
            store: backends,
            sshBridge,
            connectionId,
            sshOnly,
            onConnected: (targetMachine, connection) => {
                if (targetMachine.online && targetMachine.workspace?.access !== 'none' && root?.openEnrolledDaemon) {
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

    const openActiveSessions = () => {
        root?.ui.showSettingsPage('account');
        root?.ui.setSettingsAccountSection('sessions');
    };

    const confirmClient = async (connection: BackendConnection) => {
        if (!root) {
            connectOtherMachine(connection.id);
            return;
        }
        try {
            await backends.request(connection.id, 'GET', '/v1/client-trust');
            if (connection.id === backends.activeRemote?.id) {
                openActiveSessions();
            } else {
                openClientTrustConfirmation(backends, connection);
            }
        } catch (error) {
            if (error instanceof BackendRequestError && error.status === 404) connectOtherMachine(connection.id);
            else toast.error({ message: reasonOf(error) });
        }
    };

    const canShare = (connection: BackendConnection, target: BackendMachineView) =>
        target.ownerUserId === connection.user?.id &&
        (Boolean(target.organizationShares?.length) ||
            organizations[connection.id]?.some(org => !org.personal && org.role === 'admin'));

    const sharedWithLabel = (connectionId: string, target: BackendMachineView): string | undefined => {
        const shares = target.organizationShares;
        if (!shares?.length) return undefined;
        const orgs = organizations[connectionId];
        const names = shares
            .map(share => orgs?.find(org => org.id === share.teamId)?.name)
            .filter((name): name is string => Boolean(name));
        if (names.length === shares.length) {
            return m.device_sharing_shared_with({ organizations: names.join(', ') });
        }
        return m.device_sharing_shared({ count: shares.length });
    };

    const sharingOf = (
        connection: BackendConnection,
        target: BackendMachineView,
        local = false
    ): ShareMachineAccessProps => ({
        connection,
        machine: target,
        organizations: organizations[connection.id],
        ...(local && { onEnableRemoteAccess: () => turnOnRemoteControl(connection) }),
    });
    const shareMachine = (connection: BackendConnection, target: BackendMachineView, local = false) =>
        openShareMachineDialog(sharingOf(connection, target, local));

    const isMachineWorking = (connection: BackendConnection, target: BackendMachineView): boolean => {
        if (!root) return false;
        const daemonId = enrolledDaemonId(connection.id, target.id);
        return (
            root.hasWorkingChatsOnDevice(daemonId) ||
            (Boolean(connectedTransport(root, daemonId)) && Boolean(workingDaemons[daemonId]))
        );
    };

    const toggleAccount = async (connection: BackendConnection, target: BackendMachineView, enabled: boolean) => {
        if (pendingPreference !== undefined) return;
        if (!enabled && isMachineWorking(connection, target)) {
            toast.error({ message: m.device_sharing_disable_active_chats() });
            return;
        }
        setPendingPreference(target.id);
        try {
            if (!enabled && root) {
                const daemonId = enrolledDaemonId(connection.id, target.id);
                const transport = connectedTransport(root, daemonId);
                if (transport) {
                    const health = await transport.getHealth().catch(() => undefined);
                    if ((health?.activeRuns ?? 0) > 0) {
                        setWorkingDaemons(current => (current[daemonId] ? current : { ...current, [daemonId]: true }));
                        toast.error({ message: m.device_sharing_disable_active_chats() });
                        return;
                    }
                }
            }
            await setAccountMachinePreference(backends, connection, target.id, enabled);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setPendingPreference(undefined);
        }
    };

    const accountToggleState = (connection: BackendConnection, target: BackendMachineView) => {
        const enabled = target.accountEnabled !== false;
        const away = isAway(connection);
        const blockedByActiveChats = enabled && isMachineWorking(connection, target);
        const isPending = pendingPreference === target.id;
        const isDisabled = pendingPreference !== undefined || away || blockedByActiveChats;
        const tooltip = away
            ? awayReason(connection)
            : blockedByActiveChats
              ? m.device_sharing_disable_active_chats()
              : m.device_sharing_use_account_tooltip();
        return { enabled, isPending, isDisabled, tooltip };
    };

    const accountActions = (connection: BackendConnection, target: BackendMachineView) => {
        const { enabled, isPending, isDisabled, tooltip } = accountToggleState(connection, target);
        return (
            <Tooltip content={tooltip} placement="top" nonInteractiveTrigger>
                <span style={{ display: 'inline-flex' }}>
                    <Switch
                        size="sm"
                        aria-label={m.device_sharing_use_device({ device: target.name })}
                        isSelected={enabled}
                        isPending={isPending}
                        isDisabled={isDisabled}
                        onChange={next => void toggleAccount(connection, target, next)}
                    />
                </span>
            </Tooltip>
        );
    };

    const accountMenuItem = (connection: BackendConnection, target: BackendMachineView) => {
        const { enabled, isPending, isDisabled, tooltip } = accountToggleState(connection, target);
        return (
            <MenuSection
                aria-label={m.device_sharing_use_on_account()}
                selectionMode="multiple"
                selectedKeys={enabled ? ['use-on-account'] : []}
                onSelectionChange={() => {
                    if (!isDisabled) void toggleAccount(connection, target, !enabled);
                }}
            >
                <MenuItem
                    id="use-on-account"
                    text={m.device_sharing_use_on_account()}
                    icon={<Devices />}
                    shouldCloseOnSelect={false}
                    isDisabled={isDisabled}
                    aria-busy={isPending || undefined}
                    title={tooltip}
                    endAffix={<SwitchIndicator isSelected={enabled} isPending={isPending} />}
                />
            </MenuSection>
        );
    };

    const turnOnRemoteControl = async (connection: BackendConnection) => {
        setTogglingRemote(true);
        try {
            await enableRemoteControl(backends, connection);
        } finally {
            setTogglingRemote(false);
        }
    };

    const turnOffRemoteControl = async (connection: BackendConnection, target: BackendMachineView) => {
        setTogglingRemote(true);
        try {
            await disableRemoteControl(backends, connection, target);
        } finally {
            setTogglingRemote(false);
        }
    };

    const onToggleRemoteControl = async (next: boolean) => {
        if (!cloud || togglingRemote) return;
        if (next && !isConnected(cloud)) {
            openCloudSignInDialog({
                store: backends,
                description: m.desktop_connections_sign_in_to_clowdy_cloud_so_other_devices_can_connect_to_v0({
                    v0: computerPhrase,
                }),
                onSignedIn: turnOnRemoteControl,
            });
            return;
        }
        try {
            if (next) {
                await turnOnRemoteControl(cloud);
            } else if (cloudMachine) {
                const shared = organizationsOf(cloud.id, cloudMachine);
                if (shared.length === 0) {
                    await turnOffRemoteControl(cloud, cloudMachine);
                    return;
                }
                openConfirmModal({
                    title: m.desktop_connections_remote_access_off_title(),
                    message: [m.desktop_connections_remote_access_off_message(), ...leavesOrganizations(shared)].join(
                        ' '
                    ),
                    confirmLabel: m.desktop_connections_remote_access_off_confirm(),
                    destructive: true,
                    errorIn: 'dialog',
                    onConfirm: () => turnOffRemoteControl(cloud, cloudMachine),
                });
            }
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        }
    };

    const confirmRemoveMachine = (connection: BackendConnection, item: BackendMachineView) => {
        openConfirmModal({
            title: m.desktop_connections_confirm_remove({ v0: item.name }),
            message: [
                m.desktop_connections_the_machine_loses_its_access_to_this_backend_and_its_runs_are_stopped_its_data_stays_on_the_backend(),
                ...(item.hasDesktopSession ? [m.desktop_connections_remove_signs_out_app()] : []),
                ...leavesOrganizations(organizationsOf(connection.id, item)),
            ].join(' '),
            confirmLabel: m.desktop_connections_remove_machine(),
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                await unpairMachine(backends, connection, item);
            },
        });
    };

    const renameThisDevice = (target: { connection: BackendConnection; machine: BackendMachineView }) =>
        openRenameThisDeviceDialog(backends, target);

    const canShareThisDevice = thisDeviceTarget && canShare(thisDeviceTarget.connection, thisDeviceTarget.machine);
    const localSettings: DeviceSettingsTarget = {
        daemonId: root?.daemons.primaryId ?? LOCAL_DAEMON_ID,
        name: headline,
        ...(thisDeviceTarget &&
            canRenameThisDevice && {
                rename: { save: next => saveThisDeviceName(backends, thisDeviceTarget, next) },
                access: sharingOf(thisDeviceTarget.connection, thisDeviceTarget.machine, true),
            }),
    };

    const cloudSettings = (connection: BackendConnection, item: BackendMachineView): DeviceSettingsTarget => ({
        daemonId: enrolledDaemonId(connection.id, item.id),
        name: item.name,
        rename: {
            save: async next => {
                await renameMachine(backends, connection, item, next);
            },
        },
        access: sharingOf(connection, item),
    });

    const openSearchedSetting = useEffectEvent((row: DeviceSettingsRow) => {
        if (!root) return;
        const { devices, chosenId } = deviceChoices(root, root.ui.settingsDaemonId);
        const choice = chosenId ? devices.find(device => device.daemonId === chosenId) : devices[0];
        if (!choice) return;

        let target: DeviceSettingsTarget = choice;
        const enrolled = parseEnrolledDaemonId(choice.daemonId);
        const ssh = parseSshDaemonId(choice.daemonId);
        if (choice.daemonId === localSettings.daemonId) {
            target = localSettings;
        } else if (enrolled) {
            const match = ownedMachines.find(
                ({ connection, machine }) =>
                    connection.id === enrolled.connectionId && machine.id === enrolled.machineId
            );
            if (match) target = cloudSettings(match.connection, match.machine);
        } else if (ssh && sshBridge) {
            const environment = sshEnvironments.find(entry => entry.id === ssh.environmentId);
            if (environment) {
                const match = ownedMachines.find(
                    ({ connection, machine }) =>
                        connection.backendId && environment.remoteMachineIds?.[connection.backendId] === machine.id
                );
                target = sshDeviceSettings(
                    sshBridge,
                    environment,
                    match && {
                        ...match,
                        isOwner: true,
                        needsCode: Boolean(
                            match.machine.controllerRequired && match.machine.workspace?.access !== 'owner'
                        ),
                    },
                    match && sharingOf(match.connection, match.machine)
                );
            }
        }
        openDeviceSettingsDialog(root, target, row);
    });

    useEffect(() => {
        if (!settingsSearch) return;
        openSearchedSetting(settingsSearch);
        onSettingsSearchOpened?.();
    }, [settingsSearch, onSettingsSearchOpened]);

    return (
        <SettingsLayout.Page description={m.desktop_machine_page_description()}>
            {root && backends.bridge?.setRemoteDevicesPaused && (
                <SettingsLayout.Card>
                    <WorkPlaceRow
                        bridge={backends.bridge}
                        endsRemoteAccess={remoteMachines.length > 0 && openRemoteAccess(backends).length > 0}
                        sharedOrganizations={[
                            ...new Set(
                                openRemoteAccess(backends).flatMap(({ connection, machine }) =>
                                    organizationsOf(connection.id, machine)
                                )
                            ),
                        ]}
                    />
                </SettingsLayout.Card>
            )}
            {!root?.cloudOnly && (
                <SettingsLayout.Section title={m.desktop_connections_this_device()} searchId="machines.this-device">
                    <SettingsLayout.Card as="section" aria-label={headline}>
                        <SettingsLayout.Block className={styles.computerHeader}>
                            <div className={styles.pairedBadge} aria-hidden>
                                <PlatformIcon size={16} />
                            </div>
                            <div className={styles.computerIdentity}>
                                <DeviceName
                                    name={headline}
                                    onRename={
                                        canRenameThisDevice && thisDeviceTarget
                                            ? () => renameThisDevice(thisDeviceTarget)
                                            : undefined
                                    }
                                />
                                <Text variant="xs" color="secondary">
                                    {[
                                        subtitle,
                                        thisDeviceTarget &&
                                            sharedWithLabel(thisDeviceTarget.connection.id, thisDeviceTarget.machine),
                                    ]
                                        .filter(Boolean)
                                        .join(', ')}
                                </Text>
                            </div>
                            <div className={styles.computerHeaderActions}>
                                {cloudMachine &&
                                    cloud?.backendId &&
                                    cloud.user?.id === cloudMachine.ownerUserId &&
                                    root?.transport && (
                                        <DeviceClientConfirmation
                                            key={JSON.stringify([
                                                cloud.id,
                                                cloud.url,
                                                cloud.backendId,
                                                cloud.user.id,
                                                cloudMachine.id,
                                            ])}
                                            backendId={cloud.backendId}
                                            connectionId={cloud.id}
                                            transport={root.transport}
                                            onReviewRequest={openActiveSessions}
                                        />
                                    )}
                                {(root || thisDeviceTarget) && (
                                    <MenuTrigger>
                                        <Button
                                            variant="filling"
                                            color="secondary"
                                            size="sm"
                                            iconOnly
                                            aria-label={`${headline} actions`}
                                        >
                                            <More size={14} aria-hidden />
                                        </Button>
                                        <Popover placement="bottom end">
                                            <Menu
                                                aria-label={`${headline} actions`}
                                                size="md"
                                                selectionAppearance="control"
                                                onAction={key => {
                                                    if (key === 'settings') {
                                                        openDeviceSettingsDialog(root, localSettings);
                                                    } else if (
                                                        key === 'organizations' &&
                                                        thisDeviceTarget &&
                                                        canShareThisDevice
                                                    ) {
                                                        shareMachine(
                                                            thisDeviceTarget.connection,
                                                            thisDeviceTarget.machine,
                                                            true
                                                        );
                                                    }
                                                }}
                                            >
                                                <MenuItem
                                                    id="settings"
                                                    text={m.desktop_settings_device_section()}
                                                    icon={<Settings />}
                                                />
                                                {canShareThisDevice && (
                                                    <MenuItem
                                                        id="organizations"
                                                        text={m.device_sharing_menu_entry()}
                                                        icon={<Business />}
                                                    />
                                                )}
                                            </Menu>
                                        </Popover>
                                    </MenuTrigger>
                                )}
                            </div>
                        </SettingsLayout.Block>
                        {backends.bridge && cloud && (
                            <>
                                <SettingsLayout.Row
                                    searchId="machines.remote-access"
                                    icon={<Plug size={16} />}
                                    title={m.desktop_connections_remote_access()}
                                    description={m.desktop_connections_remote_access_clients()}
                                >
                                    <Tooltip
                                        content={awayCloud && awayReason(awayCloud)}
                                        isDisabled={!awayCloud}
                                        placement="top"
                                        nonInteractiveTrigger
                                    >
                                        <span style={{ display: 'inline-flex' }}>
                                            <Switch
                                                size="sm"
                                                isPending={togglingRemote}
                                                isDisabled={awayCloud !== undefined}
                                                isSelected={remoteControlOn}
                                                onChange={next => void onToggleRemoteControl(next)}
                                            />
                                        </span>
                                    </Tooltip>
                                </SettingsLayout.Row>
                            </>
                        )}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
            {!remoteDevicesPaused && (hasPairing || hasSsh) && (
                <RemoteDevicesSection connection={confirmationConnection}>
                    {locked => {
                        const visibleMachines = locked
                            ? remoteMachines.filter(({ connection }) => connection.id !== confirmationConnection?.id)
                            : remoteMachines;
                        const canManageCloudUpdates = ({ connection, machine }: PairedMachineRef) =>
                            canManageCloudServerUpdates({ connection, machine, paused: remoteDevicesPaused });
                        const cloudAutoUpdate =
                            ({ connection, machine }: PairedMachineRef) =>
                            async (enabled?: boolean) => {
                                if (root?.remoteDevicesPaused) {
                                    throw new Error(m.desktop_connections_remote_devices_paused());
                                }
                                return cloudServerAutoUpdate(connection.id, machine.id, enabled);
                            };
                        const mergedMachineIds = new Set<string>();
                        const pairedByEnvironmentId = new Map<string, PairedSshMachine>();
                        const unpairTargetsByEnvironmentId = new Map<string, PairedMachineRef[]>();
                        const updateTargetByEnvironmentId = new Map<string, PairedMachineRef>();
                        for (const environment of sshEnvironments) {
                            const ownedTargets = ownedMachines
                                .filter(
                                    ({ connection, machine }) =>
                                        Boolean(connection.backendId) &&
                                        environment.remoteMachineIds?.[connection.backendId!] === machine.id &&
                                        Boolean(connection.user && machine.ownerUserId === connection.user.id)
                                )
                                .map(({ connection, machine }) => ({ connection, machine }));
                            if (ownedTargets.length > 0) unpairTargetsByEnvironmentId.set(environment.id, ownedTargets);

                            const visibleMatches = visibleMachines.filter(
                                ({ connection, machine }) =>
                                    Boolean(connection.backendId) &&
                                    environment.remoteMachineIds?.[connection.backendId!] === machine.id
                            );
                            if (visibleMatches.length === 0) continue;
                            for (const match of visibleMatches) mergedMachineIds.add(match.machine.id);
                            const updateTarget = visibleMatches.find(canManageCloudUpdates);
                            if (updateTarget) updateTargetByEnvironmentId.set(environment.id, updateTarget);
                            const primary = visibleMatches[0]!;
                            const isOwner = Boolean(
                                primary.connection.user && primary.machine.ownerUserId === primary.connection.user.id
                            );
                            const needsCode = Boolean(
                                isOwner &&
                                    primary.machine.controllerRequired &&
                                    primary.machine.workspace?.access !== 'owner'
                            );
                            pairedByEnvironmentId.set(environment.id, {
                                connection: primary.connection,
                                machine: primary.machine,
                                isOwner,
                                needsCode,
                            });
                        }
                        // An SSH row stands for its device on a backend that is away too, without what only the backend can do.
                        for (const { connection, machine } of awayMachines) {
                            const isSsh = sshEnvironments.some(
                                ({ remoteMachineIds }) => remoteMachineIds?.[connection.backendId!] === machine.id
                            );
                            if (isSsh) mergedMachineIds.add(machine.id);
                        }
                        const unmergedMachines = [...visibleMachines, ...awayMachines].filter(
                            ({ machine }) => !mergedMachineIds.has(machine.id)
                        );
                        const remoteEntries = deviceOrder.sort<RemoteDeviceItem>(
                            [
                                ...unmergedMachines.map(
                                    ({ connection, machine: item }): RemoteDeviceItem => ({
                                        kind: 'cloud',
                                        key: `machine:${item.id}`,
                                        orderKeys: [item.id],
                                        name: item.name,
                                        connection,
                                        machine: item,
                                    })
                                ),
                                ...(sshBridge
                                    ? sshEnvironments.map((environment): RemoteDeviceItem => {
                                          const paired = pairedByEnvironmentId.get(environment.id);
                                          const sshKey = `ssh:${environment.id}`;
                                          const orderKeys = [
                                              ...new Set([
                                                  ...(paired ? [paired.machine.id] : []),
                                                  ...Object.values(environment.remoteMachineIds ?? {}),
                                                  sshKey,
                                              ]),
                                          ];
                                          return {
                                              kind: 'ssh',
                                              key: sshKey,
                                              orderKeys,
                                              name: environment.name ?? environment.host,
                                              environment,
                                              paired,
                                              unpairTargets: unpairTargetsByEnvironmentId.get(environment.id),
                                          };
                                      })
                                    : []),
                            ],
                            entry => entry.orderKeys
                        );
                        const hasMachines = remoteEntries.length > 0;
                        const emptyTitle = unreadAway
                            ? awayReason(unreadAway)
                            : (machinesError ?? m.desktop_connections_connect_to_a_machine());
                        const renderRemoteEntry = (entry: RemoteDeviceItem) => {
                            if (entry.kind === 'ssh') {
                                const updateTarget = updateTargetByEnvironmentId.get(entry.environment.id);
                                return (
                                    <RemoteMachineSshRow
                                        bridge={sshBridge!}
                                        environment={entry.environment}
                                        status={remoteEnvironments.statusOf(entry.environment.id)}
                                        paired={entry.paired}
                                        sharedWithLabel={
                                            entry.paired
                                                ? sharedWithLabel(entry.paired.connection.id, entry.paired.machine)
                                                : undefined
                                        }
                                        organizationAccess={
                                            entry.paired?.isOwner
                                                ? sharingOf(entry.paired.connection, entry.paired.machine)
                                                : undefined
                                        }
                                        showShareOrganizations={Boolean(
                                            entry.paired && canShare(entry.paired.connection, entry.paired.machine)
                                        )}
                                        trailingActions={
                                            entry.paired &&
                                            accountActions(entry.paired.connection, entry.paired.machine)
                                        }
                                        accountMenuItem={
                                            entry.paired &&
                                            accountMenuItem(entry.paired.connection, entry.paired.machine)
                                        }
                                        cloudAutoUpdate={updateTarget && cloudAutoUpdate(updateTarget)}
                                        cloudUpdate={
                                            updateTarget &&
                                            cloudServerUpdate(updateTarget.connection.id, updateTarget.machine.id)
                                        }
                                        cloudAutoUpdateKey={
                                            updateTarget && `${updateTarget.connection.id}:${updateTarget.machine.id}`
                                        }
                                        unpairTargets={entry.unpairTargets}
                                        sharedOrganizations={entry.unpairTargets?.flatMap(target =>
                                            organizationsOf(target.connection.id, target.machine)
                                        )}
                                        onConfirmClient={conn => void confirmClient(conn)}
                                        isInstalling={sshState?.installingId === entry.environment.id}
                                        isUpdating={sshState?.updatingId === entry.environment.id}
                                        isUninstalling={sshState?.uninstallingId === entry.environment.id}
                                        isInstallationRunning={
                                            sshState?.installingId !== undefined ||
                                            sshState?.updatingId !== undefined ||
                                            sshState?.uninstallingId !== undefined
                                        }
                                    />
                                );
                            }
                            const { connection, machine: item } = entry;
                            const ItemIcon = systemIcon({ platform: item.platform, distro: item.capabilities?.distro });
                            const away = isAway(connection);
                            const canControl = item.workspace?.access === 'owner';
                            const isOwner = Boolean(
                                !away && connection.user && item.ownerUserId === connection.user.id
                            );
                            const target = { connection, machine: item };
                            const autoUpdate = canManageCloudUpdates(target) ? cloudAutoUpdate(target) : undefined;
                            const needsCode = Boolean(isOwner && item.controllerRequired && !canControl);
                            const details = [
                                away ? awayReason(connection) : cloudMachineDescription(item, now),
                                away ? undefined : sharedWithLabel(connection.id, item),
                                needsCode ? m.web_confirm_this_client() : undefined,
                            ]
                                .filter(Boolean)
                                .join(', ');

                            return (
                                <SettingsLayout.Card
                                    divided={false}
                                    className={styles.pairedRow}
                                    aria-label={item.name}
                                    data-settings-search-id={`machines.machine.${item.id}`}
                                >
                                    <div className={styles.pairedDevice}>
                                        <div className={styles.pairedBadge} aria-hidden>
                                            <ItemIcon size={16} />
                                        </div>
                                        <div className={styles.pairedIdentity}>
                                            <DeviceName
                                                name={item.name}
                                                onRename={
                                                    isOwner
                                                        ? () => openRenameMachineDialog(backends, connection, item)
                                                        : undefined
                                                }
                                            />
                                            <Text variant="xs" color="secondary" truncate>
                                                {details}
                                            </Text>
                                        </div>
                                    </div>
                                    <div className={styles.pairedMeta}>
                                        {!away && (
                                            <Chip tone={item.online ? 'success' : 'neutral'} size="sm" shape="pill">
                                                {item.online
                                                    ? m.desktop_connections_online()
                                                    : m.desktop_conversation_offline()}
                                            </Chip>
                                        )}
                                        {accountActions(connection, item)}
                                        {needsCode && (
                                            <Button
                                                variant="bordered"
                                                color="secondary"
                                                size="sm"
                                                onPress={() => void confirmClient(connection)}
                                            >
                                                {m.web_enter_confirmation_code()}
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
                                                <Popover placement="bottom end">
                                                    <Menu
                                                        aria-label={`${item.name} actions`}
                                                        size="md"
                                                        selectionAppearance="control"
                                                        onAction={key => {
                                                            if (key === 'use-on-account') return;
                                                            if (key === 'organizations') {
                                                                shareMachine(connection, item);
                                                            } else if (key === 'settings') {
                                                                openDeviceSettingsDialog(
                                                                    root,
                                                                    cloudSettings(connection, item)
                                                                );
                                                            } else if (key === 'remove') {
                                                                confirmRemoveMachine(connection, item);
                                                            }
                                                        }}
                                                    >
                                                        {autoUpdate && (
                                                            <>
                                                                <ServerUpdateMenuSection
                                                                    targetKey={`cloud:${connection.id}:${item.id}`}
                                                                    request={cloudServerUpdate(connection.id, item.id)}
                                                                />
                                                                <ServerAutoUpdateMenuSection
                                                                    targetKey={`${connection.id}:${item.id}`}
                                                                    request={autoUpdate}
                                                                />
                                                                <MenuSeparator />
                                                            </>
                                                        )}
                                                        {accountMenuItem(connection, item)}
                                                        <MenuItem
                                                            id="settings"
                                                            text={m.desktop_settings_device_section()}
                                                            icon={<Settings />}
                                                        />
                                                        {canShare(connection, item) && (
                                                            <MenuItem
                                                                id="organizations"
                                                                text={m.device_sharing_menu_entry()}
                                                                icon={<Business />}
                                                            />
                                                        )}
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
                        };
                        return (
                            <>
                                {sshReadFailed && sshEnvironments.length === 0 && (
                                    <Text variant="xs" color="danger" role="alert">
                                        {m.desktop_connections_couldn_t_read_saved_ssh_machines()}
                                    </Text>
                                )}
                                {!locked && !hasMachines && isReadingMachines && (
                                    <SettingsLayout.Loading label={m.desktop_settings_copy_loading()} />
                                )}
                                {!locked && !hasMachines && !isReadingMachines && (
                                    <SettingsLayout.Card divided={false} className={styles.pairEmptyCard}>
                                        <Desktop size={20} className={styles.pairEmptyIcon} aria-hidden />
                                        <Text variant="md" weight="medium">
                                            {emptyTitle}
                                        </Text>
                                        <Text variant="xs" color="secondary">
                                            {unreadAway || machinesError
                                                ? m.desktop_connections_devices_show_when_back()
                                                : hasPairing && hasSsh
                                                  ? m.desktop_connections_run_agents_on_another_mac_windows_or_linux_machine_via_cloud_or_ssh()
                                                  : hasPairing
                                                    ? m.desktop_connections_run_agents_on_another_mac_windows_or_linux_machine_via_cloud()
                                                    : m.desktop_connections_run_agents_on_another_linux_machine_via_ssh()}
                                        </Text>
                                        <Button
                                            variant="ghost"
                                            color="secondary"
                                            size="sm"
                                            className={styles.pairEmptyAction}
                                            onPress={() => connectOtherMachine()}
                                        >
                                            {m.desktop_connections_connect_machine()}
                                        </Button>
                                    </SettingsLayout.Card>
                                )}
                                {hasMachines &&
                                    (remoteEntries.length > 1 ? (
                                        <SortableList
                                            className={styles.machinesSortableList}
                                            aria-label={m.desktop_connections_remote_machines()}
                                            items={remoteEntries}
                                            getKey={entry => entry.key}
                                            getTextValue={entry => entry.name}
                                            getDragHandleOptions={() => ({
                                                variant: 'surface',
                                                edgeOffset: '10',
                                                alignment: 'top',
                                            })}
                                            onChange={items =>
                                                deviceOrder.setOrder(
                                                    items.map(entry => ({
                                                        primaryKey: entry.orderKeys[0]!,
                                                        aliases: entry.orderKeys.slice(1),
                                                    }))
                                                )
                                            }
                                        >
                                            {entry => renderRemoteEntry(entry)}
                                        </SortableList>
                                    ) : (
                                        <div
                                            role="list"
                                            className={styles.machinesList}
                                            aria-label={m.desktop_connections_remote_machines()}
                                        >
                                            <div key={remoteEntries[0]!.key} role="listitem">
                                                {renderRemoteEntry(remoteEntries[0]!)}
                                            </div>
                                        </div>
                                    ))}
                                {(locked ? hasSsh : hasMachines) && (
                                    <SettingsLayout.ListActions>
                                        <Button
                                            color="contrast"
                                            size="sm"
                                            onPress={() => connectOtherMachine(undefined, locked)}
                                        >
                                            <Plus size={14} aria-hidden="true" />
                                            {m.desktop_connections_connect_machine()}
                                        </Button>
                                    </SettingsLayout.ListActions>
                                )}
                            </>
                        );
                    }}
                </RemoteDevicesSection>
            )}
        </SettingsLayout.Page>
    );
});
