// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RootStore, RootStoreProvider } from '../../stores';
import { buttonNamed, press, settle, type, watching } from '../remote/testing';
import { BackendsPage } from './BackendsPage';
import { Backends } from './backendsStore';
import {
    CLOUD_IN,
    CLOUD_OUT,
    DOWN,
    LOCAL,
    type MockBackends,
    mockBackends,
    mockDaemon,
    ok,
    TEAM_BACKEND,
} from './testing';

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

describe('Cloud section', () => {
    it('shows only one Cloud section and hides local and separate Self-hosted lists', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT]);
        await draw(bridge);

        expect(row('This computer')).toBeNull();
        expect(text(container)).not.toContain('Local user');

        const sections = [...container.querySelectorAll<HTMLElement>('section[aria-labelledby]')].map(
            section => section.querySelector('h2')?.textContent
        );
        expect(sections).toEqual(['Clowdy Cloud']);
        expect(buttonNamed(container, 'Add server')).toBeUndefined();
        expect(buttonNamed(container, 'Connect to self-hosted')).toBeDefined();
        expect(buttonNamed(container, 'Self-hosted')).toBeUndefined();
    });

    it('lets you switch between Clowdy Cloud and Self-hosted when signed out and sign in inline', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT]);
        await draw(bridge);

        await press(buttonNamed(container, 'Connect to self-hosted'));
        await settle();

        expect(buttonNamed(container, 'Connect to Clowdy Cloud')).toBeDefined();
        expect(text(container)).toContain('Connect to a self-hosted server');
        await press(buttonNamed(row('Self-hosted'), 'Sign in'));
        expect(text(container)).toContain('Enter the server address');

        bridge.signIn.mockImplementationOnce(() => new Promise(() => undefined));
        await type(
            container.querySelector<HTMLInputElement>('input[aria-label="Server address"]')!,
            ' https://backend.example:8443/ '
        );
        await press(buttonNamed(row('Self-hosted'), 'Sign in'));

        expect(bridge.signIn).toHaveBeenCalledWith({
            url: 'https://backend.example:8443',
            name: 'backend.example:8443',
        });

        act(() =>
            bridge.sendSignIn({
                connectionId: null,
                url: 'https://backend.example:8443',
                verificationCode: 'SERV-1234',
                expiresAt: 1,
            })
        );
        expect(text(row('Self-hosted'))).toContain('Type this code in your browser: SERV-1234');
        await press(buttonNamed(row('Self-hosted'), 'Cancel sign-in'));
        expect(bridge.cancelSignIn).toHaveBeenCalledOnce();
    });

    it('shows a connected self-hosted server in place of Clowdy Cloud', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT, TEAM_BACKEND]);
        await draw(bridge);

        const sections = [...container.querySelectorAll<HTMLElement>('section[aria-labelledby]')].map(
            section => section.querySelector('h2')?.textContent
        );
        expect(sections).toEqual(['Design team']);
        expect(text(row('Design team'))).toContain('https://backend.example:8443');
        expect(text(row('Design team'))).toContain('Connected');
        await press(buttonNamed(row('Design team'), 'Manage server')!);
        expect(bridge.openAdministration).toHaveBeenCalledWith(TEAM_BACKEND.id, undefined);
    });

    it('says Clowdy Cloud is unavailable where the app has no bridge', async () => {
        await draw(undefined);

        expect(text(container)).toContain('Clowdy Cloud is unavailable');
        expect(buttonNamed(container, 'Add server')).toBeUndefined();
    });

    it('renders a sign-in hero card without Manage account when signed out, and switches to account controls once signed in', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT]);

        await draw(bridge);

        expect(text(row('Clowdy Cloud'))).toContain('Connect to Clowdy Cloud');
        expect(text(row('Clowdy Cloud'))).toContain(
            'Keep Spaces and tasks synced across devices, and open chats on your online computers from anywhere'
        );
        expect(text(row('Clowdy Cloud'))).not.toContain('clowdy.max.reforma.dev');
        expect(buttonNamed(row('Clowdy Cloud'), 'Sign in')).toBeDefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Manage account')).toBeUndefined();

        act(() => bridge.send([LOCAL, CLOUD_IN]));
        await settle();

        expect(text(row('Clowdy Cloud'))).toContain('Connected');
        expect(text(row('Clowdy Cloud'))).toContain('Max');
        expect(text(row('Clowdy Cloud'))).toContain('max@example.com');
        expect(text(row('Clowdy Cloud'))).not.toContain('clowdy.max.reforma.dev');
        expect(row('Clowdy Cloud').querySelector('svg')).not.toBeNull();
        expect(buttonNamed(row('Clowdy Cloud'), 'Manage account')).toBeDefined();
        expect(buttonNamed(row('Clowdy Cloud'), 'Sign out')).toBeDefined();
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
        const bridge = mockBackends([LOCAL, CLOUD_IN]);
        await draw(bridge);
        expect(buttonNamed(row('Clowdy Cloud'), 'Retry')).toBeUndefined();

        act(() => bridge.send([LOCAL, DOWN]));
        await settle();
        expect(buttonNamed(row('Old server'), 'Retry')).toBeDefined();
        expect(text(row('Old server'))).toContain("Can't reach it");
        expect(text(row('Old server'))).toContain('The connection timed out');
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

    it('asks before it forgets an unreachable custom server, and says what stays', async () => {
        const bridge = mockBackends([LOCAL, DOWN]);

        await draw(bridge);
        await press(buttonNamed(row('Old server'), 'Remove server'));

        const options = confirm.mock.calls.at(-1)![0] as OpenConfirmModalOptions;

        expect(options.title).toBe('Remove Old server?');
        expect(options.message).toContain('Its data stays on the server');
        expect(bridge.remove).not.toHaveBeenCalled();

        await options.onConfirm();

        expect(bridge.remove).toHaveBeenCalledWith('down');
    });
});

