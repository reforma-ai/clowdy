// The real Browser panel of the web client over its real transport and the relay. Only the app around it is a fixture.
import { DaemonRegistry, enrolledTransport } from '../../../../packages/app/src/daemon/registry';
import { createWebBackendsBridge } from '../../../../packages/app/src/features/backends/webBackends';
import DeviceBrowserTabsPage from '../../../../packages/app/src/features/browser/DeviceBrowserTabsPage';
import { RootStoreProvider } from '../../../../packages/app/src/stores';
import { ToastRegion } from '../../../../packages/components/src/Toast';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

/** The page's streams, so the check can count them and cut one off. */
const streams: WebSocket[] = [];
window.WebSocket = class extends WebSocket {
    constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (String(url).includes('/browser-preview/stream')) streams.push(this);
    }
};

export async function mount(info: { token: string; machineId: string; projectId: string }) {
    // The web's own connection: what the device can do comes from the backend's answer, not from this check.
    const { bridge } = createWebBackendsBridge({ origin: location.origin, getToken: () => info.token });
    // Not `createWebRoot`: it shares its backends with the fixture app on this page, which would lose its Space.
    const daemons = new DaemonRegistry(undefined as never, {
        registerPrimary: false,
        ensureWorkspace: bridge.ensureWorkspace,
        createEnrolledTransport: enrolledTransport,
    });
    const { transport } = await daemons.openEnrolled({ connectionId: 'cloud', machineId: info.machineId });
    if (!transport.capabilities?.deviceBrowserTabs) throw new Error('The web does not know the device serves its tabs');
    Object.assign(window, {
        streams,
        // What the web does each time its window gets the focus: the backend gives the same session another token.
        renewToken: () => {
            transport.setToken?.(`${info.token}-renewed`);
            transport.setToken?.(info.token);
        },
    });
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
