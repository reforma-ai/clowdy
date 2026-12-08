import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { ListBoxItem } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { Trash } from '@clowdy/icons/14';
import { OsLinux, OsWindows } from '@clowdy/icons/assets';
import { Apple } from '@clowdy/icons/logo';
import { useState } from 'react';

import { CardRow } from '../../shared/CardRow';
import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { shareMachine, unpairMachine } from './backendActions';
import { machineDescription } from './backendsView';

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
    const [busy, setBusy] = useState(false);
    const isOwner = connection.user !== null && machine.ownerUserId === connection.user.id;
    const personalOnly =
        connection.kind === 'local' && machine.teamId === null && teams.length === 1 && teams[0]?.name === 'Personal';
    const choices = [
        { id: PERSONAL, label: 'Personal' },
        ...teams.map(team => ({ id: team.id, label: team.name === 'Personal' ? 'Personal (team)' : team.name })),
    ];
    // A machine shared with a team the person left still holds that team's id: it stays a choice, so the select never shows nothing.
    const selected = machine.teamId ?? PERSONAL;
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
                } catch (error) {
                    throw new Error(reasonOf(error));
                }
            },
        });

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
                    {isThisComputer && (
                        <Chip size="xs" shape="pill" tone="accent">
                            This computer
                        </Chip>
                    )}
                </>
            }
            actions={
                isOwner && (
                    <div className={styles.machineActions}>
                        {personalOnly || (items.length === 1 && selected === PERSONAL) ? (
                            <Text variant="sm" color="secondary">
                                Personal
                            </Text>
                        ) : (
                            <Select
                                aria-label={`Share ${machine.name} with`}
                                size="sm"
                                items={items}
                                selectedKey={selected}
                                isDisabled={busy}
                                onSelectionChange={(key: unknown) => {
                                    if (typeof key === 'string' && key !== selected) void share(key);
                                }}
                            >
                                {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                            </Select>
                        )}
                        <Button
                            variant="filling"
                            color="secondary"
                            size="sm"
                            iconOnly
                            aria-label={`Unpair ${machine.name}`}
                            tooltip="Unpair"
                            isDisabled={busy}
                            onPress={unpair}
                        >
                            <Trash />
                        </Button>
                    </div>
                )
            }
        >
            <Text variant="sm" color="secondary">
                {connection.kind === 'local'
                    ? machineDescription(machine, now)
                    : `${machineDescription(machine, now)}, ${connection.name}`}
            </Text>
        </CardRow>
    );
}
