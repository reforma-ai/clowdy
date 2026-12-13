// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buttonNamed, press, settle, type, watching } from '../remote/testing';
import { BackendsPage } from './BackendsPage';
import { Backends } from './backendsStore';
import { CLOUD_IN, CLOUD_OUT, DOWN, LOCAL, type MockBackends, mockBackends, TEAM_BACKEND } from './testing';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const confirm = vi.hoisted(() => vi.fn());
const toasts = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), success: vi.fn() }));
const shared = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: confirm,
}));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));
// The page reads the window's one store: the tests hand it one of their own.
vi.mock('./backendsStore', async importOriginal => {
    const actual = await importOriginal<typeof import('./backendsStore')>();
    const store = new actual.Backends();

    shared.store = store;

    return { ...actual, backends: store };
});

const store = () => shared.store as Backends;
// The babel plugin that makes the app's components observers does not run under Vitest: each part that reads the store is wrapped here.
const Page = watching(BackendsPage);

let container: HTMLDivElement;
let root: Root;
let stop: () => void;

async function draw(bridge: MockBackends | undefined) {
    const started = store().start(bridge);

    stop = started.stop;
    await started.loaded;
    act(() => root.render(<Page />));
    await settle();
}

const row = (name: string) =>
    container.querySelector<HTMLElement>(`section[aria-label="${name}"], li[aria-label="${name}"]`)!;
const text = (node: Element | null | undefined) => node?.textContent ?? '';
const field = (label: string) => document.body.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    confirm.mockReset();
    toasts.error.mockReset();

    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    stop?.();
    container.remove();
    vi.restoreAllMocks();
    document.body.innerHTML = '';
});