describe('Edit SSH backend', () => {
    const SSH = { ...TEAM_BACKEND, name: 'Lab', url: 'http://127.0.0.1:8443', ssh: { host: 'build-host' } };
    const submit = () => press(document.body.querySelector('[role="dialog"] button[type="submit"]'));
    const edit = async (connection: typeof SSH, button = 'Enter credential') => {
        const bridge = mockBackends([LOCAL, connection]);

        await draw(bridge);
        await press(buttonNamed(row('Lab'), button));
        await settle();

        return bridge;
    };

    it('offers Enter credential on an SSH card when credential is refused, with no browser sign-in', async () => {
        const bridge = await edit(
            { ...SSH, status: 'unauthorized', detail: 'The backend refused the credential' },
            'Enter credential'
        );

        expect(text(row('Lab'))).toContain('The backend refused the credential');
        expect(buttonNamed(row('Lab'), 'Sign in')).toBeUndefined();
        expect(text(document.body)).toContain('Required: the server refused the saved credential');

        await submit();
        expect(text(document.body)).toContain('Enter the member credential');
        expect(bridge.addRemote).not.toHaveBeenCalled();

        await type(field('Member credential'), 'secret');
        await submit();
        expect(bridge.addRemote).toHaveBeenCalledWith(expect.objectContaining({ id: 'team', token: 'secret' }));
    });
});

describe('Self-hosted inline sign-in', () => {
    it('validates the URL inline and does not render Member credential or SSH', async () => {
        const bridge = mockBackends([LOCAL]);
        await draw(bridge);

        expect(buttonNamed(container, 'Member credential or SSH')).toBeUndefined();

        await press(buttonNamed(row('Self-hosted'), 'Sign in'));
        expect(text(row('Self-hosted'))).toContain('Enter the server address');
        expect(bridge.signIn).not.toHaveBeenCalled();

        await type(field('Server address'), ' https://backend.example:8443/ ');
        await press(buttonNamed(row('Self-hosted'), 'Sign in'));

        expect(bridge.signIn).toHaveBeenCalledWith({
            name: 'backend.example:8443',
            url: 'https://backend.example:8443',
        });
    });

    it('shows verification progress and lets Cancel sign-in abort', async () => {
        const bridge = mockBackends([LOCAL]);
        let reject: (error: Error) => void = () => undefined;

        bridge.signIn.mockImplementationOnce(() => new Promise((_resolve, fail) => (reject = fail)));
        bridge.cancelSignIn.mockImplementationOnce(async () => {
            act(() => bridge.sendSignIn(null));
            reject(
                new Error("Error invoking remote method 'desktop:backends-sign-in': Error: The sign-in was cancelled")
            );
            return true;
        });

        await draw(bridge);
        await type(field('Server address'), 'https://backend.example');
        await press(buttonNamed(row('Self-hosted'), 'Sign in'));
        await settle();

        expect(text(row('Self-hosted'))).toContain('Opening your browser');

        act(() =>
            bridge.sendSignIn({
                connectionId: null,
                url: 'https://backend.example',
                verificationCode: 'ABCD-2345',
                expiresAt: 1,
            })
        );
        expect(text(row('Self-hosted'))).toContain('Type this code in your browser: ABCD-2345');

        await press(buttonNamed(row('Self-hosted'), 'Cancel sign-in'));
        await settle();

        expect(bridge.cancelSignIn).toHaveBeenCalledOnce();
        expect(row('Self-hosted').querySelector('[role="alert"]')).toBeNull();
        expect(text(row('Self-hosted'))).not.toContain('ABCD-2345');
    });
});

