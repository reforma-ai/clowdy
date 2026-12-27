import { Button } from '@clowdy/components/Button';
import { PanelLoadingState } from '@clowdy/components/Panel';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { type ReactNode, useEffect } from 'react';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { type RootStore, type SettingsPage, useRootStore } from '../../stores';
import { DevicePicker } from '../backends/DevicePicker';
import { connectedTransport, deviceChoices, useDevice } from '../backends/useDevice';
import { ReadFailed } from './ReadFailed';

/** Global settings pages whose state belongs to the daemon of the device chosen in the header. */
export const MACHINE_SCOPED_SETTINGS_PAGES: ReadonlySet<SettingsPage> = new Set([
    'source-control',
    'providers',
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

/** The transport of the device chosen in Settings, or `undefined` while it is not connected. */
export function selectedSettingsTransport(root: RootStore) {
    return connectedTransport(root, settingsDevice(root).chosenId);
}

/** Binds a page of Settings to the chosen device, and shows how far its connection is until it answers. */
export const SettingsDaemonScope = observer(function SettingsDaemonScope({ children }: { children: ReactNode }) {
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

    return (
        <SettingsLayout.Page>
            {device.status === 'none' ? (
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
                <PanelLoadingState
                    label={m.desktop_connections_connecting_to_v0({
                        v0: devices.find(({ daemonId }) => daemonId === chosenId)?.name ?? '',
                    })}
                />
            )}
        </SettingsLayout.Page>
    );
});
