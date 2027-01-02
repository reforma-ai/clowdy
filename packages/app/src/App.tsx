import { CodeHighlighterDefaultsProvider } from '@clowdy/components/CodeHighlighter';
import { FileIconColorScheme } from '@clowdy/components/FileIcon';
import { ToastRegion } from '@clowdy/components/Toast';
import { LocaleProvider } from '@clowdy/i18n/react';
import { useEffect, useMemo } from 'react';

import { DesktopAuthGate } from './features/backends/DesktopAuthGate';
import { NativeActivityPopover } from './features/native-activity/ActivityPopover';
import { SshApprovals } from './features/sshKeys/SshApprovals';
import { SudoApprovals } from './features/sudo/SudoApprovals.tsx';
import { useColorScheme } from './shared/useColorScheme';
import { AppShell } from './shell/AppShell';
import { type RootStore, RootStoreProvider } from './stores';
import { useCodeHighlighterTheme } from './theme';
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
    const codeTheme = useCodeHighlighterTheme();
    const codeHighlighterDefaults = useMemo(() => ({ theme: codeTheme }), [codeTheme]);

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
                    <CodeHighlighterDefaultsProvider value={codeHighlighterDefaults}>
                        <DesktopAuthGate>
                            <AppShell />
                        </DesktopAuthGate>
                        <SshApprovals />
                        <SudoApprovals />
                        <NativeActivityPopover />
                        <ToastRegion wheelInversion={wheelInversion} />
                    </CodeHighlighterDefaultsProvider>
                </FileIconColorScheme>
            </RootStoreProvider>
        </LocaleProvider>
    );
}
