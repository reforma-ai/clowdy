import { Menu, MenuItem, MenuSeparator } from '@clowdy/components/List';
import { PopoverScroll } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { EditPen, EyeOff, LinkBroken, NewChat, Plug, Refresh, Settings } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { parseEnrolledDaemonId, parseSshDaemonId } from '../../bridge/daemons';
import { type ProjectState, useProjectUi, useRootStore } from '../../stores';
import { hasWorkingChatsInProjectState } from '../../stores/RootStore';
import { backends } from '../backends/backendsStore';
import { canManageCloudServerUpdates, findLocalMachineTarget } from '../backends/backendsView';
import {
    openRenameDeviceDialog,
    openRenameMachineDialog,
    openRenameThisDeviceDialog,
} from '../backends/RenameMachineDialog';
import { cloudServerUpdate, ServerUpdateMenuSection } from '../backends/ServerAutoUpdateMenu';
import { fallbackNewChatWorkspace, newChatDefaults } from '../chats/newChatDefaults';
import { fieldsOf, inputOf, NAME_MAX_LENGTH } from '../remote/environmentFields';
import { reasonOf } from '../remote/remoteActions';
import { remoteEnvironments } from '../remote/remoteStore';
import { showsDeviceHeader } from './hiddenFoldersView';

import type { DaemonEntryStatus } from '../../daemon/registry';

export interface DeviceMenuProps {
    daemonId: string;
    machineName: string;
    status: DaemonEntryStatus;
    project: ProjectState;
    deviceState?: ProjectState;
    onClose: () => void;
}

