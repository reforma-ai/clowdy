import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { inlineLink, Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { GITHUB_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import styles from './EnvironmentDialog.module.css';
import {
    type EnvironmentFields,
    fieldsOf,
    inputOf,
    isChanged,
    normalizeTarget,
    validateFields,
} from './environmentFields';
import { reasonOf } from './remoteActions';

import type { RemoteBridge, RemoteEnvironment } from '../../bridge/remote';

export interface EnvironmentDialogProps {
    bridge: RemoteBridge;
    /** The environment to edit; absent adds a new one. */
    environment?: RemoteEnvironment;
    onSaved?: (saved: RemoteEnvironment) => Promise<void> | void;
}

/** Opens the form that adds a remote environment, or edits `environment`. */
export function openEnvironmentDialog(props: EnvironmentDialogProps): void {
    if (props.environment?.transport === 'direct') return;
    if (props.environment) {
        openFormDialog({
            width: 480,
            component: <EnvironmentForm {...props} />,
        });
    } else {
        openFormDialog({
            width: 480,
            ariaLabel: m.desktop_connections_add_machine(),
            component: <EnvironmentForm {...props} />,
        });
    }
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
    type = 'text',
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
    type?: 'text' | 'password';
    onChange: (value: string) => void;
    onBlur: () => void;
}) {
    return (
        <FormField layout="vertical" isInvalid={error !== undefined}>
            <FormField.Label>{label}</FormField.Label>
            {description && <FormField.Description>{description}</FormField.Description>}
            <Input
                type={type}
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

export function useEnvironmentForm({
    bridge,
    environment,
    onSaved,
    onDone,
}: Omit<EnvironmentDialogProps, 'bridge'> & { bridge?: RemoteBridge; onDone: () => void }) {
    const [fields, setFields] = useState<EnvironmentFields>(() => fieldsOf(environment));
    // A field shows its error once the person has left it, and every field does after a first try to save.
    const [touched, setTouched] = useState<ReadonlySet<keyof EnvironmentFields>>(new Set());
    const [submitted, setSubmitted] = useState(false);
    const [failure, setFailure] = useState<string | Error>('');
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
        if (!bridge || isPending) return;

        setSubmitted(true);

        if (Object.keys(errors).length > 0) return;
        // Nothing changed: there is nothing to save, so the form just closes.
        if (environment && !isChanged(fields, environment)) {
            onDone();
            return;
        }

        setIsPending(true);
        setFailure('');

        let saved: RemoteEnvironment;
        try {
            const input = inputOf(fields, environment?.id);
            saved = await bridge.save(input);
            await onSaved?.(saved);
        } catch (error) {
            // The main process checks the fields again and may refuse what this form let through: its words are the answer.
            setFailure(error instanceof Error ? error : String(error));
            setIsPending(false);
            return;
        }
        onDone();
        if (!environment) {
            try {
                await bridge.connect(saved.id);
            } catch (error) {
                toast.error({ message: reasonOf(error) });
            }
        }
    };

    return { fields, setFields, leave, field, failure, isPending, submit };
}

export function EnvironmentFormFields({ form }: { form: ReturnType<typeof useEnvironmentForm> }) {
    const { setFields, leave, field, failure } = form;

    return (
        <>
            <Field
                label={m.desktop_settings_copy_name()}
                description={m.desktop_connections_optional_defaults_to_the_host()}
                placeholder={m.desktop_connections_build_server()}
                autoFocus
                {...field('name')}
            />
            <Field
                label={m.desktop_connections_host()}
                description={m.desktop_connections_a_host_name_ssh_target_or_alias_from_your_ssh_config()}
                placeholder="deploy@build.example.com"
                {...field('host')}
                onBlur={() => {
                    setFields(normalizeTarget);
                    leave('host')();
                }}
            />
            <div className={styles.account}>
                <div className={styles.pair}>
                    <Field label={m.desktop_connections_user()} placeholder="deploy" {...field('user')} />
                    <Field
                        label={m.desktop_connections_port()}
                        placeholder="22"
                        inputMode="numeric"
                        {...field('port')}
                    />
                </div>
                <Text variant="sm" color="secondary">
                    {m.desktop_connections_regular_user_recommended()}
                </Text>
            </div>
            <Field
                label={m.desktop_connections_identity_file()}
                description={m.desktop_connections_optional_uses_your_default_ssh_key()}
                placeholder="~/.ssh/id_ed25519"
                {...field('identityFile')}
            />
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure ? reasonOf(failure) : ''}
                </Text>
            )}
        </>
    );
}

function EnvironmentForm({ bridge, environment, onSaved }: EnvironmentDialogProps) {
    const { modal } = useModalContext();
    const form = useEnvironmentForm({ bridge, environment, onSaved, onDone: () => modal.cancel() });

    return (
        <DialogLayout
            className={styles.layout}
            title={environment ? m.desktop_connections_edit_machine() : m.desktop_connections_add_machine()}
            onSubmit={() => void form.submit()}
            actions={
                <Button type="submit" color="contrast" fullWidth isPending={form.isPending}>
                    {environment ? m.common_save() : m.desktop_connections_connect()}
                </Button>
            }
        >
            <Text variant="sm" color="secondary">
                {m.desktop_connections_install_clowdy_on_a_linux_machine_over_ssh_and_connect_through_an_ssh_tunnel()}{' '}
                <SetupGuide />
            </Text>
            <EnvironmentFormFields form={form} />
        </DialogLayout>
    );
}

export function SetupGuide() {
    return (
        <Button
            variant="inline"
            color="secondary"
            size="sm"
            className={inlineLink}
            href={`${GITHUB_URL}/blob/main/INSTALL.md#linux`}
            target="_blank"
            rel="noreferrer"
        >
            {m.desktop_connections_linux_setup_guide()}
        </Button>
    );
}