describe('Clowdy Cloud page', () => {
    it('hides the local computer connection, places Clowdy Cloud first, and puts custom servers under Self-hosted', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND, CLOUD_IN, DOWN]);
        await draw(bridge);

        expect(row('This computer')).toBeNull();
        expect(text(container)).not.toContain('Local user');

        const sections = [...container.querySelectorAll<HTMLElement>('section[aria-labelledby]')].map(
            section => section.querySelector('h2')?.textContent
        );
        expect(sections).toEqual(['Clowdy Cloud', 'Self-hosted']);
        const selfHostedItems = [...container.querySelectorAll<HTMLElement>('li[aria-label]')].map(item =>
            item.getAttribute('aria-label')
        );
        expect(selfHostedItems).toEqual(['Design team', 'Old server']);

        expect(buttonNamed(row('Old server'), 'Manage server')).toBeUndefined();
        await press(buttonNamed(row('Clowdy Cloud'), 'Manage account')!);
        expect(bridge.openAdministration).toHaveBeenCalledWith(CLOUD_IN.id, undefined);
        await press(buttonNamed(row('Design team'), 'Manage server')!);
        expect(bridge.openAdministration).toHaveBeenCalledWith(TEAM_BACKEND.id, undefined);
    });

    it('hides the Self-hosted section behind a link when no custom servers are added', async () => {
        await draw(mockBackends([LOCAL, CLOUD_OUT]));

        expect(text(container)).not.toContain('Self-hosted');
        expect(buttonNamed(container, 'Add server')).toBeUndefined();
        const cloudSection = container.querySelector<HTMLElement>('section[aria-labelledby]')!;
        expect(cloudSection.querySelector('h2')?.textContent).toBe('Clowdy Cloud');
        expect(buttonNamed(cloudSection, 'Connect to a self-hosted server')).toBeDefined();
    });

    it('says Clowdy Cloud is unavailable where the app has no bridge', async () => {
        await draw(undefined);

        expect(text(container)).toContain('Clowdy Cloud is unavailable');
        expect(buttonNamed(container, 'Connect to a self-hosted server')).toBeUndefined();
        expect(buttonNamed(container, 'Add server')).toBeUndefined();
    });

    it('lists each self-hosted connection with status in words and address', async () => {
        await draw(mockBackends([LOCAL, CLOUD_OUT, TEAM_BACKEND, DOWN]));

        expect(text(row('Design team'))).toContain('https://backend.example:8443 as Max');
        expect(text(row('Old server'))).toContain("Can't reach it");
        expect(text(row('Old server'))).toContain('The connection timed out');
    });

    it('renders a sign-in hero card without Manage account when signed out, and switches to account controls once signed in', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT]);

        await draw(bridge);

        expect(text(row('Clowdy Cloud'))).toContain('Connect to Clowdy Cloud');
        expect(text(row('Clowdy Cloud'))).toContain('Connect your devices and keep your Spaces and tasks in sync');
        expect(text(row('Clowdy Cloud'))).not.toContain('clowdy.max.reforma.dev');
        expect(buttonNamed(row('Clowdy Cloud'), 'Sign in')).toBeDefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Manage account')).toBeUndefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Rename Clowdy Cloud')).toBeUndefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Remove Clowdy Cloud')).toBeUndefined();

        act(() => bridge.send([LOCAL, CLOUD_IN]));
        await settle();

        expect(text(row('Clowdy Cloud'))).toContain('Connected');
        expect(text(row('Clowdy Cloud'))).toContain('Max');
        expect(text(row('Clowdy Cloud'))).toContain('max@example.com');
        expect(text(row('Clowdy Cloud'))).not.toContain('clowdy.max.reforma.dev');
        expect(row('Clowdy Cloud').querySelector('svg')).not.toBeNull();
        expect(buttonNamed(row('Clowdy Cloud'), 'Manage account')).toBeDefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Sign out')).toBeDefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Remove Clowdy Cloud')).toBeUndefined();
    });

    it('falls back to Clowdy Cloud title instead of displaying a raw userId when name matches userId', async () => {
        await draw(
            mockBackends([
                LOCAL,
                {
                    ...CLOUD_IN,
                    user: { id: '3d0139a3-6aee-47f4-a241-b7d07a6d2c5f', name: '3d0139a3-6aee-47f4-a241-b7d07a6d2c5f' },
                },
            ])
        );

        expect(text(row('Clowdy Cloud'))).not.toContain('3d0139a3-6aee-47f4-a241-b7d07a6d2c5f');
        expect(text(row('Clowdy Cloud'))).toContain('Clowdy Cloud');
    });

    it('signs in from the Clowdy Cloud card and shows verification code progress', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT]);

        await draw(bridge);
        bridge.signIn.mockImplementationOnce(() => new Promise(() => undefined));
        await press(buttonNamed(row('Clowdy Cloud'), 'Sign in'));

        expect(bridge.signIn).toHaveBeenCalledWith({ connectionId: CLOUD_OUT.id });

        act(() =>
            bridge.sendSignIn({
                connectionId: CLOUD_OUT.id,
                url: CLOUD_OUT.url,
                verificationCode: 'WXYZ-1234',
                expiresAt: 1,
            })
        );
        expect(text(row('Clowdy Cloud'))).toContain('Type this code in your browser: WXYZ-1234');
        expect(buttonNamed(row('Clowdy Cloud'), 'Cancel sign-in')).toBeDefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Sign in')).toBeUndefined();
        expect(row('Clowdy Cloud').querySelectorAll('button')).toHaveLength(1);

        act(() =>
            bridge.sendSignIn({
                connectionId: CLOUD_OUT.id,
                url: CLOUD_OUT.url,
                verificationCode: 'WXYZ-1234',
                loopback: true,
                expiresAt: 1,
            })
        );
        expect(text(row('Clowdy Cloud'))).toContain('Continue in your browser');
        expect(text(row('Clowdy Cloud'))).not.toContain('WXYZ-1234');
        const inProgressButton = buttonNamed(row('Clowdy Cloud'), 'Cancel sign-in');
        expect(inProgressButton?.textContent).toContain('Continue in your browser');
        await press(inProgressButton);
        expect(bridge.cancelSignIn).toHaveBeenCalledOnce();
    });

    it('offers Retry only when a connection is not up', async () => {
        await draw(mockBackends([LOCAL, CLOUD_IN, DOWN]));

        expect(buttonNamed(row('Clowdy Cloud'), 'Retry')).toBeUndefined();
        expect(buttonNamed(row('Old server'), 'Retry')).toBeDefined();
    });

    it('checks a connection again on Retry', async () => {
        const bridge = mockBackends([DOWN]);

        await draw(bridge);
        await press(buttonNamed(row('Old server'), 'Retry'));

        expect(bridge.retry).toHaveBeenCalledWith('down');
    });

    it('follows a change of the list', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT]);

        await draw(bridge);
        act(() => bridge.send([LOCAL, CLOUD_OUT, TEAM_BACKEND]));
        await settle();

        expect(row('Design team')).not.toBeNull();
    });

    it('asks before it forgets a server, and says what stays', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND]);

        await draw(bridge);
        await press(buttonNamed(row('Design team'), 'Remove Design team'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(options.title).toBe('Remove Design team?');
        expect(options.message).toContain('Its data stays on the server');
        expect(bridge.remove).not.toHaveBeenCalled();

        await options.onConfirm();

        expect(bridge.remove).toHaveBeenCalledWith('team');
    });

    it('renames a remote connection', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND]);

        await draw(bridge);
        await press(buttonNamed(row('Design team'), 'Rename Design team'));
        await settle();
        await type(field('Name'), 'Studio');
        await press(document.body.querySelector('button[type="submit"]'));

        expect(bridge.rename).toHaveBeenCalledWith('team', 'Studio');
    });
});