/** Actions for one device section header in the sidebar: new chat on that device, rename, connection lifecycle, server updates, and Device settings. */
export const DeviceMenu = observer(function DeviceMenu({
    daemonId,
    machineName,
    status,
    project,
    deviceState,
    onClose,
}: DeviceMenuProps) {
    const root = useRootStore();
    const ui = useProjectUi();

    const isLocal = daemonId === root.daemons.primaryId;
    const ssh = parseSshDaemonId(daemonId);
    const parsed = isLocal ? undefined : parseEnrolledDaemonId(daemonId);
    const connection = parsed ? backends.connectionOf(parsed.connectionId) : undefined;
    const machine = parsed
        ? backends.directories.get(parsed.connectionId)?.machines.find(candidate => candidate.id === parsed.machineId)
        : undefined;
    const isMachineOwner = Boolean(ssh || (connection?.user && machine && machine.ownerUserId === connection.user.id));

    const sshBridge = root.isWebPage ? undefined : remoteEnvironments.bridge;
    const sshEnvironment =
        sshBridge && ssh
            ? remoteEnvironments.environments.find(env => env.id === ssh.environmentId)
            : sshBridge && parsed
              ? remoteEnvironments.environments.find(env =>
                    connection?.backendId
                        ? env.remoteMachineIds?.[connection.backendId] === parsed.machineId
                        : Object.values(env.remoteMachineIds ?? {}).includes(parsed.machineId)
                )
              : undefined;
    const sshStatus = sshEnvironment ? remoteEnvironments.statusOf(sshEnvironment.id) : undefined;

    const localTarget = isLocal
        ? findLocalMachineTarget({
              activeRemote: backends.activeRemote,
              connected: backends.connected,
              directories: backends.directories,
              memberships: backends.worker.memberships,
          })
        : undefined;

    const canNewChat = status === 'connected' && Boolean(deviceState) && !(root.remoteDevicesPaused && !isLocal);

    const startNewChatHere = () => {
        if (!deviceState) return;
        if (newChatDefaults.worktree === 'last') {
            const remembered = root.lastSpaceChatPlace(project.id);
            if (remembered?.binding?.daemonId === daemonId) {
                ui.openDraft([], remembered.folderId, remembered.workspace, null, daemonId, {
                    automaticWorkspace: remembered.workspace?.mode === 'new',
                });
                return;
            }
        }
        const workspace = fallbackNewChatWorkspace();
        ui.openDraft([], null, workspace, null, daemonId, {
            automaticWorkspace: workspace?.mode === 'new',
        });
    };

    const renameAction = (() => {
        if (isLocal) {
            if (!localTarget) return undefined;
            const ownsLocal =
                !localTarget.connection.user || localTarget.machine.ownerUserId === localTarget.connection.user.id;
            return ownsLocal ? () => openRenameThisDeviceDialog(backends, localTarget) : undefined;
        }
        if (sshBridge && sshEnvironment) {
            const pairedNeedsCode = Boolean(
                isMachineOwner && machine?.controllerRequired && machine.workspace?.access !== 'owner'
            );
            const canRenameSsh = !machine || (isMachineOwner && !pairedNeedsCode);
            if (!canRenameSsh) return undefined;
            const saveSshName = async (name: string) => {
                const current =
                    remoteEnvironments.environments.find(item => item.id === sshEnvironment.id) ?? sshEnvironment;
                await sshBridge.save({ ...inputOf(fieldsOf(current), current.id), name });
            };
            if (connection && machine) {
                return () =>
                    openRenameMachineDialog(backends, connection, machine, {
                        maxLength: NAME_MAX_LENGTH,
                        onRenamed: saveSshName,
                    });
            }
            return () => openRenameDeviceDialog(sshEnvironment.name, saveSshName, NAME_MAX_LENGTH);
        }
        if (connection && machine && isMachineOwner) {
            return () => openRenameMachineDialog(backends, connection, machine);
        }
        return undefined;
    })();

    const sshState = sshStatus?.state;
    const sshLive = sshState === 'connected' || sshState === 'connecting' || sshState === 'reconnecting';
    const sshRetryable = sshState === 'failed' && sshStatus?.failure !== 'host-key-changed';
    const daemonDown = status === 'offline' || status === 'failed' || status === 'unavailable';

    const connectionAction = (() => {
        if (isLocal) return undefined;
        if (sshBridge && sshEnvironment && sshStatus) {
            if (sshLive && !daemonDown) {
                return {
                    id: 'disconnect',
                    text: m.desktop_connections_disconnect(),
                    icon: <LinkBroken />,
                    isDisabled: false,
                    run: () => {
                        void sshBridge
                            .disconnect(sshEnvironment.id)
                            .catch(error => toast.error({ message: reasonOf(error) }));
                    },
                };
            }
            if (sshRetryable || (sshLive && daemonDown) || (sshState === 'idle' && daemonDown)) {
                return {
                    id: 'reconnect',
                    text: m.desktop_connections_reconnect(),
                    icon: <Refresh />,
                    isDisabled: root.remoteDevicesPaused,
                    run: () => {
                        if (!sshLive) {
                            void sshBridge
                                .connect(sshEnvironment.id)
                                .catch(error => toast.error({ message: reasonOf(error) }));
                        }
                        void root.retryEnrolledDaemon(daemonId, project.id);
                    },
                };
            }
            if (sshState === 'idle') {
                return {
                    id: 'connect',
                    text: m.desktop_connections_connect(),
                    icon: <Plug />,
                    isDisabled: root.remoteDevicesPaused,
                    run: () => {
                        void sshBridge
                            .connect(sshEnvironment.id)
                            .catch(error => toast.error({ message: reasonOf(error) }));
                    },
                };
            }
            return undefined;
        }
        if (daemonDown || status === 'connecting') {
            return {
                id: 'reconnect',
                text: m.desktop_connections_reconnect(),
                icon: <Refresh />,
                isDisabled: status === 'connecting' || root.remoteDevicesPaused,
                run: () => {
                    void root.retryEnrolledDaemon(daemonId, project.id);
                },
            };
        }
        return undefined;
    })();

    const sshManagedUpdate =
        !root.remoteDevicesPaused &&
        sshBridge &&
        sshEnvironment &&
        sshState === 'connected' &&
        sshBridge.checkServerUpdate &&
        sshBridge.applyServerUpdate
            ? {
                  targetKey: `device:${sshEnvironment.id}:${sshState}`,
                  request: {
                      check: (statusOnly?: boolean) => sshBridge.checkServerUpdate!(sshEnvironment.id, statusOnly),
                      apply: (version: number) => sshBridge.applyServerUpdate!(sshEnvironment.id, version),
                  },
              }
            : undefined;
    const cloudUpdate =
        !sshManagedUpdate &&
        connection &&
        machine &&
        canManageCloudServerUpdates({ connection, machine, paused: root.remoteDevicesPaused })
            ? {
                  targetKey: `cloud:${connection.id}:${machine.id}`,
                  request: cloudServerUpdate(connection.id, machine.id),
              }
            : undefined;
    const serverUpdate = sshManagedUpdate ?? cloudUpdate;
    const legacySshUpdate = Boolean(
        !root.remoteDevicesPaused &&
            !serverUpdate &&
            sshBridge &&
            sshEnvironment &&
            sshState === 'connected' &&
            sshEnvironment.transport !== 'direct'
    );

    const runLegacySshUpdate = async () => {
        if (!sshBridge || !sshEnvironment) return;
        let result: { version: number; available: boolean };
        const checking = toast.progress({
            title: m.desktop_connections_check_for_server_updates(),
            icon: Refresh,
            initialValue: null,
        });
        try {
            result = await sshBridge.checkUpdate(sshEnvironment.id);
            remoteEnvironments.setUpdateCheck(sshEnvironment.id, result);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
            return;
        } finally {
            checking.close();
        }
        if (!result.available) {
            toast.success({
                message: m.desktop_connections_server_v0_is_up_to_date({ v0: result.version }),
            });
            return;
        }
        const updating = toast.progress({
            title: m.desktop_connections_updating_server(),
            icon: Refresh,
            initialValue: null,
        });
        try {
            await sshBridge.update(sshEnvironment.id);
            remoteEnvironments.setUpdateCheck(sshEnvironment.id, undefined);
            toast.info({ message: m.desktop_connections_updating_server() });
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            updating.close();
        }
    };

    const canHideDevice = showsDeviceHeader(root.cloudOnly, { isLocal });
    const hasWorkingChats =
        canHideDevice &&
        status === 'connected' &&
        (hasWorkingChatsInProjectState(deviceState) || root.hasWorkingChatsOnDevice(daemonId, project.id));

    const hideDevice = () => {
        root.setDeviceHidden(project.id, daemonId, true);
        toast.info({
            message: m.desktop_space_device_hidden_notice({ name: machineName }),
            action: {
                label: m.desktop_conversation_undo(),
                onPress: () => root.setDeviceHidden(project.id, daemonId, false),
            },
        });
    };

    const settingsTargetId = isLocal
        ? root.cloudOnly
            ? undefined
            : 'machines.this-device'
        : sshEnvironment && !(isMachineOwner && machine?.controllerRequired)
          ? `machines.ssh.${sshEnvironment.id}`
          : parsed && isMachineOwner && machine?.controllerRequired
            ? `machines.machine.${parsed.machineId}`
            : undefined;

    return (
        <PopoverScroll>
            <Menu
                aria-label={`${machineName} ${m.desktop_connections_device_actions()}`}
                size="sm"
                onAction={key => {
                    if (key === 'server-update') return;
                    onClose();
                    if (key === 'new-chat') startNewChatHere();
                    else if (key === 'rename') renameAction?.();
                    else if (key === 'connect' || key === 'disconnect' || key === 'reconnect') connectionAction?.run();
                    else if (key === 'legacy-update') void runLegacySshUpdate();
                    else if (key === 'hide') hideDevice();
                    else if (key === 'settings') root.ui.openDeviceSettings(settingsTargetId);
                }}
            >
                <MenuItem
                    id="new-chat"
                    icon={<NewChat />}
                    text={m.desktop_conversation_new_chat()}
                    isDisabled={!canNewChat}
                />
                {renameAction && <MenuItem id="rename" icon={<EditPen />} text={m.common_rename()} />}
                {connectionAction && (
                    <MenuItem
                        id={connectionAction.id}
                        icon={connectionAction.icon}
                        text={connectionAction.text}
                        isDisabled={connectionAction.isDisabled}
                    />
                )}
                {serverUpdate && <ServerUpdateMenuSection {...serverUpdate} onClose={onClose} />}
                {legacySshUpdate && (
                    <MenuItem
                        id="legacy-update"
                        icon={<Refresh />}
                        text={m.desktop_connections_check_for_server_updates()}
                    />
                )}
                {canHideDevice && (
                    <MenuItem
                        id="hide"
                        icon={<EyeOff />}
                        text={m.desktop_space_device_hide()}
                        isDisabled={hasWorkingChats}
                        title={hasWorkingChats ? m.desktop_space_device_hide_active_chats() : undefined}
                    />
                )}
                <MenuSeparator />
                <MenuItem id="settings" icon={<Settings />} text={m.desktop_settings_device_section()} />
            </Menu>
        </PopoverScroll>
    );
});
