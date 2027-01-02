import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { MAX_MACHINE_NAME_LENGTH, renameMachine } from './backendActions';
import { membershipOn } from './backendsView';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { Backends } from './backendsStore';

export interface RenameMachineOptions {
    maxLength?: number;
    onRenamed?: (nextName: string) => Promise<void> | void;
}

/** Opens the form that renames a paired remote device. */
export function openRenameMachineDialog(
    store: Backends,
    connection: BackendConnection,
    machine: Pick<BackendMachineView, 'id' | 'name'>,
    options?: RenameMachineOptions
): void {
    openRenameDeviceDialog(
        machine.name,
        async next => {
            await renameMachine(store, connection, machine, next);
            await options?.onRenamed?.(next);
        },
        options?.maxLength
    );
}

export function openRenameDeviceDialog(
    name: string,
    onRename: (name: string) => Promise<void>,
    maxLength = MAX_MACHINE_NAME_LENGTH
): void {
    const title = m.desktop_connections_rename_v0({ v0: name });
    openFormDialog({
        width: 420,
        ariaLabel: title,
        component: <RenameMachineForm currentName={name} title={title} maxLength={maxLength} onRename={onRename} />,
    });
}

/** Renames this computer across every connected backend account that owns its machine entry. */
export async function renameThisDevice(
    store: Backends,
    target: { connection: BackendConnection; machine: BackendMachineView },
    nextName: string
): Promise<void> {
    await renameMachine(store, target.connection, target.machine, nextName);

    const seenBackendIds = new Set<string>(target.connection.backendId ? [target.connection.backendId] : []);
    const syncs: Promise<unknown>[] = [];
    for (const other of store.connected) {
        if (other.id === target.connection.id) continue;
        if (!other.backendId || seenBackendIds.has(other.backendId)) continue;
        const membership = membershipOn(store.worker.memberships, other.backendId);
        if (!membership) continue;
        const existing = store.directories.get(other.id)?.machines.find(item => item.id === membership.machineId);
        if (existing?.name === nextName) continue;
        if (existing && other.user && existing.ownerUserId !== other.user.id) continue;
        seenBackendIds.add(other.backendId);
        syncs.push(renameMachine(store, other, { id: membership.machineId }, nextName).catch(() => undefined));
    }
    await Promise.all(syncs);
}

export function openRenameThisDeviceDialog(
    store: Backends,
    target: { connection: BackendConnection; machine: BackendMachineView }
): void {
    openRenameDeviceDialog(target.machine.name, nextName => renameThisDevice(store, target, nextName));
}

function RenameMachineForm({
    currentName,
    title,
    maxLength,
    onRename,
}: {
    currentName: string;
    title: string;
    maxLength: number;
    onRename: (name: string) => Promise<void>;
}) {
    const { modal } = useModalContext();
    const [name, setName] = useState(currentName);
    const [nameError, setNameError] = useState<string>();
    const [failure, setFailure] = useState<string | Error>('');
    const [isPending, setIsPending] = useState(false);

    const submit = async () => {
        if (isPending) return;
        const next = name.trim();
        if (!next) {
            setNameError(m.common_enter_a_name());
            return;
        }
        if (next.length > maxLength) {
            setNameError(m.desktop_connections_use_v0_characters_or_fewer({ v0: maxLength }));
            return;
        }
        if (next === currentName) {
            modal.cancel();
            return;
        }

        setIsPending(true);
        setNameError(undefined);
        setFailure('');
        modal.setDismissable(false);

        try {
            await onRename(next);
            modal.setDismissable(true);
            modal.cancel();
        } catch (error) {
            modal.setDismissable(true);
            setFailure(error instanceof Error ? error : String(error));
            setIsPending(false);
        }
    };

    return (
        <DialogLayout
            className={styles.form}
            title={title}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" fullWidth isPending={isPending}>
                    {m.common_save()}
                </Button>
            }
        >
            <FormField layout="vertical" isInvalid={nameError !== undefined}>
                <FormField.Label>{m.desktop_settings_copy_name()}</FormField.Label>
                <Input
                    type="text"
                    aria-label={m.desktop_settings_copy_name()}
                    value={name}
                    autoFocus
                    autoSelect
                    isDisabled={isPending}
                    maxLength={maxLength}
                    onChange={value => {
                        setName(value);
                        setNameError(undefined);
                        setFailure('');
                    }}
                />
                <FormField.Error>{nameError}</FormField.Error>
            </FormField>
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {reasonOf(failure)}
                </Text>
            )}
        </DialogLayout>
    );
}
