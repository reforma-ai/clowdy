/** Screenshot scene, mounted from screenshot.ts --eval after ?fixtures=static has booted. No real device is contacted. */

import { resolveChannelConfig } from '@clowdy/app/daemon/channelConfig';
import { FixtureTransport } from '@clowdy/app/daemon/fixtureTransport';
import { TransportError } from '@clowdy/app/daemon/transport';
import DeviceBrowserTabsPage from '@clowdy/app/features/browser/DeviceBrowserTabsPage';
import { RootStoreProvider } from '@clowdy/app/stores';
import { ToastRegion } from '@clowdy/components/Toast';
import { createRoot } from 'react-dom/client';

import type { RootStore } from '@clowdy/app/stores';
import type { DesktopTab, DeviceBrowserTabRequest, DeviceBrowserTabs, ProjectId } from '@clowdy/protocol';

const icon =
    'data:image/svg+xml,' +
    encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" rx="4" fill="#bb5e45"/><path d="M4 8h8M8 4v8" stroke="white"/></svg>'
    );
const tabs: DesktopTab[] = [
    {
        tabId: 'one',
        url: 'https://example.test/dashboard',
        title: 'Workspace dashboard',
        favicon: icon,
        selected: true,
        controlled: false,
    },
    { tabId: 'two', url: 'https://example.test/activity', title: 'Activity', selected: false, controlled: true },
    { tabId: 'file', selected: false, controlled: false },
];

export function mountScene(state: 'page' | 'strip' | 'empty' | 'closed' | 'error', width = 650) {
    const root = (window as Window & { __clowdy: { root: RootStore } }).__clowdy.root;
    document.getElementById('root')!.style.display = 'none';
    const container = document.createElement('div');
    container.style.cssText = `width:${width}px;height:640px;display:flex;border:1px solid var(--color-surface-border);background:var(--color-surface);margin:24px auto;overflow:hidden`;
    container.dataset.deviceTabsScene = '';
    document.body.append(container);
    let listing: DeviceBrowserTabs =
        state === 'closed' ? { state: 'closed' } : { state: 'open', tabs: state === 'empty' ? [] : tabs };
    const canvas = document.createElement('canvas');
    canvas.width = 1000;
    canvas.height = 700;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#f8f6f1';
    context.fillRect(0, 0, 1000, 700);
    context.fillStyle = '#282522';
    context.font = 'bold 36px sans-serif';
    context.fillText('Workspace dashboard', 48, 80);
    context.font = '20px sans-serif';
    context.fillText('This page keeps the size of its tab in the Mac app', 48, 122);
    context.strokeStyle = '#bb5e45';
    context.lineWidth = 4;
    context.strokeRect(2, 2, 996, 696);
    context.fillStyle = '#e9e3da';
    context.fillRect(48, 168, 904, 440);
    context.fillStyle = '#514b43';
    context.fillText('The whole page fits inside the panel', 80, 220);
    const data = Uint8Array.from(atob(canvas.toDataURL('image/jpeg').split(',')[1]!), value => value.charCodeAt(0));
    let reads = 0;
    const transport = new FixtureTransport();
    Object.assign(transport, {
        capabilities: {
            ...resolveChannelConfig({ isLocal: false }).capabilities,
            deviceBrowserTabs: true,
            hostedBrowserStream: true,
        },
        getDeviceBrowserTabs: async () => {
            if (state === 'error' && ++reads > 1)
                throw new TransportError('The device is temporarily unavailable', 503);
            return listing;
        },
        deviceBrowserTab: async (_project: ProjectId, request: DeviceBrowserTabRequest) => {
            if (request.action === 'close') {
                if (listing.state === 'open')
                    listing = { ...listing, tabs: listing.tabs.filter(tab => tab.tabId !== request.tabId) };
                return { closed: true };
            }
            if (request.action === 'attach') return { tabId: request.tabId };
            const tabId = crypto.randomUUID();
            if (listing.state === 'open')
                listing = {
                    ...listing,
                    tabs: [...listing.tabs, { tabId, url: request.url, selected: false, controlled: false }],
                };
            return { tabId };
        },
        hostedBrowser: async () => ({}),
        openHostedBrowserStream: (
            _project: string,
            _session: string,
            handlers: import('@clowdy/app/daemon/hostedBrowserStream').HostedBrowserStreamHandlers
        ) => {
            let sequence = 0;
            const send = () =>
                handlers.onFrame({
                    sequence: ++sequence,
                    revision: 1,
                    format: 'jpeg',
                    data,
                    url: tabs[0]!.url!,
                    crop: { x: 0, y: 0, width: 1000, height: 700 },
                    controls: { canGoBack: true, canGoForward: false, viewport: null },
                });
            const timer = setTimeout(send, 30);
            return {
                acknowledge: () => true,
                close: () => clearTimeout(timer),
                control: () => {
                    setTimeout(() => {
                        handlers.onControlResult?.({
                            type: 'control-result',
                            version: 1,
                            id: 1,
                            status: 'ok',
                            inputEpoch: 0,
                        });
                        send();
                    }, 10);
                    return 1;
                },
            };
        },
    });
    createRoot(container).render(
        <RootStoreProvider value={root}>
            <DeviceBrowserTabsPage
                transport={transport}
                projectId="prj_scene"
                deviceName="Max's MacBook Pro"
                fallback={null}
            />
            <ToastRegion />
        </RootStoreProvider>
    );
    if (state === 'strip')
        setTimeout(() => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].at(-1)?.click(), 300);
    return { width, state };
}

export function measureScene() {
    const container = document.querySelector<HTMLElement>('[data-device-tabs-scene]')!;
    const bounds = (element: Element | null) => element?.getBoundingClientRect().toJSON();
    const image = container.querySelector<HTMLImageElement>('img[draggable="false"]');
    let fitted;
    if (image?.naturalWidth) {
        const rect = image.getBoundingClientRect();
        const scale = Math.min(rect.width / image.naturalWidth, rect.height / image.naturalHeight);
        const width = image.naturalWidth * scale;
        const height = image.naturalHeight * scale;
        fitted = {
            width,
            height,
            leftGap: (rect.width - width) / 2,
            rightGap: (rect.width - width) / 2,
            topGap: (rect.height - height) / 2,
            bottomGap: (rect.height - height) / 2,
        };
    }
    return {
        panel: bounds(container),
        strip: bounds(container.querySelector('[class*="TabStrip__bar"]')),
        close: bounds(container.querySelector('button[aria-label="Close panel"]')),
        toolbar: bounds(container.querySelector('input')?.closest('[class*="toolbar"]') ?? null),
        fitted,
        horizontalOverflow: container.scrollWidth > container.clientWidth,
    };
}
