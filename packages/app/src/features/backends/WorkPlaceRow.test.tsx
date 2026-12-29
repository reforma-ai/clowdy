// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore, RootStoreProvider } from '../../stores';
import { press, settle } from '../remote/testing';
import { WorkPlaceRow } from './WorkPlaceRow';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { WorkPlace } from '../../bridge/backends';
import type { Transport } from '../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirm = vi.hoisted(() => vi.fn());
const failed = vi.hoisted(() => vi.fn());
const unsaved = vi.hoisted(() => vi.fn(() => 0));
vi.mock('../files/useFilesStore', () => ({ unsavedFileCount: unsaved }));
vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
vi.mock('@clowdy/components/Toast', () => ({ toast: { error: failed } }));

const TERMINAL = { state: 'running', busy: true };

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;

const command = vi.fn<Transport['command']>();
const setWorkPlace = vi.fn(async (_place: WorkPlace) => undefined);
const setRemoteDevicesPaused = vi.fn(async (_paused: boolean) => undefined);

async function draw({
    isOff = false,
    activeRuns = 0,
    terminals = [] as unknown[],
    listTerminals = async () => terminals as never,
    isOldShell = false,
    endsRemoteAccess = false,
    sharedOrganizations = [] as string[],
} = {}) {
    const base = new FixtureTransport();
    const computer = overrideTransport(base, {
        getHealth: async () => ({ ...(await base.getHealth()), activeRuns }),
        listTerminals,
        command,
    });
    root = isOff
        ? new RootStore(createUnavailableTransport(''), { storage: undefined, cloudOnly: true, computer })
        : new RootStore(computer, { storage: undefined });
    const bridge = { setRemoteDevicesPaused, ...(!isOldShell && { setWorkPlace }) };
    act(() =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <WorkPlaceRow
                    bridge={bridge as never}
                    endsRemoteAccess={endsRemoteAccess}
                    sharedOrganizations={sharedOrganizations}
                />
            </RootStoreProvider>
        )
    );
    await settle();
}

const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('button')];
const buttonNamed = (label: string) => buttons().find(item => item.textContent?.trim() === label)!;
const selectedLabel = () =>
    buttons()
        .find(item => item.getAttribute('aria-checked') === 'true')
        ?.textContent?.trim();
async function choose(label: string) {
    await press(buttonNamed(label));
    await settle();
}
async function hoverOption(label: string) {
    const button = buttonNamed(label);
    const target = button.disabled ? button.parentElement : button;
    const pointer = { bubbles: true, pointerType: 'mouse', isPrimary: true };
    act(() => {
        document.dispatchEvent(new PointerEvent('pointermove', pointer));
        target?.dispatchEvent(new PointerEvent('pointerover', pointer));
    });
    await act(async () => void (await new Promise(resolve => setTimeout(resolve, 650))));
    return document.querySelector('[role="tooltip"]')?.textContent ?? null;
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    command.mockReset().mockResolvedValue({ ok: true } as never);
});
afterEach(() => {
    act(() => reactRoot.unmount());
    root.dispose();
    container.remove();
    document.body.innerHTML = '';
    vi.clearAllMocks();
    unsaved.mockReturnValue(0);
});

