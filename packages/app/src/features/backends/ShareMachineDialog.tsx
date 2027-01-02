import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { GridList, GridListItem, RowControls } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Slot } from '@clowdy/components/Slot';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { OrganizationIcon } from '../../shared/OrganizationIcon';
import { reasonOf } from '../remote/remoteActions';
import {
    openResourceAccessDialog,
    type ResourceAccessMembers,
    resourceAccessSummary,
} from '../settings/organization/ResourceAccessDialog';
import { ReadFailed } from '../settings/ReadFailed';
import styles from './Backends.module.css';
import { removeResourceAccess, setResourceAccess } from './backendActions';
import { backends } from './backendsStore';

import type { BackendBrowserDirectory, BackendBrowserOrganization, BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

export interface ShareMachineAccessProps {
    connection: BackendConnection;
    machine: BackendMachineView;
    organizations?: readonly BackendBrowserOrganization[];
    onEnableRemoteAccess?: () => Promise<void>;
    onPendingChange?: (pending: boolean) => void;
}

export function openShareMachineDialog(props: ShareMachineAccessProps): void {
    openFormDialog({ width: 480, component: <ShareMachineDialog {...props} /> });
}

const ShareMachineDialog = observer(function ShareMachineDialog(props: ShareMachineAccessProps) {
    const { connection, machine } = props;
    const name = backends.directories.get(connection.id)?.machines.find(item => item.id === machine.id)?.name;
    return (
        <DialogLayout
            title={m.device_sharing_organizations()}
            description={m.device_sharing_description({ device: name ?? machine.name })}
        >
            <ShareMachineAccess {...props} />
        </DialogLayout>
    );
});

export const ShareMachineAccess = observer(function ShareMachineAccess({
    connection,
    machine: initialMachine,
    organizations,
    onEnableRemoteAccess,
    onPendingChange,
}: ShareMachineAccessProps) {
    const machine =
        backends.directories.get(connection.id)?.machines.find(item => item.id === initialMachine.id) ?? initialMachine;
    const [pending, setPending] = useState<string>();
    const { modal } = useModalContext();
    const [directory, setDirectory] = useState<{ organizations: BackendBrowserOrganization[] } | { error: string }>();
    const [directoryAttempts, setDirectoryAttempts] = useState(0);
    useEffect(() => {
        if (organizations !== undefined) return;
        let active = true;
        backends
            .request<BackendBrowserDirectory>(connection.id, 'GET', '/v1/directory')
            .then(reply => {
                if (!active) return;
                const current = backends.connectionOf(connection.id);
                if (
                    !current ||
                    current.url !== connection.url ||
                    current.backendId !== connection.backendId ||
                    current.user?.id !== connection.user?.id ||
                    reply.account.id !== connection.user?.id
                ) {
                    throw new Error(m.desktop_settings_device_unavailable());
                }
                setDirectory({ organizations: reply.organizations });
            })
            .catch(failure => {
                if (active) setDirectory({ error: reasonOf(failure) });
            });
        return () => {
            active = false;
        };
    }, [connection, directoryAttempts, organizations]);
    const [error, setError] = useState('');
    const shares = machine.organizationShares ?? [];
    const available =
        organizations ?? (directory && 'organizations' in directory ? directory.organizations : undefined);
    const directoryError = !available && directory && 'error' in directory ? directory.error : undefined;
    const rows = (available ?? []).filter(
        org => !org.personal && (org.role === 'admin' || shares.some(share => share.teamId === org.id))
    );
    for (const share of shares) {
        if (!rows.some(org => org.id === share.teamId)) {
            rows.push({ id: share.teamId, shortId: share.teamId, name: share.teamId, role: 'member', personal: false });
        }
    }
    const changePending = (key?: string) => {
        setPending(key);
        if (onPendingChange) onPendingChange(key !== undefined);
        else modal.setDismissable(key === undefined);
    };
    const run = async (key: string, action: () => Promise<unknown>) => {
        changePending(key);
        setError('');
        try {
            await action();
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
            changePending();
        }
    };

    return (
        <Box gap="xl">
            {!machine.controllerRequired && (
                <div className={styles.sharingNotice} role="note">
                    <Text variant="sm" color="secondary">
                        {m.device_sharing_remote_notice()}
                    </Text>
                    {onEnableRemoteAccess && (
                        <Button
                            variant="filled"
                            size="sm"
                            isPending={pending === 'remote'}
                            isDisabled={Boolean(pending)}
                            onPress={() => void run('remote', onEnableRemoteAccess)}
                        >
                            {m.device_sharing_enable_remote()}
                        </Button>
                    )}
                </div>
            )}
            {rows.length ? (
                <SettingsLayout.Card divided={false} className={styles.sharingCard}>
                    <GridList
                        aria-label={m.device_sharing_organizations()}
                        className={styles.sharingList}
                        keyboardNavigationBehavior="tab"
                        items={rows}
                        dependencies={[shares, pending]}
                    >
                        {org => {
                            const share = shares.find(item => item.teamId === org.id);
                            const canManage = org.role === 'admin' && share?.canManage !== false;
                            const isOwn = machine.ownerUserId === connection.user?.id;
                            const access = share && resourceAccessSummary(share.mode, share.userIds);
                            const description = access
                                ? canManage
                                    ? access
                                    : `${access}, ${m.device_sharing_detach_only()}`
                                : m.device_sharing_not_shared();
                            return (
                                <GridListItem id={org.id} textValue={org.name}>
                                    <Slot as="div" slot="label">
                                        <SettingsLayout.Row
                                            className={styles.sharingRow}
                                            icon={
                                                <span className={styles.sharingOrgBadge}>
                                                    <OrganizationIcon
                                                        organization={org}
                                                        size={16}
                                                        connectionId={connection.id}
                                                    />
                                                </span>
                                            }
                                            title={org.name}
                                            description={description}
                                        >
                                            <RowControls className={styles.sharingActions}>
                                                {share && canManage && (
                                                    <Button
                                                        variant="filled"
                                                        color="secondary"
                                                        size="sm"
                                                        isDisabled={Boolean(pending)}
                                                        onPress={() =>
                                                            openResourceAccessDialog({
                                                                teamId: org.id,
                                                                organizationName: org.name,
                                                                resourceTitle: machine.name,
                                                                resourceType: 'machine',
                                                                resourceId: machine.id,
                                                                initialMode: share.mode,
                                                                initialUserIds: share.userIds,
                                                                ownerUserId: machine.ownerUserId,
                                                                isOwn,
                                                                loadMembers: () =>
                                                                    backends.request<ResourceAccessMembers>(
                                                                        connection.id,
                                                                        'GET',
                                                                        `/v1/members?teamId=${encodeURIComponent(org.id)}`
                                                                    ),
                                                                onSave: input =>
                                                                    setResourceAccess(
                                                                        backends,
                                                                        connection,
                                                                        org.id,
                                                                        'machine',
                                                                        machine.id,
                                                                        input
                                                                    ),
                                                                onDetach: () =>
                                                                    removeResourceAccess(
                                                                        backends,
                                                                        connection,
                                                                        org.id,
                                                                        'machine',
                                                                        machine.id
                                                                    ),
                                                            })
                                                        }
                                                    >
                                                        {m.org_devices_access()}
                                                    </Button>
                                                )}
                                                {share && !canManage ? (
                                                    <Button
                                                        variant="filled"
                                                        color="secondary"
                                                        size="sm"
                                                        isDisabled={Boolean(pending)}
                                                        onPress={() =>
                                                            openConfirmModal({
                                                                title: m.desktop_remove_name({ name: machine.name }),
                                                                message: m.org_devices_remove_description({
                                                                    organization: org.name,
                                                                }),
                                                                confirmLabel: m.common_remove(),
                                                                destructive: true,
                                                                initialFocus: 'cancel',
                                                                onConfirm: () =>
                                                                    run(org.id, () =>
                                                                        removeResourceAccess(
                                                                            backends,
                                                                            connection,
                                                                            org.id,
                                                                            'machine',
                                                                            machine.id
                                                                        )
                                                                    ),
                                                            })
                                                        }
                                                    >
                                                        {m.resource_access_detach()}
                                                    </Button>
                                                ) : (
                                                    <Switch
                                                        size="sm"
                                                        aria-label={m.device_sharing_toggle({ organization: org.name })}
                                                        isSelected={Boolean(share)}
                                                        isDisabled={Boolean(pending) || !canManage}
                                                        isPending={pending === org.id}
                                                        onChange={enabled =>
                                                            void run(org.id, () =>
                                                                enabled
                                                                    ? setResourceAccess(
                                                                          backends,
                                                                          connection,
                                                                          org.id,
                                                                          'machine',
                                                                          machine.id,
                                                                          { mode: 'automations' }
                                                                      )
                                                                    : removeResourceAccess(
                                                                          backends,
                                                                          connection,
                                                                          org.id,
                                                                          'machine',
                                                                          machine.id
                                                                      )
                                                            )
                                                        }
                                                    />
                                                )}
                                            </RowControls>
                                        </SettingsLayout.Row>
                                    </Slot>
                                </GridListItem>
                            );
                        }}
                    </GridList>
                </SettingsLayout.Card>
            ) : available ? (
                <SettingsLayout.EmptyCard label={m.device_sharing_empty()} />
            ) : null}
            {directoryError && (
                <ReadFailed
                    message={directoryError}
                    onRetry={() => {
                        setDirectory(undefined);
                        setDirectoryAttempts(count => count + 1);
                    }}
                />
            )}
            {!available && !directoryError && <SettingsLayout.Loading label={m.desktop_settings_copy_loading()} />}
            {error && (
                <Text role="alert" color="danger" variant="sm">
                    {error}
                </Text>
            )}
        </Box>
    );
});
