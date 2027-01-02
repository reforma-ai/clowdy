// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_GITLAB_SELF_HOST } from '../../daemon/fixtureGitLabSetup';
import { FIXTURE_RSA_KEY, FIXTURE_SSH_KEY } from '../../daemon/fixtureSshKey';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { RootStore } from '../../stores';
import { presentCloneError } from '../spaceFolders/cloneErrorCopy';
import { type SpaceFolderEntry, SpaceFolderProblem } from '../spaceFolders/SpaceFolderRow';
import { SpaceFolderSetup } from '../spaceFolders/SpaceFolderSetup';
import { spaceClones } from '../spaceFolders/spaceClones';
import { openGitSetupModal } from './GitSetupModal';

import type { FixtureSshKeyScript } from '../../daemon/fixtureSshKey';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => {
    const queue = { add: vi.fn(() => 'progress'), update: vi.fn(), close: vi.fn() };
    return {
        error: vi.fn(),
        success: vi.fn(),
        progress: vi.fn(() => queue),
    };
});

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const storage = { getItem: () => null, setItem: () => undefined };

let modalContainer: HTMLDivElement;
let root: RootStore;
let hostRoot: Root;

const press = async (target: HTMLElement) => {
    await act(async () => {
        target.click();
    });
};

const buttonNamed = (within: ParentNode, label: string) =>
    [...within.querySelectorAll<HTMLElement>('button, a')].find(item => item.textContent?.trim() === label);

beforeEach(() => {
    document.body.innerHTML = '';
    modalContainer = document.createElement('div');
    document.body.appendChild(modalContainer);
    hostRoot = createRoot(modalContainer);
    const transport = new FixtureTransport({ gitWrites: { github: 'no_gh' } });
    root = new RootStore(transport, { storage });
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    await act(async () => hostRoot.unmount());
    root?.dispose();
    vi.clearAllMocks();
});

describe('presentCloneError', () => {
    it('translates host key, auth, and grant errors into calm messages', () => {
        expect(presentCloneError({ message: 'Host key verification failed.' })).toEqual({
            message: m.desktop_space_folders_clone_ssh_host_key(),
            setupProblem: 'ssh_host_key_failed',
            calm: true,
            repository: undefined,
        });

        expect(
            presentCloneError({
                message: 'git@github.com: Permission denied (publickey).',
                details: { reason: 'git_auth_failed', repository: { host: 'github.com', owner: 'acme', name: 'web' } },
            })
        ).toEqual({
            message: m.desktop_space_folders_clone_needs_auth(),
            setupProblem: 'git_auth_failed',
            calm: true,
            repository: { host: 'github.com', owner: 'acme', name: 'web' },
        });

        expect(
            presentCloneError({
                message: 'Grant access',
                details: {
                    github: 'grant_required',
                    owner: 'acme',
                    name: 'web',
                    installUrl: 'https://github.com/apps/clowdy-app/installations/new',
                },
            })
        ).toMatchObject({
            message: m.desktop_space_folders_clone_grant_required({ repo: 'acme/web' }),
            setupProblem: 'github_grant_required',
            calm: true,
        });

        expect(presentCloneError({ message: 'Disk full' })).toEqual({
            message: 'Disk full',
            calm: false,
            repository: undefined,
        });
    });
});

