import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import { shareMachine, unpairMachine } from './backendActions';
import { MachineWorkspaceAccess } from './MachineWorkspaceAccess';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

const PERSONAL = 'personal';

export interface MachineSharingDialogProps {
    store: Backends;
    connection: BackendConnection;
    machine: BackendMachineView;
    isThisComputer: boolean;
}

export function openMachineSharingDialog(
    store: Backends,
    connection: BackendConnection,
    machine: BackendMachineView,
    isThisComputer: boolean
): void {
    openFormDialog({
        width: 480,
        ariaLabel: m.desktop_connections_settings_for_v0({ v0: machine.name }),
        component: (
            <MachineSharingDialog
                store={store}
                connection={connection}
                machine={machine}
                isThisComputer={isThisComputer}
            />
        ),
    });
}

const MachineSharingDialog = observer(function MachineSharingDialog({
    store,
    connection,
    machine,
    isThisComputer,
}: MachineSharingDialogProps) {
    const directory = store.directories.get(connection.id);
    const teams = directory?.teams ?? [];
    const current = directory?.machines.find(item => item.id === machine.id);
    const account = store.connectionOf(connection.id);
    const valid =
        account?.user?.id === connection.user?.id &&
        account?.backendId === connection.backendId &&
        account?.url === connection.url &&
        account?.status === 'connected' &&
        current?.ownerUserId === account?.user?.id;
    const [busy, setBusy] = useState(false);
    const { modal } = useModalContext();
    const selected = current?.teamId ?? PERSONAL;
    const canUnpair = !(connection.kind === 'local' && isThisComputer);
    const personalOnly =
        connection.kind === 'local' && machine.teamId === null && teams.length === 1 && teams[0]?.name === 'Personal';
    const choices = [
        { id: PERSONAL, label: m.desktop_connections_personal() },
        ...teams.map(team => ({
            id: team.id,
            label: team.name === 'Personal' ? m.desktop_connections_personal_team() : team.name,
        })),
    ];
    // A machine shared with a team the person left still holds that team's id: it stays a choice, so the select never shows nothing.
    const items = choices.some(choice => choice.id === selected)
        ? choices
        : [...choices, { id: selected, label: m.desktop_connections_other_team() }];

    const share = async (key: string) => {
        setBusy(true);

        try {
            await shareMachine(store, connection, machine, key === PERSONAL ? null : key);
        } catch (error) {
            toast.error({ message: reasonOf(error) });
        } finally {
            setBusy(false);
        }
    };

    const unpair = () =>
        openConfirmModal({
            title: m.desktop_connections_unpair_v0({ v0: machine.name }),
            message: isThisComputer
                ? m.desktop_connections_this_computer_stops_working_for_this_backend_and_its_spaces_go_back_to_local_tasks_the_data_stays_on_the_backend()
                : m.desktop_connections_the_machine_loses_its_access_to_this_backend_and_its_runs_are_stopped_its_data_stays_on_the_backend(),
            confirmLabel: m.desktop_connections_unpair(),
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                await unpairMachine(store, connection, machine);
                modal.cancel();
            },
        });

    return (
        <DialogLayout title={machine.name} description={m.desktop_connections_machine_settings()}>
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_connections_scoped_sharing()}</FormField.Label>
                <Text variant="sm" color="secondary">
                    {m.desktop_connections_organization_and_space_sharing_allows_scoped_work_and_does_not_grant_full_workspace_access()}
                </Text>
                {personalOnly || (items.length === 1 && selected === PERSONAL) ? (
                    <Text variant="sm" color="secondary">
                        {m.desktop_connections_only_you()}
                    </Text>
                ) : (
                    <Select
                        aria-label={m.desktop_connections_share_v0_with({ v0: machine.name })}
                        size="sm"
                        items={items}
                        selectedKey={selected}
                        isDisabled={busy || !valid}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string' && key !== selected) void share(key);
                        }}
                    >
                        {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                    </Select>
                )}
            </FormField>
            {valid && current ? (
                <MachineWorkspaceAccess store={store} connection={connection} machine={current} />
            ) : (
                <Text variant="sm" color="secondary">
                    {m.desktop_connections_machine_access_changed_reopen_its_settings()}
                </Text>
            )}
            {canUnpair && (
                <Button
                    variant="filled"
                    color="danger"
                    isDisabled={busy || !valid}
                    aria-label={m.desktop_connections_unpair_v0({ v0: machine.name })}
                    onPress={unpair}
                >
                    {m.desktop_connections_unpair()}
                </Button>
            )}
        </DialogLayout>
    );
});
