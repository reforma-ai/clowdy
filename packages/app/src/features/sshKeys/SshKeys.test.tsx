// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { backends } from '../backends/backendsStore';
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
    await pass(50);
    const { textContent } = document.querySelector('[role=alertdialog]')!;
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
    await act(async () => root.render(<SshKeysSettings />));
    expect(document.body.textContent).toContain('Secretive, ECDSA');
    const row = [...document.querySelectorAll('label, div')].findLast(
        element => element.textContent?.startsWith('Production') && element.querySelector('input[role=switch]')
    )!;
    await press(row.querySelector<HTMLInputElement>('input[role=switch]')!);
    expect(update).toHaveBeenCalledWith({ type: 'key', fingerprint: 'SHA256:a', shared: false });
    expect(document.body.textContent).toContain('root on backup.example.com');
    await press(button('Forget'));
    expect(update).toHaveBeenCalledWith({ type: 'forget', rule: '1' });
    expect(document.body.textContent).not.toContain('deploy on prod.example.com');
});
