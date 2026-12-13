import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { inlineLink, Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import { useEffect, useRef, useState } from 'react';

import { SSH_FINGERPRINT_PROMPT } from '../../../shared/backends';
import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { SignInButton } from './CloudSignInHero';
import { SignInWaiting } from './SignInWaiting';
import { useSignInPending } from './useSignInPending';

import type { BackendConnection, BackendsBridge } from '../../../shared/backends';

/** Opens the form that adds a self-hosted backend: by signing in with the browser, or with a member credential. */
export function openAddBackendDialog(bridge: BackendsBridge): void {
    openFormDialog({ width: 480, ariaLabel: 'Add server', component: <AddBackendForm bridge={bridge} /> });
}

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
        ariaLabel: connection.ssh ? `Edit ${connection.name}` : `Rename ${connection.name}`,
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

    if (!url) problems.url = 'Enter the server address';
    else if (!/^https?:\/\/[^\s/]+/i.test(url)) problems.url = 'Enter an address such as https://server.example';

    if (withToken && !fields.token.trim()) problems.token = 'Enter the member credential';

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

/**
 * Add backend. Sign in with browser is the main way: main opens the backend's page in the system browser and waits there for
 * the person's approval, so the form shows that it waits and offers Cancel. A member credential from an administrator is the
 * other way, kept for backends without the web pages.
 */
function AddBackendForm({ bridge }: { bridge: BackendsBridge }) {
    const { modal } = useModalContext();
    const [mode, setMode] = useState<'browser' | 'credential'>('browser');
    const [ssh, setSsh] = useState(false);
    const [host, setHost] = useState('');
    const [fingerprint, setFingerprint] = useState('');
    const [name, setName] = useState('');
    const [url, setUrl] = useState('');
    const [token, setToken] = useState('');
    const [ca, setCa] = useState('');
    const [submitted, setSubmitted] = useState(false);
    const [failure, setFailure] = useState('');
    const [isPending, setIsPending] = useState(false);
    const [waiting, setWaiting] = useState(false);
    // Read by the cleanup and the rejection handler: a sign-in this form cancelled ends without an error.
    const waitingRef = useRef(false);
    const cancelledRef = useRef(false);
    const browser = !ssh && mode === 'browser';
    // Main's first answer for a host new to this computer is the fingerprint to check, a step of the flow rather than a failure.
    const trustStep = ssh && failure.startsWith(SSH_FINGERPRINT_PROMPT);
    const pending = useSignInPending(bridge);
    const problems = submitted ? backendFieldProblems({ url, token }, !browser) : {};

    // Closing the dialog while it waits cancels the sign-in, so main does not keep polling for a form that is gone.
    useEffect(
        () => () => {
            if (waitingRef.current) void bridge.cancelSignIn().catch(() => undefined);
        },
        [bridge]
    );

    const submit = async () => {
        if (isPending) return;

        setSubmitted(true);

        if (Object.keys(backendFieldProblems({ url, token }, !browser)).length > 0) return;

        const address = normalizeBackendUrl(url);
        const details = {
            name: name.trim() || (ssh && host.trim()) || new URL(address).host,
            url: address,
            // An SSH backend is reached over the tunnel at a plain loopback address: a certificate authority has no part in it.
            ...(!ssh && ca.trim() && { ca: ca.trim() }),
        };

        setIsPending(true);
        setFailure('');

        try {
            if (browser) {
                cancelledRef.current = false;
                waitingRef.current = true;
                setWaiting(true);
                await bridge.signIn(details);
            } else {
                await bridge.addRemote({
                    ...details,
                    token: token.trim(),
                    ...(ssh && { ssh: { host: host.trim() }, fingerprint: fingerprint.trim() || undefined }),
                });
            }

            waitingRef.current = false;
            modal.cancel();
        } catch (error) {
            waitingRef.current = false;
            setWaiting(false);
            setIsPending(false);

            // The main process checked the address, the credential or the sign-in: its words are the answer.
            if (!cancelledRef.current) setFailure(reasonOf(error));
        }
    };

    const cancelSignIn = async () => {
        cancelledRef.current = true;

        try {
            await bridge.cancelSignIn();
        } catch (error) {
            setFailure(reasonOf(error));
        }
    };

    const edited = (set: (value: string) => void) => (value: string) => {
        set(value);
        setFailure('');
    };

    return (
        <DialogLayout
            className={styles.form}
            title="Add server"
            description={
                browser ? 'Sign in to a self-hosted server in your browser' : 'Connect to a self-hosted server'
            }
            onSubmit={() => void submit()}
            actions={
                <SignInButton
                    type="submit"
                    signingIn={waiting}
                    verificationCode={pending?.connectionId === null ? pending.verificationCode : undefined}
                    loopback={pending?.connectionId === null ? pending.loopback : undefined}
                    pending={isPending && !waiting}
                    label={browser ? 'Sign in with browser' : 'Add server'}
                    color="contrast"
                    size="md"
                    fullWidth
                    onCancelSignIn={() => void cancelSignIn()}
                />
            }
        >
            <FormField layout="vertical">
                <FormField.Label>Connect with</FormField.Label>
                <ToggleButtonGroup
                    size="sm"
                    aria-label="Connect with"
                    selectedKeys={[ssh ? 'ssh' : 'https']}
                    isDisabled={isPending}
                    onSelectionChange={keys => {
                        setSsh(keys.has('ssh'));
                        setSubmitted(false);
                        setFailure('');
                    }}
                >
                    <ToggleButtonGroupItem value="https">HTTPS</ToggleButtonGroupItem>
                    <ToggleButtonGroupItem value="ssh">SSH</ToggleButtonGroupItem>
                </ToggleButtonGroup>
            </FormField>
            {ssh && (
                <>
                    <Field
                        label="SSH host"
                        description="Host or alias from your SSH config, with your own keys. The first connection must reach it directly, not through a jump host"
                        placeholder="build-host"
                        value={host}
                        onChange={edited(setHost)}
                    />
                    <Field
                        label="Verified host fingerprint"
                        description="Leave empty the first time and Clowdy shows the host's fingerprint. Check it with the host's administrator, then enter it here"
                        placeholder="SHA256:…"
                        value={fingerprint}
                        onChange={edited(setFingerprint)}
                    />
                </>
            )}
            <Field
                label="Name"
                description={ssh ? 'Defaults to the SSH host' : 'Defaults to the address'}
                placeholder="Team server"
                autoFocus
                value={name}
                onChange={setName}
            />
            <Field
                label={ssh ? 'Server address on the SSH host' : 'URL'}
                description={ssh ? 'The loopback address the server listens on, on that host' : undefined}
                placeholder={ssh ? 'http://127.0.0.1:8443' : 'https://server.example:8443'}
                error={problems.url}
                value={url}
                onChange={edited(setUrl)}
            />
            {!browser && (
                <Field
                    label="Member credential"
                    type="password"
                    description="Provided by your administrator"
                    error={problems.token}
                    value={token}
                    onChange={edited(setToken)}
                />
            )}
            {!ssh && (
                <FormField layout="vertical">
                    <FormField.Label>Certificate authority</FormField.Label>
                    <FormField.Description>Optional PEM certificate</FormField.Description>
                    <Textarea
                        aria-label="Certificate authority"
                        placeholder="-----BEGIN CERTIFICATE-----"
                        value={ca}
                        rows={4}
                        spellCheck={false}
                        onChange={edited(setCa)}
                    />
                </FormField>
            )}
            {waiting && pending?.connectionId === null && !pending.loopback && pending.verificationCode && (
                <SignInWaiting code={pending.verificationCode} />
            )}
            {failure && (
                <Text variant="sm" color={trustStep ? 'secondary' : 'danger'} role={trustStep ? 'status' : 'alert'}>
                    {failure}
                </Text>
            )}
            {/* An inline button takes the type around it: the line sets the dialog's small text and the underline marks it as a link. */}
            {!isPending && !ssh && (
                <Text variant="sm">
                    <Button
                        variant="inline"
                        color="secondary"
                        className={inlineLink}
                        onPress={() => {
                            setMode(browser ? 'credential' : 'browser');
                            setSubmitted(false);
                            setFailure('');
                        }}
                    >
                        {browser ? 'Use a member credential instead' : 'Sign in with browser instead'}
                    </Button>
                </Text>
            )}
        </DialogLayout>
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
    changed: 'Required when the host or address changes',
    refused: 'Required: the server refused the saved credential',
    missing: 'Required: no credential is saved on this computer',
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
    const [failure, setFailure] = useState('');
    const [isPending, setIsPending] = useState(false);
    const need = connection.ssh ? sshCredentialNeed(connection, { host, url }) : undefined;
    const trustStep = failure.startsWith(SSH_FINGERPRINT_PROMPT);

    const submit = async () => {
        const next = name.trim();

        if (isPending) return;

        if (!next) {
            setFailure('Enter a name');
            return;
        }

        const typed = token.trim();
        const verified = fingerprint.trim();
        // Only the name changed: a rename, which sends nothing to the backend, so it works while the backend is unreachable.
        const nameOnly = need !== 'changed' && !typed && !verified;

        if (connection.ssh && !typed && need !== undefined && !(nameOnly && next !== connection.name)) {
            setTokenError('Enter the member credential');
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
            setFailure(reasonOf(error));
            setIsPending(false);
        }
    };

    return (
        <DialogLayout
            className={styles.form}
            title={connection.ssh ? 'Edit SSH server' : 'Rename server'}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="contrast" fullWidth isPending={isPending}>
                    Save
                </Button>
            }
        >
            <Field label="Name" autoFocus={focus === 'name'} value={name} onChange={setName} />
            {connection.ssh && (
                <>
                    <Field label="SSH host" value={host} onChange={setHost} />
                    <Field label="Server address on the SSH host" value={url} onChange={setUrl} />
                    <Field
                        label="Member credential"
                        type="password"
                        autoFocus={focus === 'credential'}
                        description={need ? CREDENTIAL_HELP[need] : 'Leave empty to keep the saved credential'}
                        error={tokenError}
                        value={token}
                        onChange={value => {
                            setToken(value);
                            setTokenError(undefined);
                        }}
                    />
                    <Field
                        label="Verified host fingerprint"
                        description="Needed only for a host that is new to this computer"
                        placeholder="SHA256:…"
                        value={fingerprint}
                        onChange={setFingerprint}
                    />
                </>
            )}
            {failure && (
                <Text variant="sm" color={trustStep ? 'secondary' : 'danger'} role={trustStep ? 'status' : 'alert'}>
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
}
