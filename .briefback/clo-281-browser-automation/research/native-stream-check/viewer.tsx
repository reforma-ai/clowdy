// The real Browser panel of the web client over its real transport and the relay. Only the app around it is a fixture.
import { HttpTransport } from '../../../../packages/app/src/daemon/httpTransport';
import DeviceBrowserTabsPage from '../../../../packages/app/src/features/browser/DeviceBrowserTabsPage';
import { RootStoreProvider } from '../../../../packages/app/src/stores';
import { ToastRegion } from '../../../../packages/components/src/Toast';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

export function mount(info: { token: string; machineId: string; projectId: string; operations: string[] }) {
    const transport = new HttpTransport({
        url: `${location.origin}/v1/machines/${info.machineId}/daemon`,
        token: info.token,
        backendTunnel: true,
        isLocal: false,
        workspaceOperations: info.operations,
    } as never);
    const element = document.createElement('div');
    element.id = 'viewer';
    element.style.cssText =
        'position:fixed;inset:0;display:flex;flex-direction:column;z-index:99999;background:var(--color-surface)';
    document.body.append(element);
    const app = (window as never as { __clowdy: { root: never } }).__clowdy.root;
    createRoot(element).render(
        <StrictMode>
            <RootStoreProvider value={app}>
                <DeviceBrowserTabsPage
                    transport={transport}
                    projectId={info.projectId as never}
                    deviceName="Check Mac"
                    fallback={<p>Hosted browser</p>}
                />
                <ToastRegion />
            </RootStoreProvider>
        </StrictMode>
    );
    return transport.capabilities.deviceBrowserTabs;
}
