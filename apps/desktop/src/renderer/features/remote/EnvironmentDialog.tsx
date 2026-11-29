import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import styles from './EnvironmentDialog.module.css';
import { type EnvironmentFields, fieldsOf, inputOf, isChanged, validateFields } from './environmentFields';
import { reasonOf } from './remoteActions';

import type { RemoteBridge, RemoteEnvironment } from '../../../shared/remote';

export interface EnvironmentDialogProps {
    bridge: RemoteBridge;
    /** The environment to edit; absent adds a new one. */
    environment?: RemoteEnvironment;
}

/** Opens the form that adds a remote environment, or edits `environment`. */
export function openEnvironmentDialog(props: EnvironmentDialogProps): void {
    openFormDialog({ width: 480, component: <EnvironmentForm {...props} /> });
}

/** One text field of the form, with its label, a line of help, and the error it is shown with. */
function Field({
    label,
    description,
    error,
    value,
    placeholder,
    autoFocus,
    inputMode,
    onChange,
    onBlur,
}: {
    label: string;
    description?: string;
    error?: string;
    value: string;
    placeholder?: string;
    autoFocus?: boolean;
    inputMode?: 'numeric';
    onChange: (value: string) => void;
    onBlur: () => void;
}) {
    return (
        <FormField layout="vertical" isInvalid={error !== undefined}>
            <FormField.Label>{label}</FormField.Label>
            {description && <FormField.Description>{description}</FormField.Description>}
            <Input
                type="text"
                aria-label={label}
                value={value}
                placeholder={placeholder}
                autoFocus={autoFocus}
                inputMode={inputMode}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={onChange}
                onBlur={onBlur}
            />
            <FormField.Error>{error}</FormField.Error>
        </FormField>
    );
}

function EnvironmentForm({ bridge, environment }: EnvironmentDialogProps) {
    const { modal } = useModalContext();
    const [fields, setFields] = useState<EnvironmentFields>(() => fieldsOf(environment));
    // A field shows its error once the person has left it, and every field does after a first try to save.
    const [touched, setTouched] = useState<ReadonlySet<keyof EnvironmentFields>>(new Set());
    const [submitted, setSubmitted] = useState(false);
    const [advanced, setAdvanced] = useState(fields.dataDir !== '');
    const [failure, setFailure] = useState('');
    const [isPending, setIsPending] = useState(false);
    const errors = validateFields(fields);
    const shown = (key: keyof EnvironmentFields) => (submitted || touched.has(key) ? errors[key] : undefined);
    const change = (key: keyof EnvironmentFields) => (value: string) => {
        setFields(current => ({ ...current, [key]: value }));
        setFailure('');
    };
    const leave = (key: keyof EnvironmentFields) => () => setTouched(current => new Set(current).add(key));
    const field = (key: keyof EnvironmentFields) => ({
        value: fields[key],
        error: shown(key),
        onChange: change(key),
        onBlur: leave(key),
    });

    const submit = async () => {
        if (isPending) return;

        setSubmitted(true);

        if (Object.keys(errors).length > 0) return;

        // Nothing changed: there is nothing to save, so the form just closes.
        if (environment && !isChanged(fields, environment)) {
            modal.cancel();
            return;
        }

        setIsPending(true);
        setFailure('');

        let saved: RemoteEnvironment;
        try {
            saved = await bridge.save(inputOf(fields, environment?.id));
        } catch (error) {
            // The main process checks the fields again and may refuse what this form let through: its words are the answer.
            setFailure(reasonOf(error));
            setIsPending(false);
            return;
        }
        modal.cancel();
        if (!environment) {
            try {
                await bridge.connect(saved.id);
            } catch (error) {
                toast.error({ message: reasonOf(error) });
            }
        }
    };

    return (
        <DialogLayout
            title={environment ? 'Edit environment' : 'Add remote server'}
            description="Connect to a Linux server over SSH with a key that needs no prompt"
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="primary" fullWidth isPending={isPending}>
                    {environment ? 'Save' : 'Connect'}
                </Button>
            }
        >
            <Field
                label="Name"
                description="Optional, defaults to the host"
                placeholder="Build server"
                autoFocus
                {...field('name')}
            />
            <Field
                label="Host"
                description="A host name, user@host or an alias from your ~/.ssh/config"
                placeholder="deploy@build.example.com"
                {...field('host')}
            />
            <div className={styles.pair}>
                <Field
                    label="User"
                    description="Optional if included in the host"
                    placeholder="deploy"
                    {...field('user')}
                />
                <Field
                    label="Port"
                    description="Empty uses 22"
                    placeholder="22"
                    inputMode="numeric"
                    {...field('port')}
                />
            </div>
            <Field
                label="Identity file"
                description="The private key SSH uses, or empty for your agent and default keys"
                placeholder="~/.ssh/id_ed25519"
                {...field('identityFile')}
            />
            <div>
                <Button variant="inline" size="sm" aria-expanded={advanced} onPress={() => setAdvanced(open => !open)}>
                    Advanced
                </Button>
            </div>
            {advanced && (
                <Field
                    label="Server data folder"
                    description="Only when the server keeps its data somewhere else than the default"
                    placeholder="~/.local/share/clowdy/daemon"
                    {...field('dataDir')}
                />
            )}
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
}
