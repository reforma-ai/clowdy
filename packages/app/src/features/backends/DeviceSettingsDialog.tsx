import { Button } from '@clowdy/components/Button';
import { Input } from '@clowdy/components/Input';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Tab, TabList, TabPanel, Tabs } from 'react-aria-components';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { RootStoreProvider } from '../../stores';
import { reasonOf } from '../remote/remoteActions';
import { DatabaseMaintenanceRow } from '../settings/DatabaseMaintenanceRow';
import { ReadFailed } from '../settings/ReadFailed';
import { SleepModeRow } from '../settings/SleepModeRow';
import { MAX_MACHINE_NAME_LENGTH } from './backendActions';
import { DeviceIsolationSettings } from './DeviceIsolationSettings';
import styles from './DeviceSettingsDialog.module.css';
import { ShareMachineAccess, type ShareMachineAccessProps } from './ShareMachineAccess';
import { type DeviceConnection, deviceChoices, useDevice } from './useDevice';

import type { ReactNode } from 'react';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';

export type DeviceSettingsRow = 'machines.sleep-mode' | 'machines.database';

export interface DeviceSettingsTarget {
    daemonId: string;
    name: string;
    rename?: { save: (name: string) => Promise<void>; maxLength?: number };
    access?: Omit<ShareMachineAccessProps, 'onPendingChange'>;
}

interface DeviceSettingsOptions {
    highlight?: DeviceSettingsRow;
    initialTab?: 'general' | 'sharing';
}

export function openDeviceSettingsDialog(
    root: RootStore | null | undefined,
    target: DeviceSettingsTarget,
    options: DeviceSettingsOptions = {}
): void {
    openFormDialog({
        width: 540,
        component: root ? (
            <ConnectedDeviceSettingsDialog root={root} target={target} {...options} />
        ) : (
            <DeviceSettingsDialog target={target} initialTab={options.initialTab} />
        ),
    });
}

const ConnectedDeviceSettingsDialog = observer(function ConnectedDeviceSettingsDialog({
    root,
    target,
    highlight,
    initialTab,
}: {
    root: RootStore;
    target: DeviceSettingsTarget;
} & DeviceSettingsOptions) {
    // SSH and Cloud can be aliases for the same device, but an unavailable device must never switch to another machine.
    const daemonId = deviceChoices(root, target.daemonId).chosenId ?? target.daemonId;
    const device = useDevice(root, daemonId);
    return (
        <DeviceSettingsDialog
            target={target}
            initialTab={initialTab}
            transport={device.transport}
            maintenance={
                <DeviceMaintenanceSettings
                    root={root}
                    device={device}
                    daemonId={daemonId}
                    name={target.name}
                    highlight={highlight}
                />
            }
        />
    );
});

function useIsolationCapability(transport: Transport | undefined): boolean {
    const [supported, setSupported] = useState<Transport>();
    const relayedCapability = transport?.capabilities?.agentIsolation;
    useEffect(() => {
        if (typeof transport?.getHealth !== 'function' || relayedCapability === false) return;
        const request = new AbortController();
        void transport.getHealth(request.signal).then(
            health => {
                if (!request.signal.aborted) setSupported(health.agentIsolation ? transport : undefined);
            },
            () => {
                if (!request.signal.aborted) setSupported(undefined);
            }
        );
        return () => request.abort();
    }, [transport, relayedCapability]);

    return transport !== undefined && supported === transport && relayedCapability !== false;
}

