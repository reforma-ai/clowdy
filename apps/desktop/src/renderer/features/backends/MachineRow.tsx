import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FormField } from '@clowdy/components/FormField';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Sliders } from '@clowdy/icons/14';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { CardRow } from '../../shared/CardRow';
import { useOptionalRootStore } from '../../stores';
import { reasonOf } from '../remote/remoteActions';
import { isRemoteDaemon } from '../remote/useRemoteMode';
import { shareMachine, unpairMachine } from './backendActions';
import { machineDescription } from './backendsView';
import { MachineWorkspaceAccess } from './MachineWorkspaceAccess';

import type { BackendMachineView, BackendTeam } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

const PERSONAL = 'personal';
const PLATFORM_ICONS = { darwin: Apple, linux: OsLinux, windows: OsWindows };

export interface MachineRowProps {
    store: Backends;
    connection: BackendConnection;
    machine: BackendMachineView;
    teams: readonly BackendTeam[];
    /** The machine is this computer's own on that backend. */
    isThisComputer: boolean;
    now: number;
}

/** One machine: its name, platform and presence, and for its owner the team it is shared with and Unpair. */
export function MachineRow({ store, connection, machine, teams, isThisComputer, now }: MachineRowProps) {
    const root = useOptionalRootStore();
    const isOwner = connection.user !== null && machine.ownerUserId === connection.user.id;
    const PlatformIcon = PLATFORM_ICONS[machine.platform];

    return (
        <CardRow
            icon={<PlatformIcon size={20} aria-hidden />}
            title={
                <Text variant="md" weight="medium" truncate>
                    {machine.name}
                </Text>
            }
            marks={
                <>
                    <Chip size="xs" shape="pill" tone={machine.online ? 'success' : 'neutral'}>
                        {machine.online ? m.desktop_connections_online() : m.desktop_conversation_offline()}
                    </Chip>
                    {isThisComputer && !isRemoteDaemon(root?.transport) && (
                        <Chip size="xs" shape="pill" tone="accent">
                            {m.desktop_connections_this_computer()}
                        </Chip>
                    )}
                </>
            }
            actions={
                <>
                    {isOwner && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={m.desktop_connections_settings_for_v0({ v0: machine.name })}
                            tooltip={m.desktop_workspace_settings()}
                            onPress={() =>
                                openFormDialog({
                                    width: 480,
                                    component: (
                                        <MachineSettings
                                            store={store}
                                            connection={connection}
                                            machine={machine}
                                            teams={teams}
                                            isThisComputer={isThisComputer}
                                            now={now}
                                        />
                                    ),
                                })
                            }
                        >
                            <Sliders />
                        </Button>
                    )}
                </>
            }
        >
            <Text variant="sm" color="secondary">
                {machine.teamId === null
                    ? m.desktop_connections_personal()
                    : `Organization: ${teams.find(team => team.id === machine.teamId)?.name ?? m.desktop_connections_other_team()}`}
                {', '}
                {/* The backend is the heading of the section the row is in: naming it again reads as one more attribute. */}
                {machineDescription(machine, now)}
            </Text>
        </CardRow>
    );
}

const MachineSettings = observer(function MachineSettings({
    store,
    connection,
    machine,
    teams,
    isThisComputer,
}: MachineRowProps) {
    const current = store.directories.get(connection.id)?.machines.find(item => item.id === machine.id);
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
