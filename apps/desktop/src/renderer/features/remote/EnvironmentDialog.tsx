import { Button } from '@clowdy/components/Button';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { useState } from 'react';

import { isValidRemoteHost } from '../../../shared/remote';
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

import type { RemoteBridge, RemoteEnvironment } from '../../../shared/remote';

export interface EnvironmentDialogProps {
    bridge: RemoteBridge;
    /** The environment to edit; absent adds a new one. */
    environment?: RemoteEnvironment;
}

/** Opens the form that adds a remote environment, or edits `environment`. */
export function openEnvironmentDialog(props: EnvironmentDialogProps): void {
    if (props.environment) {
        openFormDialog({
            width: 480,
            component: <EnvironmentForm {...props} direct={props.environment.transport === 'direct'} />,
        });
    } else {
        openFormDialog({
            width: 480,
            ariaLabel: 'Add remote server',
            tabs: [
                { id: 'ssh', title: 'SSH', component: <EnvironmentForm {...props} direct={false} /> },
                { id: 'direct', title: 'Direct', component: <EnvironmentForm {...props} direct /> },
            ],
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

function EnvironmentForm({ bridge, environment, direct }: EnvironmentDialogProps & { direct: boolean }) {
    const { modal } = useModalContext();
    const [fields, setFields] = useState<EnvironmentFields>(() => fieldsOf(environment));
    // A field shows its error once the person has left it, and every field does after a first try to save.
    const [touched, setTouched] = useState<ReadonlySet<keyof EnvironmentFields>>(new Set());
    const [submitted, setSubmitted] = useState(false);
    const [failure, setFailure] = useState('');
    const [token, setToken] = useState('');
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
        if (direct && !isValidRemoteHost(fields.host.trim())) {
            setFailure('Enter a host name or address');
            return;
        }
        const destinationChanged =
            !!environment && (fields.host.trim() !== environment.host || Number(fields.port) !== environment.port);
        const missingPort = !fields.port.trim();
        const missingToken = (!environment || destinationChanged) && !token.trim();
        if (direct && (missingPort || missingToken)) {
            setFailure(
                missingPort && missingToken
                    ? 'Enter the port and server token'
                    : missingPort
                      ? 'Enter the port'
                      : 'Enter the server token'
            );
            return;
        }

        // Nothing changed: there is nothing to save, so the form just closes.
        if (environment && !token && !isChanged(fields, environment)) {
            modal.cancel();
            return;
        }

        setIsPending(true);
        setFailure('');

        let saved: RemoteEnvironment;
        try {
            const input = inputOf(fields, environment?.id);
            saved = await bridge.save(
                direct
                    ? {
                          id: environment?.id,
                          name: input.name,
                          host: input.host,
                          port: input.port,
                          transport: 'direct',
                          ...(token && { token }),
                      }
                    : input
            );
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
            className={styles.layout}
            title={environment ? 'Edit remote server' : 'Add remote server'}
            description={
                direct
                    ? 'Connect to a server on a network you trust'
                    : 'Connect to a Linux server over SSH with a key that needs no prompt'
            }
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
            <div className={direct ? styles.pair : undefined}>
                <Field
                    label="Host"
                    description={
                        direct
                            ? 'The server address on your trusted network'
                            : 'A host name, SSH target or alias from your ~/.ssh/config'
                    }
                    placeholder={direct ? '10.0.0.1' : 'deploy@build.example.com'}
                    {...field('host')}
                    onBlur={() => {
                        if (!direct) setFields(normalizeTarget);
                        leave('host')();
                    }}
                />
                {direct && <Field label="Port" inputMode="numeric" {...field('port')} />}
            </div>
            {direct ? (
                <>
                    <Field
                        label="Server token"
                        type="password"
                        value={token}
                        onChange={setToken}
                        onBlur={() => undefined}
                        description={
                            environment
                                ? 'Leave blank to keep the token. Enter it again when changing the host or port.'
                                : 'Enter the token from your server'
                        }
                    />
                    <Text variant="sm" color="secondary">
                        Clowdy does not encrypt this connection or verify your VPN or server identity. Use a network you
                        trust.
                    </Text>
                    <Text variant="sm" color="secondary">
                        Find your app bundle in Settings &gt; About, then choose its server-&lt;bundle&gt; release or
                        app release with the same bundle. Direct connections require a server release with direct
                        support; older releases may not have it. Choose linux-x64 for x86_64 or linux-arm64 for aarch64
                        or arm64 (<code>uname -m</code>), then copy the archive to the server.
                    </Text>
                    <Text as="div" variant="sm">
                        <Button
                            variant="inline"
                            color="primary"
                            size="sm"
                            href="https://github.com/reforma-ai/clowdy/releases"
                            target="_blank"
                            rel="noreferrer"
                        >
                            Download server archive from GitHub Releases
                        </Button>
                    </Text>
                    <Text variant="sm" color="secondary">
                        On the server, replace &lt;version&gt; and &lt;arch&gt; with the package values and run:
                        <br />
                        <code>tar -xzf clowdy-server-&lt;version&gt;-linux-&lt;arch&gt;.tar.gz</code>
                        <br />
                        <code>./clowdy-server-&lt;version&gt;-linux-&lt;arch&gt;/install.sh</code>
                    </Text>
                    <Text variant="sm" color="secondary">
                        Use the server's trusted-network IP and a free port, then copy the token securely:
                        <br />
                        <code>~/.local/bin/clowdy-server direct-enable &lt;ip&gt; &lt;port&gt;</code>
                        <br />
                        <code>~/.local/bin/clowdy-server restart</code>
                        <br />
                        <code>~/.local/bin/clowdy-server token-show</code>
                    </Text>
                </>
            ) : (
                <>
                    <div className={styles.pair}>
                        <Field label="User" placeholder="root" {...field('user')} />
                        <Field label="Port" placeholder="22" inputMode="numeric" {...field('port')} />
                    </div>
                    <Field
                        label="Identity file"
                        description="The private key SSH uses, or empty for your agent and default keys"
                        placeholder="~/.ssh/id_ed25519"
                        {...field('identityFile')}
                    />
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
