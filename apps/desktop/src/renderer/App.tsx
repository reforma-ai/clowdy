import { FileIconColorScheme } from '@clowdy/components/FileIcon';
import { ToastRegion } from '@clowdy/components/Toast';
import { useEffect } from 'react';

import { root } from './root';
import { NativeSurface } from './shared/NativeSurface';
import { useColorScheme } from './shared/useColorScheme';
import { Shell } from './shell/Shell';
import { RootStoreProvider } from './stores';
import { toastWheelInversion } from './toastWheelInversion';

/** Read the device setting for the latest native scroll event when available. */
function wheelInversion(event: WheelEvent): boolean | undefined {
    try {
        return toastWheelInversion(event, window.desktop?.nativeScroll?.snapshot?.());
    } catch {
        return undefined;
    }
}

export function App() {
    const scheme = useColorScheme();

    // After the first render: an update on its first launch that never gets here is rolled back.
    useEffect(() => void window.desktop?.ready(), []);

    return (
        <RootStoreProvider value={root}>
            <FileIconColorScheme value={scheme}>
                <Shell />
                <ToastRegion
                    wheelInversion={wheelInversion}
                    wrapToast={node => <NativeSurface>{node}</NativeSurface>}
                />
            </FileIconColorScheme>
        </RootStoreProvider>
    );
}
