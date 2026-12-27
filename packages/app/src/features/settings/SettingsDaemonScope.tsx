import { Button } from '@clowdy/components/Button';
import { ListBoxItem } from '@clowdy/components/List';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { Desktop, Laptop } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect, useState } from 'react';

import { LOCAL_DAEMON_ID, parseEnrolledDaemonId } from '../../bridge/daemons';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { type SettingsPage, useRootStore } from '../../stores';
import { ReadFailed } from './ReadFailed';

/** Global settings pages whose state belongs to the selected daemon (this device or an owned remote machine). */
export const MACHINE_SCOPED_SETTINGS_PAGES: ReadonlySet<SettingsPage> = new Set([
    'source-control',
    'providers',
    'skills',
    'mcp',
]);

function machineSelection(root: ReturnType<typeof useRootStore>) {
    const selectedId = root.ui.settingsDaemonId;
    const choices = root.availableCreateMachines?.({ ownerOnly: true, preferredDaemonId: selectedId }) ?? [];
    const keyOf = (daemonId: string, backendId?: string | null, machineId?: string) =>
        root.deviceIdentityKey?.(backendId, machineId) ?? machineId ?? daemonId;
    const devices = new Map<string, (typeof choices)[number]>();
    for (const choice of choices) {
        const key = keyOf(choice.daemonId, choice.backendId, choice.machineId);
        // Keep a selected route while it is available, including when Settings was opened from a chat.
        if (!devices.has(key) || choice.daemonId === selectedId) devices.set(key, choice);
    }
    const selectedRoute = choices.find(choice => choice.daemonId === selectedId);
    const savedRoute = parseEnrolledDaemonId(selectedId);
    const savedBackendId = savedRoute?.connectionId
        ? root.backends?.connectionOf(savedRoute.connectionId)?.backendId
        : undefined;
    const available = [...devices.values()];
    return {
        choices: available,
        selected:
            selectedRoute ??
            (savedRoute && devices.get(keyOf(selectedId, savedBackendId, savedRoute.machineId))) ??
            available[0],
    };
}

function choiceLabel(choice: { isLocal: boolean; name: string }): string {
    return choice.isLocal ? m.desktop_connections_this_device() : choice.name;
}

/** Header device selector shared across Providers, Source Control, Skills, and MCPs when remote machines exist. */
export const MachineHeaderSelect = observer(function MachineHeaderSelect() {
    const root = useRootStore();
    const { choices, selected } = machineSelection(root);
    if (choices.length <= 1 || !selected) return null;

    const Icon = selected.isLocal ? Laptop : Desktop;

    return (
        <Select
            aria-label={m.desktop_settings_target_device()}
            size="sm"
            icon={<Icon aria-hidden="true" />}
            items={choices.map(choice => ({ ...choice, label: choiceLabel(choice) }))}
            selectedKey={selected.daemonId}
            onSelectionChange={(key: unknown) => {
                if (typeof key === 'string' && choices.some(choice => choice.daemonId === key)) {
                    root.ui.setSettingsDaemonId(key);
                }
            }}
        >
            {item => {
                const ItemIcon = item.isLocal ? Laptop : Desktop;
                return <ListBoxItem id={item.daemonId} text={item.label} icon={<ItemIcon aria-hidden="true" />} />;
            }}
        </Select>
    );
});

/** Returns the transport for the machine currently selected in Settings, or `undefined` while a remote machine is still connecting. */
export function selectedSettingsTransport(root: ReturnType<typeof useRootStore>) {
    const { selected } = machineSelection(root);
    const targetId = selected?.daemonId ?? LOCAL_DAEMON_ID;
    const isRemote = targetId !== LOCAL_DAEMON_ID && selected?.connectionId && selected.machineId;

    if (!isRemote) {
        return root.cloudOnly ? undefined : root.transport;
    }

    const peer = root.enrolled.get(targetId);
    return peer?.phase === 'ready' ? peer.gatedTransport : undefined;
}

/**
 * Binds `PlaceTransportProvider` to the Settings page's selected device (local or enrolled remote daemon), opening
 * the remote daemon session on demand and showing a clear loading or error view until it answers.
 */
export const SettingsDaemonScope = observer(function SettingsDaemonScope({ children }: { children: ReactNode }) {
    const root = useRootStore();
    const { selected } = machineSelection(root);
    const [openError, setOpenError] = useState<string>('');
    const [retryTick, setRetryTick] = useState(0);

    const targetId = selected?.daemonId ?? LOCAL_DAEMON_ID;
    const isRemote = targetId !== LOCAL_DAEMON_ID && selected?.connectionId && selected.machineId;
    const peer = isRemote ? root.enrolled.get(targetId) : undefined;
    const entry = isRemote ? root.daemons.entryOf(targetId) : undefined;

    useEffect(() => {
        setOpenError('');
        if (!selected || selected.isLocal || !selected.connectionId || !selected.machineId) return;
        let active = true;
        void root
            .openEnrolledDaemon({
                connectionId: selected.connectionId,
                machineId: selected.machineId,
                ...(selected.backendId && { backendId: selected.backendId }),
            })
            .catch(error => {
                if (active) setOpenError(error instanceof Error ? error.message : String(error));
            });
        return () => {
            active = false;
        };
    }, [root, selected?.daemonId, selected?.connectionId, selected?.machineId, selected?.backendId, retryTick]);

    if (root.cloudOnly && !selected) {
        return (
            <SettingsLayout.Page>
                <SettingsLayout.EmptyCard
                    label="Add a machine to configure providers, skills, and tools"
                    action={
                        <Button color="contrast" size="sm" onPress={() => root.ui.showSettingsPage('machines')}>
                            {m.desktop_connections_connect_machine()}
                        </Button>
                    }
                />
            </SettingsLayout.Page>
        );
    }

    if (!isRemote) {
        return <PlaceTransportProvider value={root.transport}>{children}</PlaceTransportProvider>;
    }

    const entryFailed =
        entry?.status === 'offline' ||
        entry?.status === 'failed' ||
        entry?.status === 'revoked' ||
        entry?.status === 'unavailable';
    const failure =
        openError || (peer?.phase === 'unreachable' ? peer.loadError : '') || (entryFailed ? entry?.error : '');

    if (failure) {
        return (
            <SettingsLayout.Page>
                <ReadFailed
                    message={failure}
                    onRetry={() => {
                        setOpenError('');
                        setRetryTick(count => count + 1);
                    }}
                />
            </SettingsLayout.Page>
        );
    }

    if (!peer || peer.phase !== 'ready') {
        return (
            <SettingsLayout.Page>
                <PanelLoadingState label={m.desktop_connections_connecting_to_v0({ v0: selected.name })} />
            </SettingsLayout.Page>
        );
    }

    return <PlaceTransportProvider value={peer.gatedTransport}>{children}</PlaceTransportProvider>;
});