describe('GitSetupModal & spaceClones recovery', () => {
    it('opens the in-flow Git setup modal when single folder clone hits a host/auth problem and retries on press', async () => {
        await root.load();
        const transport = root.transport;
        const cloneGit = vi
            .spyOn(transport, 'cloneGit')
            .mockRejectedValueOnce(
                new TransportError('Host key verification failed.', 409, undefined, {
                    reason: 'git_auth_failed',
                    repository: { host: 'github.com', owner: 'acme', name: 'clowdy' },
                })
            )
            .mockResolvedValueOnce('/home/clowdy/projects/clowdy');

        const cloned = await spaceClones.clone({
            transport,
            projectId: 'prj_1',
            folderId: 'fld_1',
            name: 'clowdy',
            url: 'git@github.com:acme/clowdy.git',
            path: '/home/clowdy/projects/clowdy',
            root,
            deviceName: 'Docker 2 (SSH)',
        });

        expect(cloned).toBe(false);
        expect(toasts.error).not.toHaveBeenCalled();

        await vi.waitFor(() => {
            const modalEl = Modal.opened.at(-1)?.windowEl;
            expect(modalEl?.textContent).toContain(
                m.desktop_git_setup_modal_title_device({ device: 'Docker 2 (SSH)' })
            );
            expect(modalEl?.textContent).toContain('GitHub CLI');
            expect(modalEl?.textContent).toContain('Clowdy GitHub App');
        });

        const modalEl = Modal.opened.at(-1)!.windowEl!;
        const retryButton = buttonNamed(modalEl, m.desktop_space_folders_retry_clone())!;
        expect(retryButton).toBeTruthy();

        await press(retryButton);
        await vi.waitFor(() => expect(cloneGit).toHaveBeenCalledTimes(2));
        expect(toasts.success).toHaveBeenCalled();
    });

    it('shows the Grant Clowdy access alert when GitHub App grant is missing', async () => {
        await root.load();
        await act(async () => {
            openGitSetupModal({
                root,
                transport: root.transport,
                deviceName: 'Docker 2 (SSH)',
                failure: {
                    message: 'Grant Clowdy access to acme/clowdy on GitHub',
                    details: {
                        github: 'grant_required',
                        owner: 'acme',
                        name: 'clowdy',
                        installUrl: 'https://github.com/apps/clowdy-app/installations/new',
                    },
                },
                onRetry: vi.fn(),
            });
        });

        await vi.waitFor(() => {
            const modalEl = Modal.opened.at(-1)?.windowEl;
            expect(modalEl?.textContent).toContain(m.desktop_git_grant_repo_access());
            expect(modalEl?.textContent).toContain(
                m.desktop_space_folders_clone_grant_required({ repo: 'acme/clowdy' })
            );
        });
    });

    it('uses missing-git and host-key modal copy cleanly and handles Set up Git from SpaceFolderProblem', async () => {
        const missingTransport = new FixtureTransport({ gitWrites: { github: 'no_git' } });
        const missingRoot = new RootStore(missingTransport, { storage });
        await missingRoot.load();
        await missingRoot.github.refresh();

        const connection = {
            id: 'conn_1',
            backendId: 'b_1',
            url: 'https://cloud.clowdy.app',
            user: { id: 'u_1', email: 'max@example.com' },
            status: 'connected' as const,
            ssh: false,
        };
        const setup = new SpaceFolderSetup(
            missingRoot,
            connection as never,
            'b_1',
            's_1',
            'Clowdy',
            undefined,
            missingRoot.daemons.primaryId,
            missingTransport
        );
        const entry: SpaceFolderEntry = {
            name: 'clowdy',
            setup,
            view: {
                folder: { id: 'fld_1', path: '/tmp/clowdy' },
                name: 'clowdy',
                missing: false,
                isMain: true,
                chats: 0,
                setup: { cloneUrl: 'git@github.com:acme/clowdy.git' },
            },
        };

        await act(async () => {
            hostRoot.render(<SpaceFolderProblem entry={entry} />);
        });
        await press(buttonNamed(modalContainer, m.desktop_conversation_set_up_git())!);

        await vi.waitFor(() => {
            const modalEl = Modal.opened.at(-1)?.windowEl;
            expect(modalEl?.textContent).toContain(m.desktop_git_setup_modal_missing_git_description());
        });

        for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
        missingRoot.dispose();

        await root.load();
        await act(async () => {
            openGitSetupModal({
                root,
                transport: root.transport,
                failure: {
                    message: 'Host key verification failed.',
                    details: { reason: 'ssh_host_key_failed' },
                },
            });
        });

        await vi.waitFor(() => {
            const modalEl = Modal.opened.at(-1)?.windowEl;
            expect(modalEl?.textContent).toContain(m.desktop_git_setup_modal_host_key_description());
        });
    });

    describe('on another host than GitHub', () => {
        const text = () => Modal.opened.at(-1)?.windowEl?.textContent ?? '';
        const open = async (
            gitLab: 'no_glab' | 'not_signed_in' | undefined,
            options: { host?: string; url?: string; owner?: string; reason?: string },
            sshKey?: FixtureSshKeyScript
        ) => {
            root.dispose();
            root = new RootStore(new FixtureTransport({ gitLab, sshKey }), { storage });
            await root.load();
            await act(async () => {
                openGitSetupModal({
                    root,
                    transport: root.transport,
                    deviceName: 'Docker 1',
                    url: options.url,
                    failure: {
                        message: 'Permission denied (publickey).',
                        details: {
                            reason: options.reason ?? 'git_auth_failed',
                            ...(options.host && {
                                repository: { host: options.host, owner: options.owner ?? 'acme', name: 'app' },
                            }),
                        },
                    },
                    onRetry: vi.fn(),
                });
            });
            await vi.waitFor(() => expect(text()).toContain(m.desktop_space_folders_retry_clone()));
        };

        it('offers the sign-in of GitLab.com alone', async () => {
            await open('not_signed_in', { host: 'gitlab.com' });

            await vi.waitFor(() => expect(text()).toContain(m.desktop_settings_account_sign_in()));
            expect(text()).toContain(m.desktop_git_setup_modal_gitlab_description({ host: 'GitLab.com' }));
            expect(text()).not.toContain('GitHub');
            expect(text()).not.toContain(m.desktop_gitlab_add_host());
        });

        it('offers to install GitLab CLI, and takes the host from the address when the failure has none', async () => {
            await open('no_glab', { url: 'git@gitlab.com:acme/app.git' });

            await vi.waitFor(() => expect(text()).toContain(m.desktop_connections_not_installed()));
            expect(text()).toContain(m.desktop_git_setup_modal_gitlab_description({ host: 'GitLab.com' }));
        });

        it('lists only the self-managed host the repository is on', async () => {
            await open(undefined, { host: FIXTURE_GITLAB_SELF_HOST });

            await vi.waitFor(() => expect(text()).toContain(FIXTURE_GITLAB_SELF_HOST));
            expect(text()).toContain(m.desktop_git_setup_modal_gitlab_description({ host: FIXTURE_GITLAB_SELF_HOST }));
            expect(text()).not.toContain('GitLab.com');
        });

        it.each([
            ['a site that is neither', 'Bitbucket', { host: 'bitbucket.org' }],
            ['a web address with a port', 'git.acme.dev:8443', { host: 'git.acme.dev:8443' }],
            ['plain http', 'git.acme.dev', { host: 'git.acme.dev', url: 'http://git.acme.dev/acme/app.git' }],
        ])('offers no sign-in for %s', async (_what, site, options) => {
            await open(undefined, options);

            expect(text()).toContain(m.desktop_git_setup_modal_site_description({ site }));
            expect(text()).not.toMatch(/GitLab|GitHub/);
        });

        const named = (label: string) => buttonNamed(Modal.opened.at(-1)!.windowEl!, label);

        it('creates a key for Bitbucket, copies it, and opens the page to add it on', async () => {
            await open(undefined, { host: 'bitbucket.org' });
            await vi.waitFor(() => expect(text()).toContain(m.desktop_ssh_key_none()));
            expect(named(m.desktop_open_name({ name: 'Bitbucket' }))).toBeUndefined();

            await press(named(m.desktop_ssh_key_create())!);

            await vi.waitFor(() => expect(named(m.desktop_ssh_key_copy())).toBeDefined());
            expect(text()).not.toContain(FIXTURE_SSH_KEY);
            await press(named(m.desktop_ssh_key_copy())!);
            expect(await navigator.clipboard.readText()).toBe(FIXTURE_SSH_KEY);
            expect(text()).toContain(m.desktop_ssh_key_add_to_site({ site: 'Bitbucket' }));
            expect(named(m.desktop_ssh_key_copy())).toBeDefined();
            expect(named(m.desktop_ssh_key_create())).toBeUndefined();
            expect(named(m.desktop_open_name({ name: 'Bitbucket' }))?.getAttribute('href')).toBe(
                'https://bitbucket.org/account/settings/ssh-keys/'
            );
        });

        it('asks for an RSA key for Azure DevOps, also when there is another', async () => {
            await open(undefined, { host: 'dev.azure.com', owner: 'acme/site/_git' }, 'ready');
            await vi.waitFor(() => expect(text()).toContain(m.desktop_ssh_key_none()));

            await press(named(m.desktop_ssh_key_create())!);

            await vi.waitFor(() => expect(named(m.desktop_ssh_key_copy())).toBeDefined());
            await press(named(m.desktop_ssh_key_copy())!);
            expect(await navigator.clipboard.readText()).toBe(FIXTURE_RSA_KEY);
            expect(named(m.desktop_open_name({ name: 'Azure DevOps' }))?.getAttribute('href')).toBe(
                'https://dev.azure.com/acme/_usersSettings/keys'
            );
        });

        it.each([
            ['locked', () => m.desktop_ssh_key_locked()],
            ['no_ssh', () => m.desktop_ssh_key_no_openssh()],
            ['old', () => m.desktop_ssh_key_update_clowdy()],
        ] as const)('says what is in the way of a key: %s', async (script, words) => {
            await open(undefined, { host: 'codeberg.org' }, script);

            await vi.waitFor(() => expect(text()).toContain(words()));
            expect(named(m.desktop_ssh_key_create())).toBeUndefined();
        });

        it('keeps the key it creates when the window gets the focus back meanwhile', async () => {
            await open(undefined, { host: 'codeberg.org' });
            await vi.waitFor(() => expect(named(m.desktop_ssh_key_create())).toBeDefined());
            const create = root.transport.createSshKey.bind(root.transport);
            const read = vi.spyOn(root.transport, 'getSshKey');
            let finish = () => {};
            vi.spyOn(root.transport, 'createSshKey').mockImplementationOnce(async type => {
                await new Promise<void>(resolve => (finish = resolve));
                return create(type);
            });

            await press(named(m.desktop_ssh_key_create())!);
            await act(async () => void window.dispatchEvent(new Event('focus')));
            expect(read).not.toHaveBeenCalled();
            await act(async () => finish());

            await vi.waitFor(() => expect(named(m.desktop_ssh_key_copy())).toBeDefined());
        });

        it('keeps a refusal to create a key in a toast, with the button ready again', async () => {
            await open(undefined, { host: 'codeberg.org' });
            await vi.waitFor(() => expect(named(m.desktop_ssh_key_create())).toBeDefined());
            vi.spyOn(root.transport, 'createSshKey').mockRejectedValueOnce(
                new TransportError('The file is taken', 409)
            );

            await press(named(m.desktop_ssh_key_create())!);

            await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledWith({ message: 'The file is taken' }));
            expect(named(m.desktop_ssh_key_create())).toBeDefined();
        });

        it('offers no key when the server showed another host key', async () => {
            await open(undefined, { host: 'bitbucket.org', reason: 'ssh_host_key_failed' });

            expect(text()).toContain(m.desktop_git_setup_modal_site_host_key_description({ site: 'Bitbucket' }));
            expect(text()).not.toContain(m.desktop_ssh_key_none());
        });

        it('says it cannot sign in to an unknown host, until it is added as a GitLab host', async () => {
            await open(undefined, { host: 'git.acme.dev' });
            const other = m.desktop_git_setup_modal_unknown_host_description({ host: 'git.acme.dev' });
            await vi.waitFor(() => expect(text()).toContain(other));

            await act(async () => root.gitlab.addHost('git.acme.dev'));

            await vi.waitFor(() =>
                expect(text()).toContain(m.desktop_git_setup_modal_gitlab_description({ host: 'git.acme.dev' }))
            );
            expect(text()).not.toContain(m.desktop_gitlab_add_host());
        });
    });
});
