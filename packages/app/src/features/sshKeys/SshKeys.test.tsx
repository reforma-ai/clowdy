// @vitest-environment happy-dom

import * as m from '@clowdy/i18n/messages';
import { autorun } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { registerMobilePlatformHooks } from '../../platform/mobileHooks';
import { backends } from '../backends/backendsStore';
import { SecurityPage } from '../settings/SecurityPage';
import { fixtureSshKeys } from './fixtureSshKeys';
import { SshApprovals } from './SshApprovals';
import { SshKeysSettings } from './SshKeysSettings';
import { sshKeySharing } from './sshKeySharing';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';

const connection = { id: 'team', status: 'connected', user: { id: 'max', name: 'Max' } } as BackendConnection;
const machine = (id: string, change: Partial<BackendMachineView> = {}): BackendMachineView => ({
    id,
    name: id,
    ownerUserId: 'max',
    platform: 'linux',
    arch: 'x64',
    capabilities: null,
    online: true,
    lastSeenAt: 0,
    ...change,
});

let root: Root;
let stop: () => void;
beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
});
afterEach(() => {
    act(() => root.unmount());
    stop();
    vi.useRealTimers();
    vi.restoreAllMocks();
    backends.connections = [];
    backends.directories.clear();
    document.body.replaceChildren();
});

async function start(search: string) {
    const bridge = fixtureSshKeys(search)!;
    const answer = vi.spyOn(bridge, 'answer');
    const update = vi.spyOn(bridge, 'update');
    stop = sshKeySharing.start(bridge);
    await act(async () => undefined);
    return { answer, update };
}
const button = (name: string) =>
    [...document.querySelectorAll('button')].find(element => element.textContent?.trim() === name)!;
const press = (element: HTMLElement) => act(async () => element.click());
const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
/** The dialog opens on an animation frame, which the fake clock can outrun. */
const openedDialog = async () => {
    await pass(50);
    return act(() =>
        vi.waitFor(() => {
            const dialog = document.querySelector('[role=alertdialog]');
            if (!dialog) throw new Error('The dialog is not open');
            return dialog;
        })
    );
};

it('asks what the login is, and takes Allow only after a moment', async () => {
    const { answer } = await start('?sshAsk=login');
    await act(async () => root.render(<SshApprovals />));
    await pass(50);
    const dialog = document.querySelector('[role=alertdialog]')!;
    expect(dialog.textContent).toContain('Log in to prod.example.com as deploy?');
    expect(dialog.textContent).toContain('Release 2.4 to production');
    expect(dialog.textContent).not.toContain('SHA256');
    expect(document.activeElement).not.toBe(button('Allow'));
    expect(button('Allow').disabled).toBe(true);
    await pass(700);
    await press(button('Allow'));
    expect(answer).toHaveBeenCalledWith('login', { allow: true, remember: 'once' });
    // Closing by itself afterwards is not a second answer.
    await pass(1000);
    expect(answer).toHaveBeenCalledOnce();
});

it('warns about a server this Mac does not know and shows its fingerprint', async () => {
    await start('?sshAsk=unverified');
    await act(async () => root.render(<SshApprovals />));
    const { textContent } = await openedDialog();
    expect(textContent).toContain('cannot confirm which server this is');
    expect(textContent).toContain('SHA256:');
    expect(textContent).not.toContain('Only this time');
});

it('asks one question after another', async () => {
    const { answer } = await start('?sshAsk=many');
    await act(async () => root.render(<SshApprovals />));
    await pass(50);
    expect(document.body.textContent).toContain('More requests waiting: 1');
    await press(button('Deny'));
    await pass(1000);
    expect(answer).toHaveBeenCalledExactlyOnceWith('login', { allow: false, remember: 'once' });
    expect(document.querySelector('[role=alertdialog]')!.textContent).toContain('Sign a Git commit or tag?');
});

it('switches on for every device, and names own Linux ones that need an update', async () => {
    const { update } = await start('?sshKeys');
    const machines = [
        machine('machine_linux'),
        machine('old'),
        machine('asleep', { online: false }),
        machine('mac', { platform: 'darwin' }),
        machine('of-a-colleague', { ownerUserId: 'other' }),
    ];
    backends.connections = [connection];
    backends.directories.set(connection.id, { machines } as never);
    await act(async () => root.render(<SshKeysSettings />));
    await act(async () => undefined);
    const switches = [...document.querySelectorAll<HTMLInputElement>('input[role=switch]')];
    // The keys come once the switch is on.
    expect(switches).toHaveLength(1);
    expect(document.body.textContent).not.toContain('Update Clowdy');
    await press(switches[0]!);
    expect(update).toHaveBeenCalledWith({ type: 'enabled', enabled: true });
    expect(document.body.textContent).toMatch(/Update Clowdy[^:]*: old(?!,)/);
    expect(document.body.textContent).toContain('Secretive, ECDSA');
});