function DeviceSettingsDialog({
    target,
    transport,
    maintenance,
    initialTab = 'general',
}: {
    target: DeviceSettingsTarget;
    transport?: Transport;
    maintenance?: ReactNode;
    initialTab?: DeviceSettingsOptions['initialTab'];
}) {
    const [name, setName] = useState(target.name);
    const [selected, setSelected] = useState<string>(initialTab);
    const hasIsolation = useIsolationCapability(transport);
    const { modal } = useModalContext();
    const pending = useRef(0);
    const setPending = useCallback(
        (saving: boolean) => {
            pending.current += saving ? 1 : -1;
            modal.setDismissable(pending.current === 0);
        },
        [modal]
    );

    return (
        <DialogLayout title={m.desktop_settings_device_section()} description={name}>
            <Tabs
                selectedKey={selected === 'security' && !hasIsolation ? 'general' : selected}
                onSelectionChange={key => setSelected(String(key))}
            >
                <TabList aria-label={m.desktop_settings_device_section()} className={styles.tabs}>
                    <Tab id="general" className={styles.tab}>
                        {m.device_settings_general()}
                    </Tab>
                    {hasIsolation && (
                        <Tab id="security" className={styles.tab}>
                            {m.device_isolation_tab()}
                        </Tab>
                    )}
                    <Tab id="sharing" className={styles.tab}>
                        {m.device_settings_sharing()}
                    </Tab>
                </TabList>
                <TabPanel id="general" shouldForceMount className={styles.panel}>
                    {target.rename && (
                        <DeviceNameRow
                            name={name}
                            rename={target.rename}
                            onSaved={setName}
                            onPendingChange={setPending}
                        />
                    )}
                    {maintenance}
                </TabPanel>
                {hasIsolation && transport && (
                    <TabPanel id="security" shouldForceMount className={styles.panel}>
                        <DeviceIsolationSettings transport={transport} onPendingChange={setPending} />
                    </TabPanel>
                )}
                <TabPanel id="sharing" shouldForceMount className={styles.panel}>
                    {target.access ? (
                        <ShareMachineAccess {...target.access} onPendingChange={setPending} />
                    ) : (
                        <SettingsLayout.EmptyCard label={m.device_settings_sharing_unavailable()} />
                    )}
                </TabPanel>
            </Tabs>
        </DialogLayout>
    );
}

function DeviceNameRow({
    name,
    rename,
    onSaved,
    onPendingChange,
}: {
    name: string;
    rename: NonNullable<DeviceSettingsTarget['rename']>;
    onSaved: (name: string) => void;
    onPendingChange: (pending: boolean) => void;
}) {
    const [draft, setDraft] = useState(name);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    const next = draft.trim();
    const canSave = Boolean(next) && next !== name && !saving;

    const save = async () => {
        if (!canSave) return;
        setSaving(true);
        onPendingChange(true);
        try {
            await rename.save(next);
            onSaved(next);
            setDraft(next);
        } catch (failure) {
            setError(reasonOf(failure instanceof Error ? failure : String(failure)));
        } finally {
            onPendingChange(false);
            setSaving(false);
        }
    };

    return (
        <form
            onSubmit={event => {
                event.preventDefault();
                void save();
            }}
        >
            <SettingsLayout.Card>
                <SettingsLayout.Row title={m.device_settings_name()} stacked>
                    <div className={styles.nameControls}>
                        <Input
                            type="text"
                            size="sm"
                            spellCheck={false}
                            isDisabled={saving}
                            maxLength={rename.maxLength ?? MAX_MACHINE_NAME_LENGTH}
                            value={draft}
                            onChange={value => {
                                setDraft(value);
                                setError('');
                            }}
                        />
                        <Button
                            variant="filled"
                            size="sm"
                            color="contrast"
                            type="submit"
                            isDisabled={!canSave}
                            isPending={saving}
                        >
                            {m.common_save()}
                        </Button>
                    </div>
                </SettingsLayout.Row>
                {error && (
                    <SettingsLayout.Block>
                        <Text variant="sm" color="danger" role="alert">
                            {error}
                        </Text>
                    </SettingsLayout.Block>
                )}
            </SettingsLayout.Card>
        </form>
    );
}

function DeviceMaintenanceSettings({
    root,
    device,
    daemonId,
    name,
    highlight,
}: {
    root: RootStore;
    device: DeviceConnection;
    daemonId: string;
    name: string;
    highlight?: DeviceSettingsRow;
}) {
    const rows = useRef<HTMLDivElement>(null);
    const ready = device.status === 'ready';

    useEffect(() => {
        if (!highlight || !ready) return;
        const row = rows.current?.querySelector(`[data-settings-search-id="${highlight}"]`);
        row?.scrollIntoView?.({ block: 'nearest' });
        row?.setAttribute('data-settings-search-highlight', '');
    }, [highlight, ready]);

    if (device.status === 'failed') return <ReadFailed message={device.error} onRetry={device.retry} />;
    if (device.status !== 'ready')
        return <SettingsLayout.Loading label={m.desktop_connections_connecting_to_v0({ v0: name })} />;

    return (
        <RootStoreProvider value={root}>
            <PlaceTransportProvider key={daemonId} value={device.transport}>
                <div ref={rows}>
                    <SettingsLayout.Card>
                        <SleepModeRow />
                        <DatabaseMaintenanceRow />
                    </SettingsLayout.Card>
                </div>
            </PlaceTransportProvider>
        </RootStoreProvider>
    );
}
