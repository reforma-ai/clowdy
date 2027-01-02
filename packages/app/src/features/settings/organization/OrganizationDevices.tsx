import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FormField } from '@clowdy/components/FormField';
import {
    GridList,
    GridListItem,
    ListBoxItem,
    Menu,
    MenuItem,
    MenuTrigger,
    RowActionButton,
    RowControls,
} from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { EditPen, More, Trash } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import { listOrganizationMachines, removeResourceAccess, setResourceAccess } from '../../backends/backendActions';
import { backends as defaultBackends } from '../../backends/backendsStore';
import { openClientTrustConfirmation } from '../../backends/ClientTrustNotice';
import { systemIcon } from '../../backends/DeviceIcon';
import { reasonOf } from '../../remote/remoteActions';
import styles from './Organization.module.css';
import { DeviceReadinessDetails, DeviceReadinessSummary } from './OrganizationDeviceReadiness';
import { openResourceAccessDialog, ResourceAccessFields, resourceAccessSummary } from './ResourceAccessDialog';

import type { BackendMachineView, BackendOrganizationMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../../bridge/backends';
import type { Backends } from '../../backends/backendsStore';
import type { ResourceAccessMembers, ResourceAccessValue } from './ResourceAccessDialog';

export const OrganizationDevices = observer(function OrganizationDevices({
    teamId,
    organizationName,
    isAdmin,
}: {
    teamId: string;
    organizationName: string;
    isAdmin: boolean;
}) {
    const root = useRootStore();
    const { webAuth } = root;
    const backends = root.backends ?? defaultBackends;
    const connection = (webAuth && backends.connectionOfBackend(webAuth.session.backendId)) ?? backends.activeRemote;
    const [machines, setMachines] = useState<BackendOrganizationMachineView[]>();
    const [error, setError] = useState('');
    const generation = useRef(0);
    const load = useCallback(async () => {
        const current = ++generation.current;
        if (!connection) {
            setMachines(undefined);
            setError(m.org_devices_load_failed());
            return;
        }
        try {
            const result = await listOrganizationMachines(backends, connection, teamId);
            if (current !== generation.current) return;
            setMachines(result);
            setError('');
        } catch {
            if (current !== generation.current) return;
            setError(m.org_devices_load_failed());
        }
    }, [backends, connection, teamId]);
    useEffect(() => {
        setMachines(undefined);
        if (isAdmin && connection) void backends.refreshDirectory(connection);
        void load();
        return () => {
            ++generation.current;
        };
    }, [load, backends, connection, isAdmin]);
    const loadMembers = useCallback(() => {
        if (!connection) return Promise.reject(new Error(m.org_devices_load_failed()));
        return backends.request<ResourceAccessMembers>(
            connection.id,
            'GET',
            `/v1/members?teamId=${encodeURIComponent(teamId)}`
        );
    }, [backends, connection, teamId]);
    const owned =
        connection && machines && !error
            ? (backends.directories.get(connection.id)?.machines ?? []).filter(
                  machine =>
                      machine.ownerUserId === connection.user?.id &&
                      machine.controllerRequired === true &&
                      !machines?.some(attached => attached.id === machine.id)
              )
            : [];
    const refresh = async () => {
        if (connection) await backends.refreshDirectory(connection);
        await load();
    };
    const edit = (machine: BackendOrganizationMachineView) => {
        if (!connection || !isAdmin) return;
        openResourceAccessDialog({
            title: m.org_devices_edit_title(),
            teamId,
            organizationName,
            resourceTitle: machine.name,
            resourceType: 'machine',
            resourceId: machine.id,
            initialMode: machine.share.mode,
            initialUserIds: machine.share.userIds,
            ownerUserId: machine.ownerUserId,
            isOwn: machine.ownerUserId === connection.user?.id,
            loadMembers,
            details: (
                <DeviceReadinessDetails
                    backends={backends}
                    connection={connection}
                    teamId={teamId}
                    machineId={machine.id}
                />
            ),
            onSave: async input => {
                await setResourceAccess(backends, connection, teamId, 'machine', machine.id, input);
                await refresh();
            },
        });
    };
    const remove = (machine: BackendOrganizationMachineView) => {
        if (!connection || !isAdmin) return;
        openConfirmModal({
            title: m.desktop_remove_name({ name: machine.name }),
            message: m.org_devices_remove_description({ organization: organizationName }),
            confirmLabel: m.common_remove(),
            destructive: true,
            initialFocus: 'cancel',
            errorIn: 'dialog',
            onConfirm: async () => {
                await removeResourceAccess(backends, connection, teamId, 'machine', machine.id);
                await refresh();
            },
        });
    };
    const add =
        isAdmin && connection && owned.length > 0 ? (
            <Button
                variant="filled"
                color="contrast"
                size="sm"
                onPress={() =>
                    openFormDialog({
                        width: 440,
                        component: (
                            <AddOrganizationDeviceDialog
                                store={backends}
                                connection={connection}
                                teamId={teamId}
                                machines={owned}
                                loadMembers={loadMembers}
                                onSaved={refresh}
                            />
                        ),
                    })
                }
            >
                {m.org_devices_add()}
            </Button>
        ) : undefined;
    return (
        <SettingsLayout.Section title={m.org_devices_title()}>
            {error && (
                <div className={styles.state}>
                    <Text role="alert" color="danger">
                        {error}
                    </Text>
                    <Button variant="bordered" size="sm" onPress={() => void load()}>
                        {m.common_retry()}
                    </Button>
                </div>
            )}
            {machines?.length ? (
                <SettingsLayout.Card divided={false} className={styles.deviceCard}>
                    <GridList
                        keyboardNavigationBehavior="tab"
                        dependencies={[isAdmin, connection?.user?.id]}
                        aria-label={m.org_devices_title()}
                        className={styles.deviceList}
                        items={machines}
                    >
                        {machine => {
                            const Icon = systemIcon({
                                platform: machine.platform,
                                distro: machine.capabilities?.distro,
                            });
                            const isOwn = machine.ownerUserId === connection?.user?.id;
                            const canUse = machine.share.canUse || isOwn;
                            const needsClientTrust =
                                canUse &&
                                machine.controllerRequired &&
                                machine.workspace?.access === 'none' &&
                                Boolean(connection);
                            return (
                                <GridListItem
                                    id={machine.id}
                                    textValue={machine.name}
                                    onAction={isAdmin ? () => edit(machine) : undefined}
                                    data-settings-action-row
                                >
                                    <Slot as="div" slot="label">
                                        <SettingsLayout.Row
                                            className={styles.deviceRow}
                                            icon={
                                                <span className={styles.mark}>
                                                    <Icon aria-hidden />
                                                </span>
                                            }
                                            title={
                                                <span className={styles.name}>
                                                    <Text variant="sm" weight="medium" wrap="anywhere">
                                                        {machine.name}
                                                    </Text>
                                                    <Text variant="sm" color="secondary" wrap="anywhere">
                                                        {machine.ownerName ?? machine.ownerUserId}
                                                    </Text>
                                                </span>
                                            }
                                            description={
                                                <span className={styles.deviceMetadata}>
                                                    {isAdmin && (
                                                        <span>
                                                            {resourceAccessSummary(
                                                                machine.share.mode,
                                                                machine.share.userIds
                                                            )}
                                                        </span>
                                                    )}
                                                    <Chip size="xs" tone={machine.online ? 'success' : 'neutral'}>
                                                        {machine.online
                                                            ? m.desktop_connections_online()
                                                            : m.desktop_conversation_offline()}
                                                    </Chip>
                                                    {!machine.controllerRequired && (
                                                        <Text variant="sm" color="warning">
                                                            {m.org_devices_remote_off()}
                                                        </Text>
                                                    )}
                                                    {isAdmin && connection && (
                                                        <DeviceReadinessSummary
                                                            // Who may use the device is part of the answer, so a change asks again.
                                                            key={`${machine.online} ${machine.share.mode} ${machine.share.userIds}`}
                                                            backends={backends}
                                                            connection={connection}
                                                            teamId={teamId}
                                                            machineId={machine.id}
                                                        />
                                                    )}
                                                </span>
                                            }
                                        >
                                            {(needsClientTrust || isAdmin) && (
                                                <div className={styles.deviceActions}>
                                                    {needsClientTrust && connection && (
                                                        <RowControls>
                                                            <Button
                                                                variant="bordered"
                                                                size="sm"
                                                                onPress={() =>
                                                                    openClientTrustConfirmation(
                                                                        backends,
                                                                        connection,
                                                                        () => void refresh()
                                                                    )
                                                                }
                                                            >
                                                                {m.web_confirm_this_client()}
                                                            </Button>
                                                        </RowControls>
                                                    )}
                                                    {isAdmin && (
                                                        <OrganizationDeviceMenu
                                                            deviceName={machine.name}
                                                            onEdit={() => edit(machine)}
                                                            onRemove={() => remove(machine)}
                                                        />
                                                    )}
                                                </div>
                                            )}
                                        </SettingsLayout.Row>
                                    </Slot>
                                </GridListItem>
                            );
                        }}
                    </GridList>
                </SettingsLayout.Card>
            ) : machines ? (
                <SettingsLayout.EmptyCard label={isAdmin ? m.org_devices_empty() : m.org_devices_member_empty()} />
            ) : (
                !error && <SettingsLayout.Loading />
            )}
            {add && <SettingsLayout.ListActions>{add}</SettingsLayout.ListActions>}
        </SettingsLayout.Section>
    );
});

function OrganizationDeviceMenu({
    deviceName,
    onEdit,
    onRemove,
}: {
    deviceName: string;
    onEdit: () => void;
    onRemove: () => void;
}) {
    const label = m.org_devices_actions({ device: deviceName });
    return (
        <SettingsLayout.RowActions className={styles.deviceMenu}>
            <RowControls>
                <MenuTrigger>
                    <RowActionButton size="sm" label={label} icon={<More aria-hidden />} />
                    <Popover placement="bottom end">
                        <Menu aria-label={label}>
                            <MenuItem
                                id="edit"
                                text={m.org_devices_edit()}
                                icon={<EditPen aria-hidden />}
                                onAction={onEdit}
                            />
                            <MenuItem
                                id="remove"
                                text={m.common_remove()}
                                icon={<Trash aria-hidden />}
                                isDanger
                                onAction={onRemove}
                            />
                        </Menu>
                    </Popover>
                </MenuTrigger>
            </RowControls>
        </SettingsLayout.RowActions>
    );
}

function AddOrganizationDeviceDialog({
    store,
    connection,
    teamId,
    machines,
    loadMembers,
    onSaved,
}: {
    store: Backends;
    connection: BackendConnection;
    teamId: string;
    machines: BackendMachineView[];
    loadMembers: () => Promise<ResourceAccessMembers>;
    onSaved: () => Promise<void>;
}) {
    const { modal } = useModalContext();
    const [machineId, setMachineId] = useState(machines[0]?.id);
    const [value, setValue] = useState<ResourceAccessValue>({ mode: 'automations', userIds: [] });
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const save = async () => {
        if (!machineId || pending) return;
        setPending(true);
        setError('');
        modal.setDismissable(false);
        try {
            await setResourceAccess(store, connection, teamId, 'machine', machineId, {
                mode: value.mode,
                userIds: value.mode === 'selected' ? value.userIds : [],
            });
            await onSaved();
            modal.cancel();
        } catch (cause) {
            setError(reasonOf(cause));
        } finally {
            setPending(false);
            modal.setDismissable(true);
        }
    };
    const machine = machines.find(item => item.id === machineId);
    return (
        <DialogLayout
            title={m.org_devices_add()}
            onSubmit={() => void save()}
            actions={
                <Button type="submit" color="contrast" isPending={pending} isDisabled={!machineId}>
                    {m.org_devices_add()}
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.org_devices_choose()}</FormField.Label>
                <Select
                    aria-label={m.org_devices_choose()}
                    selectedKey={machineId}
                    isDisabled={pending}
                    items={machines}
                    onSelectionChange={(key: unknown) => setMachineId(String(key))}
                >
                    {item => <ListBoxItem id={item.id}>{item.name}</ListBoxItem>}
                </Select>
            </FormField>
            {machine && !machine.controllerRequired && (
                <Text variant="sm" color="warning">
                    {m.org_devices_remote_off()}
                </Text>
            )}
            <ResourceAccessFields
                teamId={teamId}
                value={value}
                onChange={setValue}
                loadMembers={loadMembers}
                ownerUserId={machine?.ownerUserId}
                // Only the user's own devices are offered here.
                isOwn
                isDisabled={pending}
            />
            {error && (
                <Text role="alert" color="danger">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
