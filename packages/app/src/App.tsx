import { FileIconColorScheme } from '@clowdy/components/FileIcon';
import { ToastRegion } from '@clowdy/components/Toast';
import { LocaleProvider } from '@clowdy/i18n/react';
import { useEffect } from 'react';

import { DesktopAuthGate } from './features/backends/DesktopAuthGate';
import { NativeActivityPopover } from './features/native-activity/ActivityPopover';
import { SshApprovals } from './features/sshKeys/SshApprovals';
import { useColorScheme } from './shared/useColorScheme';
import { AppShell } from './shell/AppShell';
import { type RootStore, RootStoreProvider } from './stores';
import { toastWheelInversion } from './toastWheelInversion';
import { showUpdateApplied } from './updateOffer';

/** Read the device setting for the latest native scroll event when available. */
function wheelInversion(event: WheelEvent): boolean | undefined {
    try {
        return toastWheelInversion(event, window.desktop?.nativeScroll?.snapshot?.());
    } catch {
        return undefined;
    }
}

export function App({ root }: { root: RootStore }) {
    const scheme = useColorScheme();

    // After the first render: an update on its first launch that never gets here is rolled back.
    useEffect(() => {
        void window.desktop?.ready().then(announce => {
            if (announce) showUpdateApplied();
        });
    }, []);

    return (
        <LocaleProvider>
            <RootStoreProvider value={root}>
                <FileIconColorScheme value={scheme}>
                    <DesktopAuthGate>
                        <AppShell />
                    </DesktopAuthGate>
                    <SshApprovals />
                    <NativeActivityPopover />
                    <ToastRegion wheelInversion={wheelInversion} />
                </FileIconColorScheme>
            </RootStoreProvider>
        </LocaleProvider>
    );
}
