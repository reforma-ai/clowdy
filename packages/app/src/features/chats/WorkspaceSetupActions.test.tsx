// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveChannelConfig } from '../../daemon/channelConfig';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { WorkspaceSetupActions } from './WorkspaceSetupActions';

import type { DeviceTool } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

vi.mock('../settings/providers/OperationDialog', () => ({ OperationDialog: () => null }));
vi.mock('@clowdy/components/Toast', () => ({
    toast: {
        error: vi.fn(),
        success: vi.fn(),
        progress: () => ({ close() {} }),
    },
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let view: Root;
let root: RootStore;
let transport: Transport;
let bun: DeviceTool;
let failure: string | undefined;
let install: ReturnType<typeof vi.fn<Transport['installDeviceTool']>>;
const storage = { getItem: () => null, setItem: () => undefined };
const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label);
const draw = () =>
    act(async () =>
        view.render(
            <RootStoreProvider value={root}>
                <WorkspaceSetupActions
                    chatId="c-9"
                    canContinue
                    missingProgram="bunx"
                    failureOf={() => failure}
                    transport={transport}
                />
            </RootStoreProvider>
        )
    );
async function start(state: Partial<DeviceTool> = {}, owner = true) {
    failure = 'run-1:100';
    bun = {
        id: 'bun',
        name: 'Bun',
        programs: ['bun', 'bunx'],
        installed: false,
        canInstall: true,
        installGuide: '',
        ...state,
    };
    install = vi.fn<Transport['installDeviceTool']>(async () => {
        bun.maintenance = { state: 'running', action: 'install', message: 'Downloading' };
    });
    transport = overrideTransport(new FixtureTransport(), {
        capabilities: { ...resolveChannelConfig({ isLocal: true }).capabilities, deviceTools: true },
        getDeviceTools: async () => ({ tools: [structuredClone(bun)] }),
        installDeviceTool: install,
    });
    root = new RootStore(transport, { storage });
    await root.load();
    if (!owner) vi.spyOn(root, 'availableCreateMachines').mockReturnValue([]);
    vi.spyOn(root, 'command').mockResolvedValue({ ok: true, requestId: 'test', data: null });
    await draw();
    await draw();
}
const update = async () =>
    act(async () => {
        await root.toolsFor(transport).refresh();
    });

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    view = createRoot(container);
});
afterEach(() => {
    act(() => view.unmount());
    root.dispose();
    container.remove();
});

describe('setup installation', () => {
    it('matches the missing program, waits for install and retries the same turn only once', async () => {
        await start();
        await act(async () => button(m.desktop_install_name({ name: 'Bun' }))!.click());
        expect(button(m.desktop_try_again())?.disabled).toBe(true);
        expect(button(m.desktop_worktree_step_continue_anyway())?.disabled).toBe(true);
        expect(root.command).not.toHaveBeenCalled();
        bun.installed = true;
        bun.maintenance = { state: 'done', action: 'install' };
        await update();
        await update();
        expect(install).toHaveBeenCalledWith('bun', undefined);
        expect(root.command).toHaveBeenCalledTimes(1);
        expect(root.command).toHaveBeenCalledWith(
            { type: 'chat.retrySetup', chatId: 'c-9' },
            root.daemonIdForTransport(transport)
        );
    });

    it('finishes the requesting client retry after leaving the card', async () => {
        await start();
        await act(async () => button(m.desktop_install_name({ name: 'Bun' }))!.click());
        act(() => view.render(null));
        bun.installed = true;
        bun.maintenance = { state: 'done', action: 'install' };
        await update();
        expect(root.command).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['was archived or runs again', undefined],
        ['failed at a later message', 'run-1:200'],
    ])('leaves alone a chat that %s while the tool was being installed', async (_, later) => {
        await start();
        await act(async () => button(m.desktop_install_name({ name: 'Bun' }))!.click());
        act(() => view.render(null));
        failure = later;
        bun.installed = true;
        bun.maintenance = { state: 'done', action: 'install' };
        await update();
        expect(root.command).not.toHaveBeenCalled();
    });

    it('retries an install that completed before the initial catalog refresh', async () => {
        await start();
        install.mockImplementationOnce(async () => {
            bun.installed = true;
            bun.maintenance = { state: 'done', action: 'install' };
        });
        await act(async () => button(m.desktop_install_name({ name: 'Bun' }))!.click());
        expect(root.command).toHaveBeenCalledTimes(1);
    });

    it('leaves the turn unchanged when the device refuses installation', async () => {
        await start();
        install.mockRejectedValueOnce(new Error('Forbidden'));
        await act(async () => button(m.desktop_install_name({ name: 'Bun' }))!.click());
        expect(root.command).not.toHaveBeenCalled();
        expect(button(m.desktop_try_again())?.disabled).toBe(false);
    });

    it('never retries an installation started by another client', async () => {
        await start({ maintenance: { state: 'running', action: 'install' } });
        bun.installed = true;
        bun.maintenance = { state: 'done', action: 'install' };
        await update();
        expect(root.command).not.toHaveBeenCalled();
    });

    it('unblocks the setup actions after a failed installation and keeps its output available', async () => {
        await start();
        await act(async () => button(m.desktop_install_name({ name: 'Bun' }))!.click());
        bun.maintenance = { state: 'failed', action: 'install', message: 'Checksum mismatch', log: 'download log' };
        await update();
        expect(button(m.desktop_try_again())?.disabled).toBe(false);
        expect(button(m.desktop_workspace_show_output())).toBeDefined();
        expect(root.command).not.toHaveBeenCalled();
    });

    it.each([{ ignored: true as const }, { installed: true }])(
        'leaves ordinary retry for unavailable install %o',
        async state => {
            await start(state);
            expect(button(m.desktop_install_name({ name: 'Bun' }))).toBeUndefined();
            expect(button(m.desktop_try_again())?.disabled).toBe(false);
        }
    );

    it('shows a partial installation note with its guide when automatic installation is unavailable', async () => {
        await start({ canInstall: false, note: 'Managed by asdf', installGuide: 'https://bun.sh/docs/installation' });
        expect(button(m.desktop_install_name({ name: 'Bun' }))).toBeUndefined();
        expect(container.querySelector('a')?.getAttribute('href')).toBe('https://bun.sh/docs/installation');
        expect(container.textContent).toContain('Managed by asdf');
    });

    it('hides installation from a member of a shared device', async () => {
        await start({}, false);
        expect(button(m.desktop_install_name({ name: 'Bun' }))).toBeUndefined();
        expect(root.toolsFor(transport).status).toBe('idle');
    });

    it('places Continue anyway on the left and recovery actions grouped on the right', async () => {
        await start();
        const labels = [...container.querySelectorAll<HTMLButtonElement>('button')].map(item => item.textContent);
        expect(labels).toEqual([
            m.desktop_worktree_step_continue_anyway(),
            m.desktop_try_again(),
            m.desktop_install_name({ name: 'Bun' }),
        ]);
    });
});
