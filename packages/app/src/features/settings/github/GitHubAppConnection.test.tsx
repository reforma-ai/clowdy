// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { GitHubAppConnection } from './GitHubAppConnection';

import type { Transport } from '../../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(async () => {
    vi.restoreAllMocks();
    act(() => root.unmount());
    for (const modal of Modal.opened) await modal.close(false);
    container.remove();
});

async function render(transport: Transport, settings = false) {
    await act(async () => root.render(<GitHubAppConnection transport={transport} settings={settings} />));
}
async function press(label: string) {
    await act(async () => {
        const button = [...document.body.querySelectorAll('button')].find(
            item => (item.getAttribute('aria-label') ?? item.textContent) === label
        );
        expect(button, label).toBeDefined();
        button!.click();
    });
    await act(async () => new Promise(resolve => setTimeout(resolve, 50)));
}

it('authorizes without gh, shows the device code and cancels without completing later', async () => {
    const base = new FixtureTransport({ gitWrites: { github: 'not_signed_in' }, gitHub: { signin: 'running' } });
    await render(base);
    await press('Connect GitHub App');
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('ABCD-1234');
    expect(document.querySelector('[role="dialog"] a')?.getAttribute('href')).toBe('https://github.com/login/device');
    await act(async () => Modal.opened[0]!.cancel());
    expect(container.textContent).not.toContain('ABCD-1234');
    expect((await base.getGitHubAppStatus()).connected).toBe(false);
});

it('opens authorization in a window and copies the code separately from opening the page', async () => {
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const base = new FixtureTransport({ gitWrites: { github: 'not_signed_in' }, gitHub: { signin: 'running' } });
    await render(base, true);
    await press('Connect GitHub App');
    expect(container.textContent).not.toContain('ABCD-1234');
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelectorAll('li')).toHaveLength(3);
    const open = dialog.querySelector('a')!;
    open.addEventListener('click', event => event.preventDefault());
    await act(async () => open.click());
    expect(writeText).not.toHaveBeenCalled();
    const copy = [...dialog.querySelectorAll('button')].find(item => item.textContent?.includes('ABCD-1234'))!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith('ABCD-1234');
    await act(async () => Modal.opened[0]!.cancel());
    expect((await base.getGitHubAppStatus()).authorization).toBeUndefined();
});

it('keeps the settings row while checking rather than adding a loading block', async () => {
    const base = new FixtureTransport();
    const connected = await base.getGitHubAppStatus();
    let resolve!: (status: typeof connected) => void;
    const read = vi.fn(
        () =>
            new Promise<typeof connected>(done => {
                resolve = done;
            })
    );
    await render(overrideTransport(base, { getGitHubAppStatus: read }), true);
    const row = container.firstElementChild;
    const badge = () => container.querySelector('[role="status"]');
    expect(container.children).toHaveLength(1);
    expect(badge()?.textContent).toBe('Checking connection');
    expect(badge()?.getAttribute('data-tone')).toBe('neutral');

    await act(async () => resolve(connected));
    expect(container.children).toHaveLength(1);
    expect(container.firstElementChild).toBe(row);
    expect(badge()?.textContent).toBe('Connected');
    expect(badge()?.getAttribute('data-tone')).toBe('success');

    const disconnect = [...container.querySelectorAll('button')].find(
        button => button.getAttribute('aria-label') === 'Disconnect GitHub App'
    );
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(badge()?.textContent).toBe('Checking connection');
    expect(container.children).toHaveLength(1);
    expect([...container.querySelectorAll('button')]).toContain(disconnect);
    await act(async () => resolve(connected));
    expect(badge()?.textContent).toBe('Connected');
    expect(container.firstElementChild).toBe(row);
});

it('disconnects the GitHub App and keeps the disconnected state after remount', async () => {
    const base = new FixtureTransport();
    await render(base, true);
    expect(container.textContent).toContain('Connected');
    expect(
        [...container.querySelectorAll('a')].some(item =>
            item.getAttribute('href')?.includes('/clowdy-app/installations/new')
        )
    ).toBe(true);
    await press('Disconnect GitHub App');
    expect((await base.getGitHubAppStatus()).connected).toBe(false);
    await act(async () => root.render(null));
    await render(base, true);
    const connect = [...container.querySelectorAll('button')].find(
        button => button.textContent === 'Connect GitHub App'
    );
    expect(connect).toBeDefined();
    expect(connect?.getAttribute('data-variant')).toBe('bordered');
    expect(connect?.getAttribute('data-color')).toBe('secondary');
});

