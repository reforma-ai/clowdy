// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import DeviceBrowserPage from './DeviceBrowserPage';
import DeviceBrowserTabsPage from './DeviceBrowserTabsPage';
import { openHostedBrowserLink } from './hostedBrowserLinks';

import type { BrowserState, DeviceBrowserStatus, DeviceBrowserTarget } from '../../bridge/browser';
import type { DeviceTabs } from './BrowserTab';

vi.mock('../sidePanel/ClosePanelButton', () => ({ ClosePanelButton: () => null }));

const shown = vi.hoisted(() => ({ states: [] as unknown[] }));

vi.mock('./BrowserTab', async () => {
    const { useEffect } = await import('react');
    return {
        default: ({ device }: { device: DeviceTabs }) => {
            useEffect(() => device.browser.onState(state => void shown.states.push(state)), [device.browser]);
            return <p>Native tabs</p>;
        },
    };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const target = { daemonId: 'enrolled:c:a', space: 'prj_ui' };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    delete (window as { desktop?: unknown }).desktop;
    shown.states = [];
});

function bridge(...answers: DeviceBrowserStatus[]) {
    const listeners = {
        state: new Set<(target: DeviceBrowserTarget, state: BrowserState) => void>(),
        route: new Set<(target: DeviceBrowserTarget) => void>(),
    };
    const device = {
        open: vi.fn(async () => answers.shift() ?? 'unavailable'),
        command: vi.fn(async () => ({ tabs: [], selectedId: null })),
        freeze: vi.fn(async () => null),
        onState: (listener: (target: DeviceBrowserTarget, state: BrowserState) => void) => {
            listeners.state.add(listener);
            return () => void listeners.state.delete(listener);
        },
        onRouteChanged: (listener: (target: DeviceBrowserTarget) => void) => {
            listeners.route.add(listener);
            return () => void listeners.route.delete(listener);
        },
    };
    const command = vi.fn();
    (window as { desktop?: unknown }).desktop = { browser: { command, device } };
    return { device, command, listeners };
}

async function mount(hosted = <p>Device preview</p>) {
    const container = document.createElement('div');
    document.body.append(container);
    const tree = createRoot(container);
    await act(async () =>
        tree.render(
            <DeviceBrowserPage
                daemonId={target.daemonId}
                uiProjectId="prj_ui"
                projectId={target.space}
                hosted={hosted}
            />
        )
    );
    cleanups.push(async () => {
        await act(async () => tree.unmount());
        container.remove();
    });
    return container;
}

it('shows the device preview in a shell that has no device tabs', async () => {
    (window as { desktop?: unknown }).desktop = { browser: { command: vi.fn() } };
    expect((await mount()).textContent).toBe('Device preview');
});

it('shows the device preview for a device without a route, and native tabs for one with it', async () => {
    bridge('unsupported');
    expect((await mount()).textContent).toBe('Device preview');
    const { device } = bridge('native');
    expect((await mount()).textContent).toBe('Native tabs');
    expect(device.open).toHaveBeenCalledExactlyOnceWith(target);
});

it('waits for an unavailable route, and tries again when it changes or the user asks', async () => {
    const { device, listeners } = bridge('unavailable', 'unavailable', 'native');
    const container = await mount();
    expect(container.textContent).toContain('Couldn');
    expect(container.textContent).not.toContain('Device preview');
    await act(async () => listeners.route.forEach(listener => listener({ ...target, daemonId: 'enrolled:c:b' })));
    expect(device.open).toHaveBeenCalledOnce();
    await act(async () => container.querySelector('button')!.click());
    expect(device.open).toHaveBeenCalledTimes(2);
    await act(async () => listeners.route.forEach(listener => listener(target)));
    expect(container.textContent).toBe('Native tabs');
});

it('ignores route changes once a page or the preview is on show', async () => {
    for (const status of ['native', 'unsupported'] as const) {
        const { device, listeners } = bridge(status, 'unsupported');
        const container = await mount();
        const before = container.textContent;
        await act(async () => listeners.route.forEach(listener => listener(target)));
        expect(device.open).toHaveBeenCalledOnce();
        expect(container.textContent).toBe(before);
    }
});

it('drops the state of another device or space', async () => {
    const { listeners } = bridge('native');
    await mount();
    const state: BrowserState = { tabs: [], selectedId: null };
    for (const from of [{ ...target, daemonId: 'enrolled:c:b' }, { ...target, space: 'other' }, target])
        listeners.state.forEach(listener => listener(from, { ...state, selectedId: from.space }));
    expect(shown.states).toEqual([{ ...state, selectedId: target.space }]);
});

it('opens a link that waited for the panel on the device, never in the local tabs', async () => {
    const { device, command } = bridge('native');
    openHostedBrowserLink(
        { uiProjectId: 'prj_ui', daemonId: target.daemonId, nativeProjectId: target.space },
        'http://localhost:5173/'
    );
    await mount();
    expect(device.command).toHaveBeenCalledExactlyOnceWith(target, { type: 'new', url: 'http://localhost:5173/' });
    expect(command).not.toHaveBeenCalled();
});

it('keeps native device pages ahead of the app-tab hosted fallback', async () => {
    const get = vi.fn(async () => ({ state: 'closed' as const }));
    const transport = overrideTransport(new FixtureTransport(), { getDeviceBrowserTabs: get });
    const hosted = <DeviceBrowserTabsPage transport={transport} projectId="prj_ui" deviceName="Mac" fallback={null} />;
    bridge('native');
    expect((await mount(hosted)).textContent).toBe('Native tabs');
    expect(get).not.toHaveBeenCalled();
    bridge('unsupported');
    await mount(hosted);
    expect(get).toHaveBeenCalledOnce();
});
