import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { GridList, GridListItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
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
    const [error, setError] = useState<string>();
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
                    if (active) setError(reasonOf(failure));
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
        } catch (failure) {
            throw new Error(reasonOf(failure));
        } finally {
            setBusy(false);
        }
    };
    return (
        <FormField layout="vertical">
            <FormField.Label>Full workspace access</FormField.Label>
            <Text variant="sm" color="secondary">
                Only you have access by default. Grant access only to people you trust with this machine.
            </Text>
            {!machine.workspace ? (
                <Text variant="sm" color="secondary">
                    This backend does not support workspace access controls
                </Text>
            ) : !machine.teamId ? (
                <Text variant="sm" color="secondary">
                    This personal machine is private to you
                </Text>
            ) : machine.workspace.access === 'owner' ? (
                <>
                    {error && (
                        <Text variant="sm" color="secondary" role="alert">
                            {error}
                        </Text>
                    )}
                    <GridList aria-label="Workspace access" selectionMode="none">
                        {[...ids].map(id => {
                            const user = users.find(item => item.id === id);
                            const granted = grants.some(grant => grant.userId === id);
                            const name = user?.name ?? `Unavailable member (${id})`;
                            return (
                                <GridListItem key={id} id={id} textValue={name}>
                                    <Text variant="sm">{name}</Text>
                                    <Button
                                        size="sm"
                                        variant="filled"
                                        color={granted ? 'danger' : 'secondary'}
                                        isDisabled={busy}
                                        aria-label={`${granted ? 'Revoke' : 'Grant'} workspace access for ${name}`}
                                        onPress={() => {
                                            if (granted) {
                                                void change(id, false).catch(failure =>
                                                    toast.error({ message: reasonOf(failure) })
                                                );
                                            } else {
                                                openConfirmModal({
                                                    title: `Trust ${name} with ${machine.name}?`,
                                                    message:
                                                        'They can read and change files, open terminals, run processes and access credentials under the machine’s OS account. There is no OS isolation between you and this person. Use an empty or dedicated VPS without personal credentials or production access.',
                                                    confirmLabel: 'Grant workspace access',
                                                    confirmColor: 'contrast',
                                                    errorIn: 'dialog',
                                                    onConfirm: () => change(id, true),
                                                });
                                            }
                                        }}
                                    >
                                        {granted ? 'Revoke' : 'Grant access'}
                                    </Button>
                                </GridListItem>
                            );
                        })}
                    </GridList>
                    {ids.size === 0 && !error && (
                        <Text variant="sm" color="secondary">
                            No eligible members listed
                        </Text>
                    )}
                </>
            ) : (
                <Text variant="sm" color="secondary">
                    Only the machine owner can manage workspace access
                </Text>
            )}
        </FormField>
    );
}