describe('Sign in and sign out', () => {
    const SIGNED_OUT = { ...TEAM_BACKEND, status: 'signedOut' as const, detail: 'Sign in to use this backend' };

    it('prefills a signed-out custom server on the Self-hosted tab, signs it in, and drops it if switched back to Clowdy Cloud', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_OUT, SIGNED_OUT]);

        await draw(bridge);

        expect(container.querySelector<HTMLInputElement>('input[aria-label="Server address"]')?.value).toBe(
            'https://backend.example:8443'
        );

        bridge.signIn.mockImplementationOnce(() => new Promise(() => undefined));
        await press(buttonNamed(row('Self-hosted'), 'Sign in'));

        expect(bridge.signIn).toHaveBeenCalledWith({ connectionId: 'team' });

        act(() =>
            bridge.sendSignIn({
                connectionId: 'team',
                url: TEAM_BACKEND.url,
                verificationCode: 'QRST-6789',
                expiresAt: 1,
            })
        );
        expect(text(row('Self-hosted'))).toContain('Type this code in your browser: QRST-6789');

        await press(buttonNamed(container, 'Connect to Clowdy Cloud'));
        await settle();
        expect(bridge.remove).toHaveBeenCalledWith('team');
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

    it('offers Select Spaces to sync when connected with local Spaces and migrates checked ones', async () => {
        const bridge = mockBackends([LOCAL, CLOUD_IN], {
            'GET /v1/spaces/s_personal/tasks': ok({
                prefix: 'PER',
                statuses: [{ id: 'st_1', name: 'To do', category: 'todo' }],
                labels: [],
                tasks: [],
                counts: { active: 0, archived: 0 },
            }),
            'GET /v1/spaces/s_personal/ai-members': ok([]),
            'GET /v1/spaces/s_personal/folders': ok([]),
            'GET /v1/spaces/s_personal/archive?limit=100': ok({ tasks: [], nextCursor: null }),
            'GET /v1/teams': ok([{ id: 't1', name: 'Personal', role: 'admin' }]),
            'POST /v1/spaces': ok({ id: 's_cloud_personal', teamId: 't1', name: 'Personal' }),
            'GET /v1/machines': ok([{ id: 'm_mac', ownerUserId: 'user_max', name: 'Mac' }]),
            'POST /v1/machines/m_mac/spaces': ok({ ok: true }),
            'POST /v1/spaces/s_cloud_personal/folders': ok({ id: 'bf_1', name: 'Personal', git: null }),
            'POST /v1/spaces/s_cloud_personal/import': ok({ imported: 0 }),
        });
        const daemon = mockDaemon({
            memberships: [
                { backendId: LOCAL.backendId!, url: LOCAL.url, machineId: 'm_mac', pinnedCa: false },
                { backendId: CLOUD_IN.backendId!, url: CLOUD_IN.url, machineId: 'm_mac', pinnedCa: false },
            ],
            links: [
                { projectId: 'p_personal', backendId: LOCAL.backendId!, spaceId: 's_personal' },
                { projectId: 'p_web', backendId: LOCAL.backendId!, spaceId: 's_web' },
            ],
        });
        Object.assign(daemon.transport, {
            getRootSnapshot: vi.fn(async () => ({
                home: '/home/max',
                projects: [
                    {
                        id: 'p_personal',
                        name: 'Personal',
                        personal: true,
                        folders: [{ id: 'f1', path: '/Users/max/Clowdy/Personal' }],
                        taskPrefix: 'PER',
                        settings: {},
                        createdAt: 0,
                        position: 0,
                    },
                    {
                        id: 'p_web',
                        name: 'Website',
                        folders: [{ id: 'f2', path: '/Users/max/website' }],
                        taskPrefix: 'WEB',
                        settings: {},
                        createdAt: 0,
                        position: 1,
                    },
                ],
                cursor: 0,
            })),
        });

        const rootStore = new RootStore(daemon.transport, {
            storage: { getItem: () => null, setItem: () => undefined },
        });
        await rootStore.load();

        const started = store().start(bridge, daemon.transport);
        stop = started.stop;
        await started.loaded;
        await store().refreshWorker();

        act(() =>
            root.render(
                <RootStoreProvider value={rootStore}>
                    <Page />
                </RootStoreProvider>
            )
        );
        await settle();

        expect(text(row('Clowdy Cloud'))).toContain("Some of your Spaces aren't synced with Clowdy Cloud");
        await press(buttonNamed(row('Clowdy Cloud'), 'Select Spaces to sync'));
        await settle();

        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        expect(dialog).not.toBeNull();
        expect(dialog.textContent).toContain('Personal');
        expect(dialog.textContent).toContain('Website');
        expect(dialog.textContent).not.toContain('/tmp/website');
        expect(buttonNamed(dialog, 'Sync 2 spaces')).toBeDefined();

        const websiteBox = dialog.querySelector<HTMLInputElement>('input[aria-label="Website"]')!;
        expect(websiteBox.checked).toBe(true);
        await press(websiteBox);
        expect(websiteBox.checked).toBe(false);

        await press(buttonNamed(dialog, 'Sync 1 space'));
        await settle();

        expect(daemon.linkProjectToBackend).toHaveBeenCalledTimes(1);
        expect(daemon.linkProjectToBackend).toHaveBeenCalledWith('p_personal', {
            backendId: CLOUD_IN.backendId,
            spaceId: 's_cloud_personal',
        });
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Space synced with Clowdy Cloud' });
        rootStore.dispose();
    });
});
