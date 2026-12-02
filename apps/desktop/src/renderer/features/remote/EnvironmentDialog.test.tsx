// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openEnvironmentDialog } from './EnvironmentDialog';
import { BUILD, mockBridge, press, settle, stateOf, type } from './testing';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const field = (label: string) => document.body.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const errors = () => [...document.body.querySelectorAll('[role="alert"]')].map(node => node.textContent);
const submit = () => press(document.body.querySelector('button[type="submit"]'));
const open = async (props: Parameters<typeof openEnvironmentDialog>[0]) => {
    act(() => openEnvironmentDialog(props));
    await settle();
};

beforeEach(() => {
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('Add environment', () => {
    it('offers direct connection with a masked token and saves its target', async () => {
        const bridge = mockBridge(stateOf(null));
        await open({ bridge });
        await act(async () => {
            Modal.opened[0].selectTab('direct');
        });
        await settle();
        expect(field('Server token').type).toBe('password');
        expect(field('Identity file')).toBeNull();
        const releases = document.body.querySelector<HTMLAnchorElement>(
            'a[href="https://github.com/reforma-ai/clowdy/releases"]'
        );
        expect(releases?.textContent).toContain('Download server archive');
        const commands = [...document.body.querySelectorAll('code')].map(node => node.textContent);
        expect(commands).toContain('uname -m');
        expect(commands).toContain('tar -xzf clowdy-server-<version>-linux-<arch>.tar.gz');
        expect(commands).toContain('./clowdy-server-<version>-linux-<arch>/install.sh');
        expect(commands).toContain('~/.local/bin/clowdy-server direct-enable <ip> <port>');
        expect(commands).toContain('~/.local/bin/clowdy-server restart');
        expect(commands).toContain('~/.local/bin/clowdy-server token-show');
        await type(field('Host'), '10.1.2.3');
        await type(field('Port'), '8080');
        await submit();
        expect(errors()).toContain('Enter the server token');
        await type(field('Server token'), 'a'.repeat(64));
        await submit();
        expect(bridge.save).toHaveBeenCalledWith({
            id: undefined,
            name: '10.1.2.3',
            host: '10.1.2.3',
            port: 8080,
            transport: 'direct',
            token: 'a'.repeat(64),
        });
    });

    it.each([
        ['', 'Enter the port and server token'],
        ['a'.repeat(64), 'Enter the port'],
    ])('identifies missing direct fields', async (token, message) => {
        const bridge = mockBridge(stateOf(null));
        await open({ bridge });
        await act(async () => Modal.opened[0].selectTab('direct'));
        await settle();
        await type(field('Host'), '10.1.2.3');
        await type(field('Server token'), token);
        await submit();
        expect(errors()).toContain(message);
        expect(bridge.save).not.toHaveBeenCalled();
    });

    it('asks for the fields of an environment', async () => {
        await open({ bridge: mockBridge(stateOf(null)) });

        expect(document.body.textContent).toContain('Add remote server');
        expect(['Name', 'Host', 'User', 'Port', 'Identity file'].map(label => field(label) !== null)).toEqual([
            true,
            true,
            true,
            true,
            true,
        ]);
        expect(field('Server data folder')).toBeNull();
    });

    it('shows the error of every field that is wrong once a save is tried, and sends nothing', async () => {
        const bridge = mockBridge(stateOf(null));

        await open({ bridge });
        await type(field('Host'), 'two words');
        await type(field('Port'), '70000');
        await submit();

        expect(errors()).toEqual(['Use a host name or user@host, without spaces', 'Use a number from 1 to 65535']);
        expect(bridge.save).not.toHaveBeenCalled();
        expect(Modal.opened).toHaveLength(1);
    });

    it('shows a field error once the person has left the field, and takes it away when it is put right', async () => {
        await open({ bridge: mockBridge(stateOf(null)) });
        await type(field('Port'), 'abc');

        expect(errors()).toEqual([]);

        await act(async () => field('Port').dispatchEvent(new FocusEvent('focusout', { bubbles: true })));

        expect(errors()).toEqual(['Use a number from 1 to 65535']);

        await type(field('Port'), '2222');

        expect(errors()).toEqual([]);
    });

    it('saves what was typed, trimmed and with the port as a number, and closes', async () => {
        const bridge = mockBridge(stateOf(null));

        await open({ bridge });
        await type(field('Name'), ' Build server ');
        await type(field('Host'), 'build.example.com');
        await type(field('User'), 'deploy');
        await type(field('Port'), '2222');
        await type(field('Identity file'), '~/.ssh/build_ed25519');
        await submit();
        await settle();

        expect(bridge.save).toHaveBeenCalledExactlyOnceWith({
            name: 'Build server',
            host: 'build.example.com',
            user: 'deploy',
            port: 2222,
            identityFile: '~/.ssh/build_ed25519',
        });
        expect(Modal.opened).toHaveLength(0);
        expect(bridge.connect).toHaveBeenCalledExactlyOnceWith('env_new');
    });

    it('saves an SSH target without requiring a name', async () => {
        const bridge = mockBridge(stateOf(null));

        await open({ bridge });
        await type(field('Host'), 'deploy@build.example.com');
        await submit();
        await settle();

        expect(bridge.save).toHaveBeenCalledExactlyOnceWith({
            name: 'build.example.com',
            host: 'build.example.com',
            user: 'deploy',
        });
    });

    it('splits a pasted target on blur and saves its parts', async () => {
        const bridge = mockBridge(stateOf(null));
        await open({ bridge });
        await type(field('Host'), 'deploy@[2001:db8::1]:2222');
        await act(async () => field('Host').dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
        expect([field('Host').value, field('User').value, field('Port').value]).toEqual([
            '2001:db8::1',
            'deploy',
            '2222',
        ]);
        await submit();
        await settle();
        expect(bridge.save).toHaveBeenCalledExactlyOnceWith({
            name: '2001:db8::1',
            host: '2001:db8::1',
            user: 'deploy',
            port: 2222,
        });
    });

    it('keeps conflicting fields and refuses to save', async () => {
        const bridge = mockBridge(stateOf(null));
        await open({ bridge });
        await type(field('User'), 'other');
        await type(field('Host'), 'deploy@host:2222');
        await act(async () => field('Host').dispatchEvent(new FocusEvent('focusout', { bubbles: true })));
        await submit();
        expect([field('Host').value, field('User').value, field('Port').value]).toEqual([
            'deploy@host:2222',
            'other',
            '',
        ]);
        expect(bridge.save).not.toHaveBeenCalled();
    });

    it('keeps the form open with the words of the main process when it refuses what the form let through', async () => {
        const bridge = mockBridge(stateOf(null));

        bridge.save.mockRejectedValue(
            new Error("Error invoking remote method 'desktop:remote-save': Error: The identity file does not exist")
        );
        await open({ bridge });
        await type(field('Name'), 'Lab');
        await type(field('Host'), 'lab');
        await submit();
        await settle();

        expect(errors()).toEqual(['The identity file does not exist']);
        expect(Modal.opened).toHaveLength(1);
    });
});

describe('Edit environment', () => {
    it('requires the token again after a direct destination changes', async () => {
        const bridge = mockBridge(stateOf(null));
        const environment = {
            id: 'env_build',
            name: 'Direct',
            host: '127.0.0.1',
            port: 4321,
            transport: 'direct' as const,
        };
        await open({ bridge, environment });
        await type(field('Host'), '127.0.0.2');
        await submit();
        expect(bridge.save).not.toHaveBeenCalled();
        expect(errors()).toContain('Enter the server token');
        await type(field('Server token'), 'b'.repeat(64));
        await submit();
        expect(bridge.save).toHaveBeenCalledWith({
            id: environment.id,
            name: 'Direct',
            host: '127.0.0.2',
            port: 4321,
            transport: 'direct',
            token: 'b'.repeat(64),
        });
    });

    it('is filled in from the environment, and saves it under the same id', async () => {
        const bridge = mockBridge(stateOf(null));

        await open({ bridge, environment: BUILD });

        expect(field('Name').value).toBe('Build server');
        expect(field('Host').value).toBe('build.example.com');
        expect(field('Port').value).toBe('22');

        await type(field('Port'), '2200');
        await submit();
        await settle();

        expect(bridge.save).toHaveBeenCalledExactlyOnceWith({
            id: 'env_build',
            name: 'Build server',
            host: 'build.example.com',
            user: 'deploy',
            port: 2200,
        });
        expect(bridge.connect).not.toHaveBeenCalled();
    });

    it('closes without saving when nothing changed', async () => {
        const bridge = mockBridge(stateOf(null));

        await open({ bridge, environment: { ...BUILD, dataDir: '/srv/clowdy' } });

        await submit();
        await settle();

        expect(bridge.save).not.toHaveBeenCalled();
        expect(Modal.opened).toHaveLength(0);
    });
});
