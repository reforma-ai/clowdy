import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { useState } from 'react';

import { SSH_FINGERPRINT_PROMPT } from '../../../shared/backends';
import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';

import type { BackendConnection, BackendsBridge } from '../../../shared/backends';

/**
 * Opens the form that renames a connection, or for an SSH one edits its host, address and credential. `credential` puts the focus on
 * the credential field: the way back for an SSH connection that is signed out or whose credential was refused.
 */
export function openRenameBackendDialog(
    bridge: BackendsBridge,
    connection: BackendConnection,
    focus: 'name' | 'credential' = 'name'
): void {
    openFormDialog({
        width: 420,
        ariaLabel: connection.ssh
            ? m.desktop_connections_edit_v0({ v0: connection.name })
            : m.desktop_connections_rename_v0({ v0: connection.name }),
        component: <RenameBackendForm bridge={bridge} connection={connection} focus={focus} />,
    });
}

/** The URL as the person typed it, without the blanks and the trailing slashes the main process would refuse. */
export function normalizeBackendUrl(value: string): string {
    return value.trim().replace(/\/+$/, '');
}

/** What a field of the form lacks, in a phrase; nothing when it is fine. A browser sign-in has no credential field. */
export function backendFieldProblems(
    fields: { url: string; token: string },
    withToken = true
): { url?: string; token?: string } {
    const url = normalizeBackendUrl(fields.url);
    const problems: { url?: string; token?: string } = {};

    if (!url) problems.url = m.desktop_connections_enter_the_server_address();
    else if (!/^https?:\/\/[^\s/]+/i.test(url))
        problems.url = m.desktop_connections_enter_an_address_such_as_https_server_example();

    if (withToken && !fields.token.trim()) problems.token = m.desktop_connections_enter_the_member_credential();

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

/** Why an SSH edit needs the credential typed again, or nothing when the saved one may stay. */
export function sshCredentialNeed(
    connection: BackendConnection,
    edit: { host: string; url: string }
): 'changed' | 'refused' | 'missing' | undefined {
    if (edit.host.trim() !== connection.ssh?.host || normalizeBackendUrl(edit.url) !== connection.url) return 'changed';
    if (connection.status === 'unauthorized') return 'refused';
    if (connection.status === 'signedOut') return 'missing';

    return undefined;
}

const CREDENTIAL_HELP = {
    get changed() {
        return m.desktop_connections_required_when_the_host_or_address_changes();
    },
    get refused() {
        return m.desktop_connections_required_the_server_refused_the_saved_credential();
    },
    get missing() {
        return m.desktop_connections_required_no_credential_is_saved_on_this_computer();
    },
} as const;

function RenameBackendForm({
    bridge,
    connection,
    focus,
}: {
    bridge: BackendsBridge;
    connection: BackendConnection;
    focus: 'name' | 'credential';
}) {
    const { modal } = useModalContext();
    const [name, setName] = useState(connection.name);
    const [host, setHost] = useState(connection.ssh?.host ?? '');
    const [url, setUrl] = useState(connection.url);
    const [token, setToken] = useState('');
    const [fingerprint, setFingerprint] = useState('');
    const [tokenError, setTokenError] = useState<string>();
    const [failure, setFailure] = useState<string | Error>('');
    const [isPending, setIsPending] = useState(false);
    const need = connection.ssh ? sshCredentialNeed(connection, { host, url }) : undefined;
    const trustStep = (failure instanceof Error ? failure.message : failure)
        .replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
        .startsWith(SSH_FINGERPRINT_PROMPT);

    const submit = async () => {
        const next = name.trim();

        if (isPending) return;

        if (!next) {
            setFailure(m.common_enter_a_name());
            return;
        }

        const typed = token.trim();
        const verified = fingerprint.trim();
        // Only the name changed: a rename, which sends nothing to the backend, so it works while the backend is unreachable.
        const nameOnly = need !== 'changed' && !typed && !verified;

        if (connection.ssh && !typed && need !== undefined && !(nameOnly && next !== connection.name)) {
            setTokenError(m.desktop_connections_enter_the_member_credential());
            return;
        }

        if (next === connection.name && (!connection.ssh || nameOnly)) {
            modal.cancel();
            return;
        }

        setIsPending(true);
        setFailure('');

        try {
            if (connection.ssh && !nameOnly) {
                // An empty credential keeps the saved one: main allows that only for the same host and address.
                await bridge.addRemote({
                    id: connection.id,
                    name: next,
                    url: normalizeBackendUrl(url),
                    token: typed,
                    ca: connection.ca ?? undefined,
                    ssh: { ...connection.ssh, host: host.trim() },
                    fingerprint: verified || undefined,
                });
            } else await bridge.rename(connection.id, next);
            modal.cancel();
        } catch (error) {
            setFailure(error instanceof Error ? error : String(error));
            setIsPending(false);
        }
    };

    return (
        <DialogLayout
            className={styles.form}
            title={connection.ssh ? m.desktop_connections_edit_ssh_server() : m.desktop_connections_rename_server()}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" fullWidth isPending={isPending}>
                    {m.common_save()}
                </Button>
            }
        >
            <Field
                label={m.desktop_settings_copy_name()}
                autoFocus={focus === 'name'}
                value={name}
                onChange={setName}
            />
            {connection.ssh && (
                <>
                    <Field label={m.desktop_connections_ssh_host()} value={host} onChange={setHost} />
                    <Field
                        label={m.desktop_connections_server_address_on_the_ssh_host()}
                        value={url}
                        onChange={setUrl}
                    />
                    <Field
                        label={m.desktop_connections_member_credential()}
                        type="password"
                        autoFocus={focus === 'credential'}
                        description={
                            need
                                ? CREDENTIAL_HELP[need]
                                : m.desktop_connections_leave_empty_to_keep_the_saved_credential()
                        }
                        error={tokenError}
                        value={token}
                        onChange={value => {
                            setToken(value);
                            setTokenError(undefined);
                        }}
                    />
                    <Field
                        label={m.desktop_connections_verified_host_fingerprint()}
                        description={m.desktop_connections_needed_only_for_a_host_that_is_new_to_this_computer()}
                        placeholder="SHA256:…"
                        value={fingerprint}
                        onChange={setFingerprint}
                    />
                </>
            )}
            {failure && (
                <Text variant="sm" color={trustStep ? 'secondary' : 'danger'} role={trustStep ? 'status' : 'alert'}>
                    {failure ? reasonOf(failure) : ''}
                </Text>
            )}
        </DialogLayout>
    );
}
