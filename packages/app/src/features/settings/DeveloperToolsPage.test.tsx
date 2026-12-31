// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { resolveChannelConfig } from '../../daemon/channelConfig';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { DeveloperToolsPage } from './DeveloperToolsPage';

import type { DeviceTool } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../terminal/TerminalView', () => ({ TerminalView: class {} }));

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;
const storage = { getItem: () => null, setItem: () => undefined };
const tool = (id: DeviceTool['id'], state: Partial<DeviceTool> = {}): DeviceTool => ({
    id,
    name: id,
    programs: [id],
    installed: false,
    canInstall: true,
    installGuide: 'https://example.com/install',
    ...state,
});
const button = (within: ParentNode, label: string) =>
    [...within.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label)!;
const draw = () =>
    act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <DeveloperToolsPage headerTarget={null} />
            </RootStoreProvider>
        )
    );
async function start(tools: DeviceTool[], supported = true) {
    const base = new FixtureTransport();
    const transport: Transport = overrideTransport(base, {
        capabilities: { ...resolveChannelConfig({ isLocal: true }).capabilities, deviceTools: supported },
        getDeviceTools: async () => ({ tools: structuredClone(tools) }),
        ignoreDeviceTool: async (id, ignored) => {
            const entry = tools.find(item => item.id === id)!;
            if (ignored) entry.ignored = true;
            else delete entry.ignored;
        },
    });
    store = new RootStore(transport, { storage });
    await store.load();
    await draw();
    if (supported) {
        await vi.waitFor(() => expect(store.toolsFor(transport).status).toBe('ready'));
        await draw();
    }
    return transport;
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});
afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
});

const shownTools = () => [...container.querySelectorAll('[data-tool]')].map(row => row.getAttribute('data-tool'));

it('groups tools by purpose in a fixed order, with ignored reminders folded at the end until opened', async () => {
    await start([
        tool('git', { installed: true, version: '2.50' }),
        tool('uv'),
        tool('bun'),
        tool('docker', { ignored: true }),
        tool('node', { required: true, installed: true }),
        tool('future' as DeviceTool['id']),
        tool('jq'),
        tool('flutter'),
        tool('xcode'),
    ]);
    expect([...container.querySelectorAll('h2')].map(title => title.textContent)).toEqual([
        m.desktop_tools_languages(),
        m.desktop_tools_mobile(),
        m.desktop_tools_package_managers(),
        m.desktop_workspace_source_control(),
        m.desktop_tools_utilities(),
    ]);
    expect(shownTools()).toEqual(['node', 'xcode', 'flutter', 'bun', 'uv', 'git', 'jq', 'future']);
    expect(container.querySelector('[data-tool="bun"]')?.closest('section')?.textContent).toContain(
        m.desktop_tools_package_managers()
    );
    await act(async () => container.querySelector<HTMLElement>('[role="row"][aria-expanded="false"]')!.click());
    expect(shownTools()).toEqual(['node', 'xcode', 'flutter', 'bun', 'uv', 'git', 'jq', 'future', 'docker']);
});

it('ignores a missing tool on the selected device and restores it from the folded group', async () => {
    const transport = await start([tool('bun')]);
    await act(async () => button(container.querySelector('[data-tool="bun"]')!, m.desktop_tools_ignore()).click());
    await vi.waitFor(() => expect(store.toolsFor(transport).tools?.[0]?.ignored).toBe(true));
    await draw();
    expect(container.querySelector('[data-tool="bun"]')).toBeNull();
    await act(async () => container.querySelector<HTMLElement>('[role="row"][aria-expanded="false"]')!.click());
    await act(async () =>
        button(container.querySelector('[data-tool="bun"]')!, m.desktop_tools_stop_ignoring()).click()
    );
    await vi.waitFor(() => expect(store.toolsFor(transport).tools?.[0]?.ignored).toBeUndefined());
    await draw();
    expect(container.querySelector('[data-tool="bun"]')).not.toBeNull();
});

it('offers the guide without an install action where the device has no installer', async () => {
    await start([tool('docker', { canInstall: false, note: 'Managed by asdf' })]);
    const row = container.querySelector('[data-tool="docker"]')!;
    expect(row.querySelector('a')?.getAttribute('href')).toBe('https://example.com/install');
    expect(row.textContent).toContain('Managed by asdf');
    expect(row.textContent).not.toContain(m.desktop_connections_not_installed());
    expect(button(row, m.desktop_provider_install())).toBeUndefined();
});

it('installs a tool with terms only after they are accepted', async () => {
    const transport = await start([tool('android', { licenseUrl: 'https://example.com/terms' })]);
    const install = vi.spyOn(transport, 'installDeviceTool').mockResolvedValue(undefined);
    await act(async () => button(container, m.desktop_provider_install()).click());
    expect(install).not.toHaveBeenCalled();
    const dialog = document.querySelector('[role="alertdialog"]')!;
    expect(dialog.querySelector('a')?.getAttribute('href')).toBe('https://example.com/terms');
    await act(async () => button(dialog, m.desktop_tools_license_accept()).click());
    await vi.waitFor(() => expect(install).toHaveBeenCalledWith('android', true));
});

it('does not read tools on a device without the capability', async () => {
    const transport = await start([tool('bun')], false);
    expect(store.toolsFor(transport).status).toBe('idle');
    expect(container.querySelector('[role="grid"]')).toBeNull();
});

it('keeps the complete shell profile notice beside an installed tool version', async () => {
    const message = 'Installed Bun\nCould not update ~/.zshrc\nAdd ~/.local/bin to PATH';
    await start([
        tool('bun', { installed: true, version: '1.5.0', maintenance: { state: 'done', action: 'install', message } }),
    ]);
    expect(container.querySelector('[data-tool="bun"]')?.textContent).toContain(message);
    expect(container.querySelector('[data-tool="bun"]')?.textContent).toContain('1.5.0');
});
