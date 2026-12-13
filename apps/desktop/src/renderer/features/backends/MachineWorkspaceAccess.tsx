import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { GridList, GridListItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import { setMachineWorkspaceGrant } from './backendActions';

import type { BackendMachineView, BackendUser } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

export function MachineWorkspaceAccess({
    store,
    connection,
    machine,
}: {
    store: Backends;
    connection: BackendConnection;
    machine: BackendMachineView;
}) {
    const [users, setUsers] = useState<BackendUser[]>([]);
    const [error, setError] = useState<string | Error>();
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        let active = true;
        setUsers([]);
        setError(undefined);
        if (machine.teamId && machine.workspace?.access === 'owner') {
            store
                .request<BackendUser[]>(connection.id, 'GET', `/v1/users?teamId=${encodeURIComponent(machine.teamId)}`)
                .then(value => {
                    if (active) setUsers(value);
                })
                .catch(failure => {
                    if (active) setError(failure instanceof Error ? failure : String(failure));
                });
        }
        return () => {
            active = false;
        };
    }, [store, connection.id, machine.teamId, machine.workspace?.access]);

    const grants = machine.workspace?.grants ?? [];
    const ids = new Set([
        ...users
            .filter(
                user =>
                    user.id !== machine.ownerUserId &&
                    !user.disabled &&
                    (!machine.restricted || machine.allowedUserIds?.includes(user.id))
            )
            .map(user => user.id),
        ...grants.map(grant => grant.userId),
    ]);
    const change = async (userId: string, granted: boolean) => {
        setBusy(true);
        try {
            await setMachineWorkspaceGrant(store, connection, machine, userId, granted);
        } finally {
            setBusy(false);
        }
    };
    return (
        <FormField layout="vertical">
            <FormField.Label>{m.desktop_connections_full_workspace_access()}</FormField.Label>
            <Text variant="sm" color="secondary">
                {m.desktop_connections_only_you_have_access_by_default_grant_access_only_to_people_you_trust_with_this_machine()}
            </Text>
            {!machine.workspace ? (
                <Text variant="sm" color="secondary">
                    {m.desktop_connections_this_backend_does_not_support_workspace_access_controls()}
                </Text>
            ) : !machine.teamId ? (
                <Text variant="sm" color="secondary">
                    {m.desktop_connections_this_personal_machine_is_private_to_you()}
                </Text>
            ) : machine.workspace.access === 'owner' ? (
                <>
                    {error && (
                        <Text variant="sm" color="secondary" role="alert">
                            {error ? reasonOf(error) : ''}
                        </Text>
                    )}
                    <GridList aria-label={m.desktop_connections_workspace_access()} selectionMode="none">
                        {[...ids].map(id => {
                            const user = users.find(item => item.id === id);
                            const granted = grants.some(grant => grant.userId === id);
                            const name = user?.name ?? m.desktop_connections_unavailable_member_v0({ v0: id });
                            return (
                                <GridListItem key={id} id={id} textValue={name}>
                                    <Text variant="sm">{name}</Text>
                                    <Button
                                        size="sm"
                                        variant="filled"
                                        color={granted ? 'danger' : 'secondary'}
                                        isDisabled={busy}
                                        aria-label={
                                            granted
                                                ? m.desktop_connections_revoke_workspace_member({ name })
                                                : m.desktop_connections_grant_workspace_member({ name })
                                        }
                                        onPress={() => {
                                            if (granted) {
                                                void change(id, false).catch(failure =>
                                                    toast.error({ message: reasonOf(failure) })
                                                );
                                            } else {
                                                openConfirmModal({
                                                    title: m.desktop_connections_trust_v0_with_v1({
                                                        v0: name,
                                                        v1: machine.name,
                                                    }),
                                                    message: m.desktop_connections_machine_access_warning(),
                                                    confirmLabel: m.desktop_connections_grant_workspace_access(),
                                                    confirmColor: 'contrast',
                                                    errorIn: 'dialog',
                                                    onConfirm: () => change(id, true),
                                                });
                                            }
                                        }}
                                    >
                                        {granted ? 'Revoke' : m.desktop_connections_grant_access()}
                                    </Button>
                                </GridListItem>
                            );
                        })}
                    </GridList>
                    {ids.size === 0 && !error && (
                        <Text variant="sm" color="secondary">
                            {m.desktop_connections_no_eligible_members_listed()}
                        </Text>
                    )}
                </>
            ) : (
                <Text variant="sm" color="secondary">
                    {m.desktop_connections_only_the_machine_owner_can_manage_workspace_access()}
                </Text>
            )}
        </FormField>
    );
}
