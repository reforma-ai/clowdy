import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { FormField } from '@clowdy/components/FormField';
import { Input } from '@clowdy/components/Input';
import { ListBoxItem } from '@clowdy/components/List';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openConfirmModal, openFormDialog } from '@clowdy/components/modals';
import { Select } from '@clowdy/components/Select';
import { Text } from '@clowdy/components/Text';
import { useEffect, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';

import type { LocalDirectStatus } from '@clowdy/protocol';

const NETWORK_NOTE = 'Plain HTTP: use only on a trusted network such as your LAN, Tailscale or a VPN';

/** Incoming access belongs to this computer, independently of the selected backend. */
export function LocalConnectionDetails() {
    const [status, setStatus] = useState<LocalDirectStatus>();
    const [error, setError] = useState('');
    const [key, setKey] = useState<string>();
    const [busy, setBusy] = useState(true);
    const bridge = window.desktop;

    const refresh = async () => {
        if (!bridge?.localDirectStatus) throw new Error('Incoming access settings are unavailable');
        setStatus(await bridge.localDirectStatus());
    };
    useEffect(() => {
        let active = true;
        bridge
            ?.localDirectStatus?.()
            .then(value => {
                if (active) setStatus(value);
            })
            .catch(error => {
                if (active) setError(reasonOf(error));
            })
            .finally(() => {
                if (active) setBusy(false);
            });
        if (!bridge?.localDirectStatus) {
            setError('Incoming access settings are unavailable');
            setBusy(false);
        }
        return () => {
            active = false;
        };
    }, [bridge]);

    const change = (rotate: boolean) =>
        openConfirmModal({
            title: rotate ? 'Rotate API key?' : 'Turn off incoming access?',
            message: rotate
                ? 'Connected devices will lose access until they use the new API key'
                : 'Connected devices will lose access to this computer',
            confirmLabel: rotate ? 'Rotate key' : 'Turn off',
            destructive: true,
            errorIn: 'dialog',
            onConfirm: async () => {
                setBusy(true);
                setKey(undefined);
                try {
                    if (rotate) {
                        if (!bridge?.rotateLocalDirectKey) throw new Error('Incoming access settings are unavailable');
                        setKey((await bridge.rotateLocalDirectKey()).key);
                    } else {
                        if (!bridge?.revokeLocalDirectAccess)
                            throw new Error('Incoming access settings are unavailable');
                        await bridge.revokeLocalDirectAccess();
                    }
                    await refresh();
                } finally {
                    setBusy(false);
                }
            },
        });
    const enable = () =>
        openFormDialog({
            width: 440,
            component: (
                <EnableDirect
                    onEnabled={async value => {
                        setKey(value.key);
                        await refresh();
                    }}
                />
            ),
        });
    const address = status && status.status !== 'off' ? status : undefined;
    const url = address
        ? `http://${address.host.includes(':') ? `[${address.host}]` : address.host}:${address.port}`
        : '';
    return (
        <>
            <FormField layout="vertical">
                <FormField.Label>Connection</FormField.Label>
                <Text variant="sm" color="secondary">
                    {busy
                        ? 'Checking connection…'
                        : status?.status === 'on'
                          ? 'Incoming access is on'
                          : status?.status === 'off'
                            ? 'Incoming access is off'
                            : status?.status === 'managed-by-env'
                              ? 'Managed by server configuration'
                              : status?.status === 'failed'
                                ? status.reason
                                : error || 'Connection status unavailable'}
                </Text>
            </FormField>
            <Text variant="sm" color="secondary">
                {NETWORK_NOTE}
            </Text>
            {address && (
                <>
                    <Detail label={status?.status === 'on' ? 'Listening URL' : 'Configured URL'} value={url} />
                    <Detail label="Host" value={address.host} />
                    <Detail label="Port" value={String(address.port)} />
                </>
            )}
            {key && (
                <div data-testid="direct-key">
                    <Detail label="API key" value={key} />
                    <Text variant="sm" color="secondary">
                        This API key will not be shown again
                    </Text>
                    <Button size="sm" variant="filling" color="secondary" onPress={() => setKey(undefined)}>
                        Dismiss key
                    </Button>
                </div>
            )}
            {status?.status === 'off' && (
                <Button variant="filled" isDisabled={busy} onPress={enable}>
                    Turn on incoming access
                </Button>
            )}
            {(status?.status === 'on' || status?.status === 'failed' || status?.status === 'managed-by-env') && (
                <>
                    {status.status !== 'managed-by-env' && (
                        <Button variant="filling" color="secondary" isDisabled={busy} onPress={() => change(true)}>
                            Rotate key
                        </Button>
                    )}
                    <Button variant="filling" color="danger" isDisabled={busy} onPress={() => change(false)}>
                        Turn off
                    </Button>
                </>
            )}
        </>
    );
}

function Detail({ label, value }: { label: string; value: string }) {
    return (
        <FormField layout="vertical">
            <FormField.Label>{label}</FormField.Label>
            <div className="flex min-w-0 items-center justify-between gap-2">
                <Text variant="sm" select="all" className="min-w-0 break-all">
                    {value}
                </Text>
                <CopyButton size="xs" value={value} aria-label={`Copy ${label.toLowerCase()}`} />
            </div>
        </FormField>
    );
}

function EnableDirect({ onEnabled }: { onEnabled: (value: { key: string }) => Promise<void> }) {
    const { modal } = useModalContext();
    const [addresses, setAddresses] = useState<{ name: string; address: string }[]>([]);
    const [host, setHost] = useState('');
    const [port, setPort] = useState('4747');
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState('');
    useEffect(() => {
        let active = true;
        window.desktop
            ?.localDirectInterfaces?.()
            .then(values => {
                if (active) {
                    setAddresses(values);
                    setHost(values[0]?.address ?? '');
                }
            })
            .catch(error => {
                if (active) setError(reasonOf(error));
            })
            .finally(() => {
                if (active) setBusy(false);
            });
        if (!window.desktop?.localDirectInterfaces) setBusy(false);
        return () => {
            active = false;
        };
    }, []);
    const submit = async () => {
        setBusy(true);
        modal.setDismissable(false);
        setError('');
        try {
            if (!window.desktop?.enableLocalDirectAccess) throw new Error('Incoming access settings are unavailable');
            const value = await window.desktop.enableLocalDirectAccess({ host, port: Number(port) });
            await onEnabled(value);
            modal.cancel();
        } catch (error) {
            setError(reasonOf(error));
        } finally {
            modal.setDismissable(true);
            setBusy(false);
        }
    };
    const validPort = /^\d+$/.test(port) && Number(port) > 0 && Number(port) <= 65535;
    return (
        <DialogLayout
            title="Turn on incoming access"
            description={NETWORK_NOTE}
            actions={
                <>
                    <Button variant="filled" isDisabled={busy || !host || !validPort} onPress={() => void submit()}>
                        {busy ? 'Turning on…' : 'Turn on incoming access'}
                    </Button>
                    <Button variant="filling" color="secondary" isDisabled={busy} onPress={() => modal.cancel()}>
                        Cancel
                    </Button>
                </>
            }
        >
            <FormField layout="vertical">
                <FormField.Label>Address</FormField.Label>
                <Select
                    aria-label="Address"
                    items={addresses.map(value => ({ id: value.address, label: `${value.name}: ${value.address}` }))}
                    selectedKey={host}
                    isDisabled={busy}
                    onSelectionChange={(value: unknown) => {
                        if (typeof value === 'string') setHost(value);
                    }}
                >
                    {value => <ListBoxItem id={value.id} text={value.label} />}
                </Select>
                {!busy && addresses.length === 0 && (
                    <FormField.Description>No network addresses are available</FormField.Description>
                )}
            </FormField>
            <FormField layout="vertical">
                <FormField.Label>Port</FormField.Label>
                <Input
                    type="text"
                    aria-label="Port"
                    value={port}
                    inputMode="numeric"
                    isDisabled={busy}
                    onChange={setPort}
                />
            </FormField>
            {error && (
                <Text role="alert" color="danger" variant="sm">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
