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

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../../shared/backends';
import type { Backends } from './backendsStore';

/** Opens the form that renames a paired remote device. */
export function openRenameMachineDialog(
    store: Backends,
    connection: BackendConnection,
    machine: Pick<BackendMachineView, 'id' | 'name'>
): void {
    const title = m.desktop_connections_rename_v0({ v0: machine.name });
    openFormDialog({
        width: 420,
        ariaLabel: title,
        component: <RenameMachineForm store={store} connection={connection} machine={machine} title={title} />,
    });
}

function RenameMachineForm({
    store,
    connection,
    machine,
    title,
}: {
    store: Backends;
    connection: BackendConnection;
    machine: Pick<BackendMachineView, 'id' | 'name'>;
    title: string;
}) {
    const { modal } = useModalContext();
    const [name, setName] = useState(machine.name);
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
        if (next.length > MAX_MACHINE_NAME_LENGTH) {
            setNameError(m.desktop_connections_use_v0_characters_or_fewer({ v0: MAX_MACHINE_NAME_LENGTH }));
            return;
        }
        if (next === machine.name) {
            modal.cancel();
            return;
        }

        setIsPending(true);
        setNameError(undefined);
        setFailure('');
        modal.setDismissable(false);

        try {
            await renameMachine(store, connection, machine, next);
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
                    maxLength={MAX_MACHINE_NAME_LENGTH}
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
