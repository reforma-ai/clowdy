import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { CopyButton } from '@clowdy/components/CopyButton';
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
import { useEffect, useState } from 'react';

import { CardRow } from '../../shared/CardRow';
import { reasonOf } from '../remote/remoteActions';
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

function MachineSettings({ store, connection, machine, teams, isThisComputer }: MachineRowProps) {
    const [busy, setBusy] = useState(false);
    const { modal } = useModalContext();
    const [selected, setSelected] = useState(machine.teamId ?? PERSONAL);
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
            setSelected(key);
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
                <FormField.Label>Access</FormField.Label>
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
                        isDisabled={busy}
                        onSelectionChange={(key: unknown) => {
                            if (typeof key === 'string' && key !== selected) void share(key);
                        }}
                    >
                        {choice => <ListBoxItem id={choice.id} text={choice.label} />}
                    </Select>
                )}
            </FormField>
            {connection.kind === 'local' && isThisComputer && <LocalConnectionDetails />}
            {canUnpair && (
                <Button
                    variant="filled"
                    color="danger"
                    isDisabled={busy}
                    aria-label={`Unpair ${machine.name}`}
                    onPress={unpair}
                >
                    Unpair
                </Button>
            )}
        </DialogLayout>
    );
}

function LocalConnectionDetails() {
    const [address, setAddress] = useState<{ host: string; port: number } | null>();
    const [loading, setLoading] = useState(true);
    const revoke = window.desktop?.revokeLocalDirectAccess;

    useEffect(() => {
        let active = true;
        const read = window.desktop?.localDirectAddress;
        void (async () => {
            try {
                const value = await read?.();
                if (active) setAddress(value);
            } catch {
                if (active) setAddress(undefined);
            } finally {
                if (active) setLoading(false);
            }
        })();
        return () => {
            active = false;
        };
    }, []);

    const disable = () =>
        openConfirmModal({
            title: 'Turn off remote access?',
            message: 'Connected devices will lose access to this computer',
            confirmLabel: 'Turn off',
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                if (!revoke) throw new Error('Remote access settings are unavailable');
                await revoke();
                setAddress(null);
            },
        });

    return (
        <>
            <FormField layout="vertical">
                <FormField.Label>Connection</FormField.Label>
                <Text variant="sm" color="secondary">
                    {loading
                        ? 'Checking connection…'
                        : address
                          ? 'Direct access enabled'
                          : address === null
                            ? 'Remote access is off'
                            : 'Connection status unavailable'}
                </Text>
            </FormField>
            {address && (
                <>
                    <FormField layout="vertical">
                        <FormField.Label>Host</FormField.Label>
                        <div className="flex items-center justify-between gap-2">
                            <Text variant="sm" select="all">
                                {address.host}
                            </Text>
                            <CopyButton size="xs" value={address.host} aria-label="Copy host" />
                        </div>
                    </FormField>
                    <FormField layout="vertical">
                        <FormField.Label>Port</FormField.Label>
                        <div className="flex items-center justify-between gap-2">
                            <Text variant="sm" select="all">
                                {address.port}
                            </Text>
                            <CopyButton size="xs" value={String(address.port)} aria-label="Copy port" />
                        </div>
                    </FormField>
                    {revoke && (
                        <Button variant="filled" color="secondary" onPress={disable}>
                            Turn off remote access
                        </Button>
                    )}
                </>
            )}
        </>
    );
}
