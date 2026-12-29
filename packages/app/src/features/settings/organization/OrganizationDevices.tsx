import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FormField } from '@clowdy/components/FormField';
import { GridList, GridListItem, ListBoxItem, RowControls } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useId, useRef, useState } from 'react';

import { useRootStore } from '../../../stores';
import {
    listOrganizationMachines,
    removeResourceAccess,
    setAccountMachinePreference,
    setResourceAccess,
} from '../../backends/backendActions';
import { backends as defaultBackends } from '../../backends/backendsStore';
import { openClientTrustConfirmation } from '../../backends/ClientTrustNotice';
import { systemIcon } from '../../backends/DeviceIcon';
import { reasonOf } from '../../remote/remoteActions';
import styles from './Organization.module.css';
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
    const toggleId = useId();
    const { webAuth } = root;
    const backends = root.backends ?? defaultBackends;
    const connection = (webAuth && backends.connectionOfBackend(webAuth.session.backendId)) ?? backends.activeRemote;
    const [machines, setMachines] = useState<BackendOrganizationMachineView[]>();
    const [error, setError] = useState('');
    const [pending, setPending] = useState<string>();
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
        setPending(undefined);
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
    const toggle = async (machine: BackendOrganizationMachineView, enabled: boolean) => {
        if (!connection || pending) return;
        setPending(machine.id);
        const current = generation.current;
        setError('');
        try {
            await setAccountMachinePreference(backends, connection, machine.id, enabled);
            if (current !== generation.current) return;
            setMachines(current =>
                current?.map(item => (item.id === machine.id ? { ...item, accountEnabled: enabled } : item))
            );
        } catch (cause) {
            if (current === generation.current) setError(reasonOf(cause));
        } finally {
            if (current === generation.current) setPending(undefined);
        }
    };
    const access = (machine: BackendOrganizationMachineView) => {
        if (!connection) return;
        openResourceAccessDialog({
            teamId,
            organizationName,
            resourceTitle: machine.name,
            resourceType: 'machine',
            resourceId: machine.id,
            initialMode: machine.share.mode,
            initialUserIds: machine.share.userIds,
            ownerUserId: machine.ownerUserId,
            loadMembers,
            onSave: async input => {
                await setResourceAccess(backends, connection, teamId, 'machine', machine.id, input);
                await refresh();
            },
            onDetach: async () => {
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
                        dependencies={[pending, isAdmin]}
                        aria-label={m.org_devices_title()}
                        className={styles.deviceList}
                        items={machines}
                    >
                        {machine => {
                            const Icon = systemIcon({
                                platform: machine.platform,
                                distro: machine.capabilities?.distro,
                            });
                            const canUse = machine.share.canUse || machine.ownerUserId === connection?.user?.id;
                            return (
                                <GridListItem id={machine.id} textValue={machine.name}>
                                    <Slot as="div" slot="label">
                                        <SettingsLayout.Row
                                            icon={
                                                <span className={styles.mark}>
                                                    <Icon aria-hidden />
                                                </span>
                                            }
                                            title={machine.name}
                                            description={
                                                <span className={styles.deviceMetadata}>
                                                    <span>{machine.ownerName ?? machine.ownerUserId}</span>
                                                    <Chip size="xs" tone={machine.online ? 'success' : 'neutral'}>
                                                        {machine.online
                                                            ? m.desktop_connections_online()
                                                            : m.desktop_conversation_offline()}
                                                    </Chip>
                                                    {isAdmin && (
                                                        <span>
                                                            {resourceAccessSummary(
                                                                machine.share.mode,
                                                                machine.share.userIds
                                                            )}
                                                        </span>
                                                    )}
                                                    {!machine.controllerRequired && (
                                                        <Text variant="sm" color="warning">
                                                            {m.org_devices_remote_off()}
                                                        </Text>
                                                    )}
                                                </span>
                                            }
                                        >
                                            <RowControls className={styles.deviceActions}>
                                                {canUse && (
                                                    <Tooltip
                                                        content={m.device_sharing_use_account_tooltip()}
                                                        placement="top"
                                                        nonInteractiveTrigger
                                                    >
                                                        <span style={{ display: 'inline-flex' }}>
                                                            <Switch
                                                                aria-labelledby={`${toggleId}-${machine.id}`}
                                                                aria-label={`${m.org_devices_use()}: ${machine.name}`}
                                                                isSelected={machine.accountEnabled !== false}
                                                                isDisabled={Boolean(pending)}
                                                                onChange={enabled => void toggle(machine, enabled)}
                                                            >
                                                                <span id={`${toggleId}-${machine.id}`}>
                                                                    {m.org_devices_use()}
                                                                </span>
                                                            </Switch>
                                                        </span>
                                                    </Tooltip>
                                                )}
                                                {canUse &&
                                                    machine.controllerRequired &&
                                                    machine.workspace?.access === 'none' &&
                                                    connection && (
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
                                                    )}
                                                {isAdmin && (
                                                    <Button
                                                        variant="bordered"
                                                        size="sm"
                                                        onPress={() => access(machine)}
                                                    >
                                                        {m.org_devices_access()}
                                                    </Button>
                                                )}
                                            </RowControls>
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
                !error && (
                    <Text role="status" color="secondary">
                        {m.common_loading()}
                    </Text>
                )
            )}
            {add && <SettingsLayout.ListActions>{add}</SettingsLayout.ListActions>}
        </SettingsLayout.Section>
    );
});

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
    const [value, setValue] = useState<ResourceAccessValue>({ mode: 'owner', userIds: [] });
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
