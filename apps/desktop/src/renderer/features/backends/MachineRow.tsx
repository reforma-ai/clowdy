import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { FormField } from '@clowdy/components/FormField';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Sliders } from '@clowdy/icons/14';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { CardRow } from '../../shared/CardRow';
import { openEnrolledWorkspace } from '../remote/enrolledActions';
import { reasonOf } from '../remote/remoteActions';
import { remoteEnvironments } from '../remote/remoteStore';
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
    const [connecting, setConnecting] = useState(false);
    const isOwner = connection.user !== null && machine.ownerUserId === connection.user.id;
    const enrolled = remoteEnvironments.enrolled;
    const isSelected =
        enrolled?.connectionId === connection.id &&
        enrolled.backendId === connection.backendId &&
        enrolled.userId === connection.user?.id &&
        enrolled.machineId === machine.id;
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
                        {machine.online ? 'Online' : 'Offline'}
                    </Chip>
                    {isSelected && (
                        <Chip size="xs" shape="pill" tone="accent">
                            Selected workspace
                        </Chip>
                    )}
                    {isThisComputer && !remoteEnvironments.remote && (
                        <Chip size="xs" shape="pill" tone="accent">
                            This computer
                        </Chip>
                    )}
                </>
            }
            actions={
                <>
                    {!isSelected &&
                        !(isThisComputer && !remoteEnvironments.remote) &&
                        remoteEnvironments.bridge?.connectEnrolled &&
                        (machine.workspace?.access === 'owner' || machine.workspace?.access === 'granted') && (
                            <Button
                                size="sm"
                                variant="filled"
                                isDisabled={connecting || !machine.online}
                                onPress={() => {
                                    setConnecting(true);
                                    void openEnrolledWorkspace(store, connection, machine.id)
                                        .catch(error => toast.error({ message: reasonOf(error) }))
                                        .finally(() => setConnecting(false));
                                }}
                            >
                                Open workspace
                            </Button>
                        )}
                    {isOwner && (
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={`Settings for ${machine.name}`}
                            tooltip="Settings"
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
                    ? 'Personal'
                    : `Organization: ${teams.find(team => team.id === machine.teamId)?.name ?? 'Other team'}`}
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
        { id: PERSONAL, label: 'Personal' },
        ...teams.map(team => ({ id: team.id, label: team.name === 'Personal' ? 'Personal (team)' : team.name })),
    ];
    // A machine shared with a team the person left still holds that team's id: it stays a choice, so the select never shows nothing.
    const items = choices.some(choice => choice.id === selected)
        ? choices
        : [...choices, { id: selected, label: 'Other team' }];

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
            title: `Unpair ${machine.name}?`,
            message: isThisComputer
                ? 'This computer stops working for this backend, and its Spaces go back to local tasks. The data stays on the backend.'
                : 'The machine loses its access to this backend and its runs are stopped. Its data stays on the backend.',
            confirmLabel: 'Unpair',
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                try {
                    await unpairMachine(store, connection, machine);
                    modal.cancel();
                } catch (error) {
                    throw new Error(reasonOf(error));
                }
            },
        });

    return (
        <DialogLayout
            title={machine.name}
            description="Machine settings"
            actions={
                <Button variant="filled" color="secondary" fullWidth onPress={() => modal.cancel()}>
                    Done
                </Button>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>Scoped sharing</FormField.Label>
                <Text variant="sm" color="secondary">
                    Organization and Space sharing allows scoped work and does not grant full workspace access
                </Text>
                {personalOnly || (items.length === 1 && selected === PERSONAL) ? (
                    <Text variant="sm" color="secondary">
                        Only you
                    </Text>
                ) : (
                    <Select
                        aria-label={`Share ${machine.name} with`}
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
                    Machine access changed; reopen its settings
                </Text>
            )}
            {canUnpair && (
                <Button
                    variant="filled"
                    color="danger"
                    isDisabled={busy || !valid}
                    aria-label={`Unpair ${machine.name}`}
                    onPress={unpair}
                >
                    Unpair
                </Button>
            )}
        </DialogLayout>
    );
});