it('can recheck repository access from the compact connection after authorization', async () => {
    const base = new FixtureTransport();
    const connected = await base.getGitHubAppStatus();
    const read = vi.fn(async () => ({ ...connected, connected: false }));
    const transport = overrideTransport(base, { getGitHubAppStatus: read });
    const onChanged = vi.fn();
    await act(async () =>
        root.render(<GitHubAppConnection transport={transport} compact intro="Not there yet" onChanged={onChanged} />)
    );
    expect(container.textContent).toContain('Not there yet');

    read.mockResolvedValue(connected);
    await act(async () => window.dispatchEvent(new Event('focus')));

    expect(container.textContent).toContain('GitHub App connected');
    expect(container.textContent).not.toContain('Not there yet');
    expect(container.querySelector('a')).toBeNull();
    expect([...container.querySelectorAll('button')].map(button => button.textContent)).toEqual(['Try again']);
    expect(onChanged).toHaveBeenCalledOnce();
    await press('Try again');
    expect(onChanged).toHaveBeenCalledTimes(2);
});

it('shows the code of the compact card in the window, and cancels with it', async () => {
    const base = new FixtureTransport({ gitWrites: { github: 'not_signed_in' }, gitHub: { signin: 'running' } });
    const cancel = vi.spyOn(base, 'cancelGitHubAppAuthorization');
    const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
    await act(async () => root.render(<GitHubAppConnection transport={base} compact intro="Not there yet" />));
    await press('Connect GitHub App');
    await vi.waitFor(() => expect(dialog()?.textContent).toContain('ABCD-1234'));
    expect(container.textContent).toContain('Not there yet');
    await act(async () => Modal.opened[0]!.cancel());
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
});

it('refreshes after returning from GitHub and reports a failed status read with retry', async () => {
    const base = new FixtureTransport();
    const read = vi.fn(() => base.getGitHubAppStatus());
    await render(overrideTransport(base, { getGitHubAppStatus: read }));
    read.mockRejectedValueOnce(new Error('GitHub is unavailable'));
    await act(async () => window.dispatchEvent(new Event('focus')));
    expect(container.textContent).toContain('GitHub is unavailable');
    await press('Try again');
    expect(container.textContent).not.toContain('GitHub is unavailable');
    expect(read).toHaveBeenCalledTimes(3);
});

it('follows the current cursor and keeps Connect pending until the code arrives', async () => {
    const base = new FixtureTransport();
    let event: Parameters<Transport['subscribe']>[1] | undefined;
    let status = { connected: false, installUrl: 'https://github.com/apps/clowdy-app/installations/new' } as Awaited<
        ReturnType<Transport['getGitHubAppStatus']>
    >;
    const subscribe = vi.fn((cursor: number, callback: Parameters<Transport['subscribe']>[1]) => {
        event = callback;
        return () => {};
    });
    await render(
        overrideTransport(base, {
            getRootSnapshot: async () => ({ ...(await base.getRootSnapshot()), cursor: 42 }),
            subscribe,
            getGitHubAppStatus: async () => status,
            startGitHubAppAuthorization: async () => {
                status = { ...status, authorizing: true };
            },
        })
    );
    expect(subscribe.mock.calls[0]?.[0]).toBe(42);
    await press('Connect GitHub App');
    expect(document.querySelector('[role="dialog"] [role="status"]')?.textContent).toBe(
        m.desktop_settings_account_starting()
    );
    status = {
        ...status,
        authorizing: false,
        authorization: { userCode: 'CODE-1234', verificationUri: 'https://github.com/login/device', expiresAt: 1234 },
    };
    await act(async () => event?.({ cursor: 43, at: 0, projectId: 'test', data: { type: 'github.changed' } }));
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('CODE-1234');
});

it('loads the Clowdy commit avatar in settings mode with a built-in fallback', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:clowdy-app');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    let resolveAvatar!: (blob: Blob | undefined) => void;
    const getGitAvatar = vi.fn(
        () =>
            new Promise<Blob | undefined>(done => {
                resolveAvatar = done;
            })
    );

    await render(overrideTransport(new FixtureTransport(), { getGitAvatar }), true);
    await act(async () => {});

    expect(getGitAvatar).toHaveBeenCalledWith('noreply@clowdy.app');
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('svg')).not.toBeNull();

    await act(async () => resolveAvatar(new Blob(['clowdy'], { type: 'image/png' })));
    expect(container.querySelector('img')?.getAttribute('src')).toBe('blob:clowdy-app');
});