describe('Edit SSH backend', () => {
    const SSH = { ...TEAM_BACKEND, name: 'Lab', url: 'http://127.0.0.1:8443', ssh: { host: 'build-host' } };
    const submit = () => press(document.body.querySelector('button[type="submit"]'));
    const edit = async (connection: typeof SSH, button = 'Edit Lab') => {
        const bridge = mockBackends([LOCAL, connection]);

        await draw(bridge);
        await press(buttonNamed(row('Lab'), button));
        await settle();

        return bridge;
    };

    it('renames without the credential and sends nothing to the backend', async () => {
        const bridge = await edit(SSH);

        expect(text(document.body)).toContain('Leave empty to keep the saved credential');
        await type(field('Name'), 'Build lab');
        await submit();

        expect(bridge.rename).toHaveBeenCalledWith('team', 'Build lab');
        expect(bridge.addRemote).not.toHaveBeenCalled();
    });

    it('keeps the saved credential for a new fingerprint on the same host, leaving the check to main', async () => {
        const bridge = await edit(SSH);

        await type(field('Verified host fingerprint'), 'SHA256:verified');
        await submit();

        expect(bridge.addRemote).toHaveBeenCalledWith(
            expect.objectContaining({
                id: 'team',
                token: '',
                ssh: { host: 'build-host' },
                fingerprint: 'SHA256:verified',
            })
        );
    });

    it('asks for the credential again before a changed host or address is used', async () => {
        const bridge = await edit(SSH);

        await type(field('SSH host'), 'other-host');
        expect(text(document.body)).toContain('Required when the host or address changes');
        await submit();

        expect(text(document.body)).toContain('Enter the member credential');
        expect(bridge.addRemote).not.toHaveBeenCalled();

        await type(field('Member credential'), 'secret');
        await submit();

        expect(bridge.addRemote).toHaveBeenCalledWith(
            expect.objectContaining({ token: 'secret', ssh: { host: 'other-host' } })
        );
    });

    it('offers Enter credential on a signed-out or refused SSH row, with no browser sign-in', async () => {
        const bridge = await edit({ ...SSH, status: 'signedOut' }, 'Enter credential');

        expect(text(row('Lab'))).toContain('Enter a member credential to connect');
        expect(buttonNamed(row('Lab'), 'Sign in')).toBeUndefined();
        expect(text(document.body)).toContain('Required: no credential is saved on this computer');

        await submit();
        expect(text(document.body)).toContain('Enter the member credential');
        expect(bridge.addRemote).not.toHaveBeenCalled();

        await type(field('Member credential'), 'secret');
        await submit();
        expect(bridge.addRemote).toHaveBeenCalledWith(expect.objectContaining({ id: 'team', token: 'secret' }));
    });

    it('says a refused credential needs a new one', async () => {
        await edit(
            { ...SSH, status: 'unauthorized', detail: 'The backend refused the credential' },
            'Enter credential'
        );

        expect(text(document.body)).toContain('Required: the server refused the saved credential');
    });
});

