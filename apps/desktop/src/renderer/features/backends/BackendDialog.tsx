import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';

import type { BackendConnection, BackendsBridge } from '../../../shared/backends';

/** Opens the form that adds a self-hosted backend. */
export function openAddBackendDialog(bridge: BackendsBridge): void {
    openFormDialog({ width: 480, ariaLabel: 'Add backend', component: <AddBackendForm bridge={bridge} /> });
}

/** Opens the form that renames a connection. */
export function openRenameBackendDialog(bridge: BackendsBridge, connection: BackendConnection): void {
    openFormDialog({
        width: 420,
        ariaLabel: `Rename ${connection.name}`,
        component: <RenameBackendForm bridge={bridge} connection={connection} />,
    });
}

/** The URL as the person typed it, without the blanks and the trailing slashes the main process would refuse. */
export function normalizeBackendUrl(value: string): string {
    return value.trim().replace(/\/+$/, '');
}

/** What a field of the form lacks, in a phrase; nothing when it is fine. */
export function backendFieldProblems(fields: { url: string; token: string }): { url?: string; token?: string } {
    const url = normalizeBackendUrl(fields.url);
    const problems: { url?: string; token?: string } = {};

    if (!url) problems.url = 'Enter the backend address';
    else if (!/^https?:\/\/[^\s/]+/i.test(url)) problems.url = 'Enter an address such as https://backend.example';

    if (!fields.token.trim()) problems.token = 'Enter the member credential';

    return problems;
}

/** A text field of the forms, with its label, a line of help and its error. */
function Field({
    label,
    description,
    error,
    value,
    placeholder,
    autoFocus,
    type = 'text',
    onChange,
}: {
    label: string;
    description?: string;
    error?: string;
    value: string;
    placeholder?: string;
    autoFocus?: boolean;
    type?: 'text' | 'password';
    onChange: (value: string) => void;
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
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={onChange}
            />
            <FormField.Error>{error}</FormField.Error>
        </FormField>
    );
}

function AddBackendForm({ bridge }: { bridge: BackendsBridge }) {
    const { modal } = useModalContext();
    const [name, setName] = useState('');
    const [url, setUrl] = useState('');
    const [token, setToken] = useState('');
    const [ca, setCa] = useState('');
    const [submitted, setSubmitted] = useState(false);
    const [failure, setFailure] = useState('');
    const [isPending, setIsPending] = useState(false);
    const problems = submitted ? backendFieldProblems({ url, token }) : {};

    const submit = async () => {
        if (isPending) return;

        setSubmitted(true);

        if (Object.keys(backendFieldProblems({ url, token })).length > 0) return;

        const address = normalizeBackendUrl(url);

        setIsPending(true);
        setFailure('');

        try {
            await bridge.addRemote({
                name: name.trim() || new URL(address).host,
                url: address,
                token: token.trim(),
                ...(ca.trim() && { ca: ca.trim() }),
            });
            modal.cancel();
        } catch (error) {
            // The main process checked the address and the credential: its words are the answer.
            setFailure(reasonOf(error));
            setIsPending(false);
        }
    };

    return (
        <DialogLayout
            className={styles.form}
            title="Add backend"
            description="Connect to a collaboration backend you or your team host"
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="primary" fullWidth isPending={isPending}>
                    Add backend
                </Button>
            }
        >
            <Field
                label="Name"
                description="Optional, defaults to the address"
                placeholder="Team backend"
                autoFocus
                value={name}
                onChange={setName}
            />
            <Field
                label="URL"
                placeholder="https://backend.example:8443"
                error={problems.url}
                value={url}
                onChange={value => {
                    setUrl(value);
                    setFailure('');
                }}
            />
            <Field
                label="Member credential"
                type="password"
                description="The credential your administrator created for you"
                error={problems.token}
                value={token}
                onChange={value => {
                    setToken(value);
                    setFailure('');
                }}
            />
            <FormField layout="vertical">
                <FormField.Label>Certificate authority</FormField.Label>
                <FormField.Description>Optional, the PEM of a self-signed certificate to trust</FormField.Description>
                <Textarea
                    aria-label="Certificate authority"
                    placeholder="-----BEGIN CERTIFICATE-----"
                    value={ca}
                    rows={4}
                    spellCheck={false}
                    onChange={value => {
                        setCa(value);
                        setFailure('');
                    }}
                />
            </FormField>
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
}

function RenameBackendForm({ bridge, connection }: { bridge: BackendsBridge; connection: BackendConnection }) {
    const { modal } = useModalContext();
    const [name, setName] = useState(connection.name);
    const [failure, setFailure] = useState('');
    const [isPending, setIsPending] = useState(false);

    const submit = async () => {
        const next = name.trim();

        if (isPending) return;

        if (!next) {
            setFailure('Enter a name');
            return;
        }

        if (next === connection.name) {
            modal.cancel();
            return;
        }

        setIsPending(true);
        setFailure('');

        try {
            await bridge.rename(connection.id, next);
            modal.cancel();
        } catch (error) {
            setFailure(reasonOf(error));
            setIsPending(false);
        }
    };

    return (
        <DialogLayout
            className={styles.form}
            title="Rename backend"
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="primary" fullWidth isPending={isPending}>
                    Save
                </Button>
            }
        >
            <Field label="Name" autoFocus value={name} onChange={setName} />
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
}
