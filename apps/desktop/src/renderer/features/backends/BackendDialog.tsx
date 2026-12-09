import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { inlineLink, Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { useEffect, useRef, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import styles from './Backends.module.css';
import { SignInWaiting } from './SignInWaiting';
import { useSignInPending } from './useSignInPending';

import type { BackendConnection, BackendsBridge } from '../../../shared/backends';

/** Opens the form that adds a self-hosted backend: by signing in with the browser, or with a member credential. */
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

/** What a field of the form lacks, in a phrase; nothing when it is fine. A browser sign-in has no credential field. */
export function backendFieldProblems(
    fields: { url: string; token: string },
    withToken = true
): { url?: string; token?: string } {
    const url = normalizeBackendUrl(fields.url);
    const problems: { url?: string; token?: string } = {};

    if (!url) problems.url = 'Enter the backend address';
    else if (!/^https?:\/\/[^\s/]+/i.test(url)) problems.url = 'Enter an address such as https://backend.example';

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
            name: name.trim() || new URL(address).host,
            url: address,
            ...(ca.trim() && { ca: ca.trim() }),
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
            title="Add backend"
            description={
                browser ? 'Sign in to a self-hosted backend in your browser' : 'Connect to a self-hosted backend'
            }
            onSubmit={() => void submit()}
            actions={
                <>
                    {waiting && (
                        <Button color="secondary" onPress={() => void cancelSignIn()}>
                            Cancel sign-in
                        </Button>
                    )}
                    <Button type="submit" color="primary" fullWidth isPending={isPending}>
                        {browser ? 'Sign in with browser' : 'Add backend'}
                    </Button>
                </>
            }
        >
            <Button
                color="secondary"
                onPress={() => {
                    setSsh(!ssh);
                    setFailure('');
                }}
            >
                {ssh ? 'Transport: SSH' : 'Transport: HTTPS'}
            </Button>
            {ssh && (
                <>
                    <Field
                        label="SSH host"
                        description="Host or alias from your SSH config using native keys. First contact requires direct reachability; jump-only hosts are not supported"
                        value={host}
                        onChange={edited(setHost)}
                    />
                    <Field
                        label="Verified host fingerprint"
                        description="First connect to view the fingerprint, verify it independently, then enter it here to confirm"
                        value={fingerprint}
                        onChange={edited(setFingerprint)}
                    />
                </>
            )}
            <Field
                label="Name"
                description="Defaults to the address"
                placeholder="Team backend"
                autoFocus
                value={name}
                onChange={setName}
            />
            <Field
                label="URL"
                placeholder={ssh ? 'http://127.0.0.1:8443' : 'https://backend.example:8443'}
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
            {waiting && <SignInWaiting code={pending?.connectionId === null ? pending.verificationCode : undefined} />}
            {failure && (
                <Text variant="sm" color="danger" role="alert">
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

function RenameBackendForm({ bridge, connection }: { bridge: BackendsBridge; connection: BackendConnection }) {
    const { modal } = useModalContext();
    const [name, setName] = useState(connection.name);
    const [host, setHost] = useState(connection.ssh?.host ?? '');
    const [url, setUrl] = useState(connection.url);
    const [token, setToken] = useState('');
    const [fingerprint, setFingerprint] = useState('');
    const [failure, setFailure] = useState('');
    const [isPending, setIsPending] = useState(false);

    const submit = async () => {
        const next = name.trim();

        if (isPending) return;

        if (!next) {
            setFailure('Enter a name');
            return;
        }

        if (!connection.ssh && next === connection.name) {
            modal.cancel();
            return;
        }

        setIsPending(true);
        setFailure('');

        try {
            if (connection.ssh) {
                await bridge.addRemote({
                    id: connection.id,
                    name: next,
                    url: normalizeBackendUrl(url),
                    token,
                    ca: connection.ca ?? undefined,
                    ssh: { ...connection.ssh, host },
                    fingerprint: fingerprint || undefined,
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
            title={connection.ssh ? 'Edit SSH backend' : 'Rename backend'}
            onSubmit={() => void submit()}
            actions={
                <Button type="submit" color="primary" fullWidth isPending={isPending}>
                    Save
                </Button>
            }
        >
            <Field label="Name" autoFocus value={name} onChange={setName} />
            {connection.ssh && (
                <>
                    <Field label="SSH host" value={host} onChange={setHost} />
                    <Field label="Remote backend URL" value={url} onChange={setUrl} />
                    <Field label="Member credential" type="password" value={token} onChange={setToken} />
                    <Field label="Verified host fingerprint" value={fingerprint} onChange={setFingerprint} />
                </>
            )}
            {failure && (
                <Text variant="sm" color="danger" role="alert">
                    {failure}
                </Text>
            )}
        </DialogLayout>
    );
}
