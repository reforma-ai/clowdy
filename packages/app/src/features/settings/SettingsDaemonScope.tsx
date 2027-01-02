import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { type RootStore, type SettingsPage, useRootStore } from '../../stores';
import { DevicePicker } from '../backends/DevicePicker';
import { connectedTransport, type DeviceChoice, deviceChoices, useDevice } from '../backends/useDevice';
import { ReadFailed } from './ReadFailed';

/** Global settings pages whose whole state belongs to the daemon of the device chosen in the header. A page with preferences of this window as well scopes its own part. */
export const MACHINE_SCOPED_SETTINGS_PAGES: ReadonlySet<SettingsPage> = new Set([
    'developer-tools',
    'providers',
    'delegation',
    'skills',
    'mcp',
]);

function settingsDevice(root: RootStore) {
    const { devices, chosenId } = deviceChoices(root, root.ui.settingsDaemonId);
    return { devices, chosenId: chosenId ?? devices[0]?.daemonId, isDefault: chosenId === undefined };
}

/** The device the pages of Settings act on, in the header of each of them, when the user has several. */
export const MachineHeaderSelect = observer(function MachineHeaderSelect() {
    const root = useRootStore();
    const { devices, chosenId } = settingsDevice(root);
    return <DevicePicker devices={devices} chosenId={chosenId} onChoose={id => root.ui.setSettingsDaemonId(id)} />;
});

/** The connection to the device chosen in Settings, for a part of a page that is there without it too. */
export function useSettingsDevice() {
    const root = useRootStore();
    return useDevice(root, settingsDevice(root).chosenId);
}

/** The device Settings currently act on, if one is connected or chosen. */
export function selectedSettingsDevice(root: RootStore): DeviceChoice | undefined {
    const { devices, chosenId } = settingsDevice(root);
    return devices.find(device => device.daemonId === chosenId);
}

/** The transport of the device chosen in Settings, or `undefined` while it is not connected. */
export function selectedSettingsTransport(root: RootStore) {
    return connectedTransport(root, settingsDevice(root).chosenId);
}

/** Binds a page of Settings to the chosen device, and shows how far its connection is until it answers. */
export const SettingsDaemonScope = observer(function SettingsDaemonScope({
    children,
    isPart,
}: {
    children: ReactNode;
    /** The scope is a part of a page whose other settings stay while the device cannot be reached, and not the whole of it. */
    isPart?: boolean;
}) {
    const root = useRootStore();
    const { devices, chosenId, isDefault } = settingsDevice(root);
    const device = useDevice(root, chosenId);

    // The default is a choice from then on: a device that goes offline must not hand the page over to another one.
    useEffect(() => {
        if (isDefault && chosenId) root.ui.setSettingsDaemonId(chosenId);
    }, [root, isDefault, chosenId]);

    if (device.status === 'ready') {
        return (
            <PlaceTransportProvider key={chosenId} value={device.transport}>
                {children}
            </PlaceTransportProvider>
        );
    }

    const state =
        device.status === 'none' ? (
            <SettingsLayout.EmptyCard
                label={m.desktop_settings_no_device()}
                action={
                    <Button color="contrast" size="sm" onPress={() => root.ui.showSettingsPage('machines')}>
                        {m.desktop_connections_connect_machine()}
                    </Button>
                }
            />
        ) : device.status === 'failed' ? (
            <ReadFailed message={device.error} onRetry={device.retry} />
        ) : (
            <SettingsLayout.Loading
                label={m.desktop_connections_connecting_to_v0({
                    v0: devices.find(({ daemonId }) => daemonId === chosenId)?.name ?? '',
                })}
            />
        );

    return isPart ? state : <SettingsLayout.Page>{state}</SettingsLayout.Page>;
});

/** The rows of a page that belong to a device, apart from the preferences of this window and under the picker of the device they act on. */
export function DeviceSettingsSection({
    children,
    isShared,
}: {
    children: ReactNode;
    /** Every row in it goes from the chosen device to the person's others. */
    isShared?: boolean;
}) {
    return (
        <SettingsLayout.Section
            title={isShared ? m.desktop_settings_window_section() : m.desktop_settings_device_section()}
            description={
                isShared
                    ? m.desktop_settings_window_section_description()
                    : m.desktop_settings_device_section_description()
            }
            action={<MachineHeaderSelect />}
        >
            <SettingsDaemonScope isPart>
                <SettingsLayout.Card divided>{children}</SettingsLayout.Card>
            </SettingsDaemonScope>
        </SettingsLayout.Section>
    );
}