describe('Add server', () => {
    const open = async (bridge = mockBackends([LOCAL]), mode: 'browser' | 'credential' = 'credential') => {
        await draw(bridge);
        await press(buttonNamed(container, 'Connect to a self-hosted server'));
        await settle();

        if (mode === 'credential') {
            await press(buttonNamed(document.body, 'Use a member credential instead'));
            await settle();
        }

        return bridge;
    };
    const submit = () => press(document.body.querySelector('button[type="submit"]'));

    it('adds SSH through the credential flow while preserving the remote address and explicit trust input', async () => {
        const bridge = await open(undefined, 'browser');
        await press(buttonNamed(document.body, 'SSH'));
        await settle();
        expect(field('Certificate authority')).toBeNull();
        await type(field('SSH host'), 'backend-alias');
        await type(field('Verified host fingerprint'), 'SHA256:verified');
        await type(field('Server address on the SSH host'), 'http://127.0.0.1:9876');
        await type(field('Member credential'), 'secret');
        await submit();
        expect(bridge.addRemote).toHaveBeenCalledWith({
            name: 'backend-alias',
            url: 'http://127.0.0.1:9876',
            token: 'secret',
            ssh: { host: 'backend-alias' },
            fingerprint: 'SHA256:verified',
        });
        expect(bridge.signIn).not.toHaveBeenCalled();
    });

    it('masks the credential and asks for the address and the credential before it sends anything', async () => {
        const bridge = await open();

        expect(field('Member credential').getAttribute('type')).toBe('password');

        await submit();

        expect(text(document.body)).toContain('Enter the server address');
        expect(text(document.body)).toContain('Enter the member credential');
        expect(bridge.addRemote).not.toHaveBeenCalled();
    });

    it('sends the trimmed address, the credential and the certificate authority', async () => {
        const bridge = await open();

        await type(field('Name'), 'Team');
        await type(field('URL'), ' https://backend.example:8443/ ');
        await type(field('Member credential'), 'secret');
        await act(async () => {
            const area = field('Certificate authority') as unknown as HTMLTextAreaElement;

            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '-----PEM-----');
            area.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await submit();

        expect(bridge.addRemote).toHaveBeenCalledWith({
            name: 'Team',
            url: 'https://backend.example:8443',
            token: 'secret',
            ca: '-----PEM-----',
        });
    });

    it('names the connection after its host when no name is given, and sends no authority', async () => {
        const bridge = await open();

        await type(field('URL'), 'https://backend.example:8443');
        await type(field('Member credential'), 'secret');
        await submit();

        expect(bridge.addRemote).toHaveBeenCalledWith({
            name: 'backend.example:8443',
            url: 'https://backend.example:8443',
            token: 'secret',
        });
    });

    it('shows the reason the main process refused with, inline, and keeps the form open', async () => {
        const bridge = await open();

        bridge.addRemote.mockRejectedValueOnce(
            new Error("Error invoking remote method 'desktop:backends-add-remote': Error: Credential refused")
        );
        await type(field('URL'), 'https://backend.example');
        await type(field('Member credential'), 'secret');
        await submit();

        const alerts = [...document.body.querySelectorAll('[role="alert"]')].map(node => node.textContent);

        expect(alerts).toContain('Credential refused');
        expect(Modal.opened).toHaveLength(1);
    });

    it('signs in with the browser by default, with no credential field, and closes once it is approved', async () => {
        const bridge = await open(mockBackends([LOCAL]), 'browser');

        expect(field('Member credential')).toBeNull();

        await type(field('URL'), ' https://backend.example:8443/ ');
        await submit();
        await settle();

        expect(bridge.signIn).toHaveBeenCalledWith({
            name: 'backend.example:8443',
            url: 'https://backend.example:8443',
        });
        expect(bridge.addRemote).not.toHaveBeenCalled();
        expect(Modal.opened).toHaveLength(0);
    });

    it('says it waits for the browser, and Cancel sign-in ends it without an error', async () => {
        const bridge = mockBackends([LOCAL]);
        let reject: (error: Error) => void = () => undefined;

        bridge.signIn.mockImplementationOnce(() => new Promise((_resolve, fail) => (reject = fail)));
        bridge.cancelSignIn.mockImplementationOnce(async () => {
            reject(
                new Error("Error invoking remote method 'desktop:backends-sign-in': Error: The sign-in was cancelled")
            );

            return true;
        });
        await open(bridge, 'browser');
        await type(field('URL'), 'https://backend.example');
        await submit();
        await settle();

        expect(text(document.body)).toContain('Opening your browser');

        // Main has the code: the dialog shows it, and ignores one for another connection's sign-in.
        act(() =>
            bridge.sendSignIn({ connectionId: 'team', url: 'https://x', verificationCode: 'ZZZZ-9999', expiresAt: 1 })
        );
        expect(text(document.body)).not.toContain('ZZZZ-9999');
        act(() =>
            bridge.sendSignIn({
                connectionId: null,
                url: 'https://backend.example',
                verificationCode: 'ABCD-2345',
                expiresAt: 1,
            })
        );
        expect(text(document.body)).toContain('Type this code in your browser: ABCD-2345');

        await press(buttonNamed(document.body, 'Cancel sign-in'));
        await settle();

        expect(bridge.cancelSignIn).toHaveBeenCalledOnce();
        expect(document.body.querySelector('[role="alert"]')).toBeNull();
        expect(text(document.body)).not.toContain('ABCD-2345');
        expect(Modal.opened).toHaveLength(1);
    });

    it('cancels a waiting sign-in when the dialog closes', async () => {
        const bridge = mockBackends([LOCAL]);

        bridge.signIn.mockImplementationOnce(() => new Promise(() => undefined));
        await open(bridge, 'browser');
        await type(field('URL'), 'https://backend.example');
        await submit();
        await settle();
        await act(async () => Modal.opened.at(-1)!.close(false));
        await settle();

        expect(bridge.cancelSignIn).toHaveBeenCalledOnce();
    });
});

describe('Sign in and sign out', () => {
    const SIGNED_OUT = { ...TEAM_BACKEND, status: 'signedOut' as const, detail: 'Sign in to use this backend' };

    it('offers Sign in, not Retry or Sign out, on a signed-out connection, and signs that connection in', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT, SIGNED_OUT]);

        await draw(bridge);

        expect(text(row('Design team'))).toContain('Signed out');
        expect(buttonNamed(row('Design team'), 'Retry')).toBeUndefined();
        expect(buttonNamed(row('Design team'), 'Sign out')).toBeUndefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Sign out')).toBeUndefined();

        bridge.signIn.mockImplementationOnce(() => new Promise(() => undefined));
        await press(buttonNamed(row('Design team'), 'Sign in'));

        expect(bridge.signIn).toHaveBeenCalledWith({ connectionId: 'team' });

        act(() =>
            bridge.sendSignIn({
                connectionId: 'team',
                url: TEAM_BACKEND.url,
                verificationCode: 'QRST-6789',
                expiresAt: 1,
            })
        );
        expect(text(row('Design team'))).toContain('Type this code in your browser: QRST-6789');
    });

    it('asks before it signs out, and says the sign-in is revoked and the machine kept', async () => {
        const bridge = mockBackends([LOCAL, TEAM_BACKEND]);

        await draw(bridge);
        await press(buttonNamed(row('Design team'), 'Sign out'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(options.title).toBe('Sign out of Design team?');
        expect(options.message).toContain('revokes this sign-in on the server');
        expect(options.message).toContain('Machine enrollment is kept');
        expect(bridge.signOut).not.toHaveBeenCalled();

        await options.onConfirm();

        expect(bridge.signOut).toHaveBeenCalledWith('team');
    });

    it('uses Clowdy Cloud wording when signing out of Clowdy Cloud', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_IN]);

        await draw(bridge);
        await press(buttonNamed(row('Clowdy Cloud'), 'Sign out'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(options.title).toBe('Sign out of Clowdy Cloud?');
        expect(options.message).toContain('revokes this sign-in on Clowdy Cloud');
    });
});