it('hides a key and forgets a kept answer', async () => {
    const { update } = await start('?sshKeys=on');
    await act(async () => sshKeySharing.refresh());
    await act(async () => root.render(<SecurityPage />));
    expect(document.body.textContent).toContain('Secretive, ECDSA');
    const row = [...document.querySelectorAll('label, div')].findLast(
        element => element.textContent?.startsWith('Production') && element.querySelector('input[role=switch]')
    )!;
    await press(row.querySelector<HTMLInputElement>('input[role=switch]')!);
    expect(update).toHaveBeenCalledWith({ type: 'key', fingerprint: 'SHA256:a', shared: false });
    expect(document.body.textContent).toContain('root on backup.example.com');
    await press(button(m.desktop_ssh_share_forget()));
    expect(update).toHaveBeenCalledWith({ type: 'forget', rule: '1' });
    expect(document.body.textContent).not.toContain('deploy on prod.example.com');
});

async function showSettings(search: string) {
    const calls = await start(search);
    await act(async () => sshKeySharing.refresh());
    await act(async () => root.render(<SshKeysSettings />));
    return calls;
}
const labelled = (name: string) => document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

it('tells a phone apart in the question about a login', async () => {
    await start('?sshKeys=mobile&sshAsk=unknown');
    await act(async () => root.render(<SshApprovals />));
    const { textContent } = await openedDialog();
    expect(textContent).toContain('an SSH key of this phone');
    expect(textContent).toContain('iPhone, Secure Enclave');
    expect(textContent).not.toContain('this Mac');
});

it('copies the public half of a key on a Mac, where keys are not made or deleted', async () => {
    const writeClipboard = vi.fn().mockResolvedValue(undefined);
    const unregister = registerMobilePlatformHooks({ writeClipboard });
    await showSettings('?sshKeys=on');
    await press(labelled('Copy public key of GitHub'));
    unregister();
    expect(writeClipboard).toHaveBeenCalledWith(expect.stringMatching(/^ssh-ed25519 \S+ GitHub$/));
    expect(button('Create key')).toBeUndefined();
    expect(document.querySelector('code')).toBeNull();
});

it('shows, shares and deletes the key of a phone, deleting only after a dialog', async () => {
    const shareText = vi.fn().mockResolvedValue(true);
    const unregister = registerMobilePlatformHooks({ shareText });
    const { update } = await showSettings('?sshKeys=mobile');
    expect(document.body.textContent).toContain('SSH keys from this phone');
    expect(document.body.textContent).toContain('Confirm with Face ID');
    // The phone itself and its key: what the hardware always asks for has no switch.
    expect(document.querySelectorAll('input[role=switch]')).toHaveLength(2);
    const publicKey = document.querySelector('code')!.textContent;
    await press(labelled('Share public key of iPhone'));
    unregister();
    expect(shareText).toHaveBeenCalledWith({ text: publicKey, title: 'iPhone' });

    const remove = [...document.querySelectorAll('button')].find(({ textContent }) => textContent?.includes('Delete'))!;
    await press(remove);
    const dialog = await openedDialog();
    expect(dialog.textContent).toContain('Delete SSH key iPhone?');
    expect(update).not.toHaveBeenCalled();
    await press([...dialog.querySelectorAll('button')].find(({ textContent }) => textContent === 'Delete')!);
    expect(update).toHaveBeenCalledExactlyOnceWith({ type: 'deleteKey', fingerprint: 'SHA256:phone' });
    expect(document.body.textContent).toContain('No SSH key on this phone yet');
});

it('hides phone keys while sharing is off and creates one after switching on', async () => {
    const { update } = await showSettings('?sshKeys=mobile-empty');
    expect(document.querySelectorAll('input[role=switch]')).toHaveLength(1);
    expect(document.body.textContent).not.toContain('Keys your devices can use');
    expect(button('Create key')).toBeUndefined();

    await press(document.querySelector<HTMLInputElement>('input[role=switch]')!);
    expect(update).toHaveBeenCalledWith({ type: 'enabled', enabled: true });

    await press(button('Create key'));
    expect(update).toHaveBeenCalledWith({ type: 'createKey' });
    expect(document.querySelector('code')!.textContent).toMatch(/^ecdsa-sha2-nistp256 /);
    // No share sheet was registered.
    expect(labelled('Share public key of iPhone')).toBeNull();
    expect(button('Create key')).toBeDefined();
});

it('hides existing phone keys and biometrics when sharing is switched off', async () => {
    const { update } = await showSettings('?sshKeys=mobile');
    expect(document.querySelectorAll('input[role=switch]')).toHaveLength(2);
    expect(document.body.textContent).toContain('Keys your devices can use');
    expect(document.body.textContent).toContain('Confirm with Face ID');

    await press(document.querySelector<HTMLInputElement>('input[role=switch]')!);
    expect(update).toHaveBeenCalledWith({ type: 'enabled', enabled: false });
    expect(document.querySelectorAll('input[role=switch]')).toHaveLength(1);
    expect(document.body.textContent).not.toContain('Keys your devices can use');
    expect(document.body.textContent).not.toContain('Confirm with Face ID');
});

it('announces that a bridge came, which decides whether Settings have the page', async () => {
    stop = sshKeySharing.start(undefined);
    const seen: boolean[] = [];
    const unwatch = autorun(() => seen.push(Boolean(sshKeySharing.bridge)));
    await start('?sshKeys=mobile');
    unwatch();
    expect(seen).toEqual([false, true]);
});
