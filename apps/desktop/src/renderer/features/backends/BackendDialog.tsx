import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { inlineLink, Text } from '@clowdy/components/Text';
import { Textarea } from '@clowdy/components/Textarea';
import { ToggleButtonGroup, ToggleButtonGroupItem } from '@clowdy/components/ToggleButtonGroup';
import * as m from '@clowdy/i18n/messages';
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
    openFormDialog({
        width: 480,
        ariaLabel: m.desktop_connections_add_server(),
        component: <AddBackendForm bridge={bridge} />,
    });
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
    const [failure, setFailure] = useState<string | Error>('');
    const [isPending, setIsPending] = useState(false);
    const [waiting, setWaiting] = useState(false);
    // Read by the cleanup and the rejection handler: a sign-in this form cancelled ends without an error.
    const waitingRef = useRef(false);
    const cancelledRef = useRef(false);
    const browser = !ssh && mode === 'browser';
    // Main's first answer for a host new to this computer is the fingerprint to check, a step of the flow rather than a failure.
    const trustStep =
        ssh &&
        (failure instanceof Error ? failure.message : failure)
            .replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
            .startsWith(SSH_FINGERPRINT_PROMPT);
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
            if (!cancelledRef.current) setFailure(error instanceof Error ? error : String(error));
        }
    };

    const cancelSignIn = async () => {
        cancelledRef.current = true;

        try {
            await bridge.cancelSignIn();
        } catch (error) {
            setFailure(error instanceof Error ? error : String(error));
        }
    };

    const edited = (set: (value: string) => void) => (value: string) => {
        set(value);
        setFailure('');
    };

    return (
        <DialogLayout
            className={styles.form}
            title={m.desktop_connections_add_server()}
            description={
                browser
                    ? m.desktop_connections_sign_in_to_a_self_hosted_server_in_your_browser()
                    : m.desktop_connections_connect_to_a_self_hosted_server()
            }
            onSubmit={() => void submit()}
            actions={
                <SignInButton
                    type="submit"
                    signingIn={waiting}
                    verificationCode={pending?.connectionId === null ? pending.verificationCode : undefined}
                    loopback={pending?.connectionId === null ? pending.loopback : undefined}
                    pending={isPending && !waiting}
                    label={browser ? m.desktop_connections_sign_in_with_browser() : m.desktop_connections_add_server()}
                    color="contrast"
                    size="md"
                    fullWidth
                    onCancelSignIn={() => void cancelSignIn()}
                />
            }
        >
            <FormField layout="vertical">
                <FormField.Label>{m.desktop_connections_connect_with()}</FormField.Label>
                <ToggleButtonGroup
                    size="sm"
                    aria-label={m.desktop_connections_connect_with()}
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
                        label={m.desktop_connections_ssh_host()}
                        description={m.desktop_connections_host_or_alias_from_your_ssh_config_with_your_own_keys_the_first_connection_must_reach_it_directly_not_through_a_jump_host()}
                        placeholder="build-host"
                        value={host}
                        onChange={edited(setHost)}
                    />
                    <Field
                        label={m.desktop_connections_verified_host_fingerprint()}
                        description={m.desktop_connections_leave_empty_the_first_time_and_clowdy_shows_the_host_s_fingerprint_check_it_with_the_host_s_administrator_then_enter_it_here()}
                        placeholder="SHA256:…"
                        value={fingerprint}
                        onChange={edited(setFingerprint)}
                    />
                </>
            )}
            <Field
                label={m.desktop_settings_copy_name()}
                description={
                    ssh
                        ? m.desktop_connections_defaults_to_the_ssh_host()
                        : m.desktop_connections_defaults_to_the_address()
                }
                placeholder={m.desktop_connections_team_server()}
                autoFocus
                value={name}
                onChange={setName}
            />
            <Field
                label={ssh ? m.desktop_connections_server_address_on_the_ssh_host() : 'URL'}
                description={
                    ssh ? m.desktop_connections_the_loopback_address_the_server_listens_on_on_that_host() : undefined
                }
                placeholder={ssh ? 'http://127.0.0.1:8443' : 'https://server.example:8443'}
                error={problems.url}
                value={url}
                onChange={edited(setUrl)}
            />
            {!browser && (
                <Field
                    label={m.desktop_connections_member_credential()}
                    type="password"
                    description={m.desktop_connections_provided_by_your_administrator()}
                    error={problems.token}
                    value={token}
                    onChange={edited(setToken)}
                />
            )}
            {!ssh && (
                <FormField layout="vertical">
                    <FormField.Label>{m.desktop_connections_certificate_authority()}</FormField.Label>
                    <FormField.Description>{m.desktop_connections_optional_pem_certificate()}</FormField.Description>
                    <Textarea
                        aria-label={m.desktop_connections_certificate_authority()}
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
                    {failure ? reasonOf(failure) : ''}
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
                        {browser
                            ? m.desktop_connections_use_a_member_credential_instead()
                            : m.desktop_connections_sign_in_with_browser_instead()}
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