describe('where you work', () => {
    it('switches this computer off without a question when nothing is lost', async () => {
        await draw();
        expect(selectedLabel()).toBe(m.desktop_work_place_all());

        await choose(m.desktop_work_place_remote());

        expect(confirm).not.toHaveBeenCalled();
        expect(command).toHaveBeenCalledWith({ type: 'settings.setLocalWork', enabled: false });
        expect(setWorkPlace).toHaveBeenCalledExactlyOnceWith('remote');
    });

    it('asks first when a terminal runs or other devices use this computer', async () => {
        await draw({
            terminals: [TERMINAL, { state: 'running', busy: false }, { state: 'exited', busy: false }],
            endsRemoteAccess: true,
        });
        await choose(m.desktop_work_place_remote());

        expect(setWorkPlace).not.toHaveBeenCalled();
        const asked = confirm.mock.calls[0]![0] as OpenConfirmModalOptions;
        expect(asked.message).toContain(m.desktop_work_place_closes_terminals({ count: 1 }));
        expect(asked.message).toContain(m.desktop_work_place_ends_remote_access());

        await act(async () => asked.onConfirm?.());
        expect(setWorkPlace).toHaveBeenCalledExactlyOnceWith('remote');
    });

    it('names the organizations that lose this computer', async () => {
        await draw({ sharedOrganizations: ['Acme', 'Studio'] });
        await choose(m.desktop_work_place_remote());

        const asked = confirm.mock.calls[0]![0] as OpenConfirmModalOptions;
        expect(asked.message).toContain(
            m.desktop_work_place_leaves_organizations({ organizations: 'Acme and Studio' })
        );
        expect(setWorkPlace).not.toHaveBeenCalled();
    });

    it('cannot leave this computer while an agent works on it, and says why in its tooltip', async () => {
        await draw({ activeRuns: 1 });

        const remoteButton = buttonNamed(m.desktop_work_place_remote());
        expect(remoteButton.disabled).toBe(true);
        expect(await hoverOption(m.desktop_work_place_remote())).toBe(m.desktop_work_place_agent_working());
    });

    it('shows tooltips explaining each mode on hover', async () => {
        await draw();
        expect(await hoverOption(m.desktop_work_place_all())).toBe(m.desktop_work_place_all_description());
        expect(await hoverOption(m.desktop_work_place_local())).toBe(m.desktop_work_place_local_description());
        expect(await hoverOption(m.desktop_work_place_remote())).toBe(m.desktop_work_place_remote_description());
    });

    it('keeps this computer when the daemon refuses, and takes the switch back when the app cannot keep it', async () => {
        command.mockResolvedValueOnce({ ok: false, error: { code: 'conflict', message: 'Busy' } } as never);
        await draw();
        await choose(m.desktop_work_place_remote());
        expect(setWorkPlace).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledWith({ title: m.desktop_work_place_failed(), message: 'Busy' });

        command.mockClear();
        setWorkPlace.mockRejectedValueOnce(new Error('No space left'));
        await choose(m.desktop_work_place_remote());
        expect(command.mock.calls.map(([input]) => input)).toEqual([
            { type: 'settings.setLocalWork', enabled: false },
            { type: 'settings.setLocalWork', enabled: true },
        ]);
    });

    it('brings this computer back', async () => {
        await draw({ isOff: true });
        expect(selectedLabel()).toBe(m.desktop_work_place_remote());

        await choose(m.desktop_work_place_local());

        // The window that loads next tells the daemon, so one that does not answer cannot be in the way.
        expect(command).not.toHaveBeenCalled();
        expect(setWorkPlace).toHaveBeenCalledExactlyOnceWith('local');
    });

    it.each([false, true])('asks before the reload drops unsaved edits (this computer is off: %s)', async isOff => {
        unsaved.mockReturnValue(2);
        await draw({ isOff });
        await choose(isOff ? m.desktop_work_place_all() : m.desktop_work_place_remote());

        expect(setWorkPlace).not.toHaveBeenCalled();
        const asked = confirm.mock.calls[0]![0] as OpenConfirmModalOptions;
        expect(asked.message).toContain(m.desktop_work_place_loses_edits({ count: 2 }));

        // Pausing the other devices reloads nothing.
        if (isOff) return;
        await choose(m.desktop_work_place_local());
        expect(setWorkPlace).toHaveBeenCalledExactlyOnceWith('local');
    });

    it('does not switch when it cannot tell what runs in the terminals', async () => {
        await draw({ listTerminals: () => Promise.reject(new Error('No answer')) });
        await choose(m.desktop_work_place_remote());

        expect(command).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledWith({ title: m.desktop_work_place_failed(), message: 'No answer' });
    });

    it('offers only the pause of other devices on a shell that cannot leave this computer out', async () => {
        await draw({ isOldShell: true });
        await choose(m.desktop_work_place_local());

        expect(setRemoteDevicesPaused).toHaveBeenCalledExactlyOnceWith(true);
        expect(command).not.toHaveBeenCalled();
        expect(buttons()).toHaveLength(2);
    });
});
