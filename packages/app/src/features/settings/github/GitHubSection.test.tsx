// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { enrolledDaemonId } from '../../../bridge/daemons';
import {
    FIXTURE_GITHUB_CODE,
    FIXTURE_GITHUB_INSTALL_FAILED_LINE,
    FIXTURE_GITHUB_SIGN_IN_FAILED_LINE,
    FIXTURE_GITHUB_SIGN_IN_URL,
} from '../../../daemon/fixtureGitHubSetup';
import { FIXTURE_GITHUB_LOGIN } from '../../../daemon/fixtureGitPublish';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { GitHubSection } from './GitHubSection';

import type { FixtureGitHubSetupOptions } from '../../../daemon/fixtureGitHubSetup';
import type { FixtureGitHubScript } from '../../../daemon/fixtureGitPublish';
import type { Transport } from '../../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => {
    const queue = { add: vi.fn((_options: unknown) => 'progress'), close: vi.fn() };

    return {
        error: vi.fn<(options: { message: string }) => void>(),
        success: vi.fn(),
        queue,
        progress: (options: unknown) => {
            const key = queue.add(options);

            return { close: () => queue.close(key) };
        },
    };
});

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

// xterm needs a layout engine: the window of an install mounts the view only when the daemon has a terminal for it, which the fixture has not.
vi.mock('../../terminal/TerminalView', () => ({
    TerminalView: class {
        mount() {}
        unmount() {}
        fit() {}
        syncTheme() {}
        setAddToChat() {}
        dispose() {}
    },
}));

/*
 * The GitHub block of Settings > Source control on the fixture daemon, whose machine each test sets up (`github`) and whose installs and sign-ins end as the test says (`script`).
 * Every state of the cards is on this page: what a clean machine shows, and what each press leads to.
 */

const storage = { getItem: () => null, setItem: () => undefined };
const LONG = { timeout: 4_000 };

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const flush = () => act(async () => {});
/** Waits for `check` to hold, drawing what the stores changed meanwhile. */
const until = (check: () => void) =>
    vi.waitFor(async () => {
        await flush();
        check();
    }, LONG);

function machine(
    github?: Exclude<FixtureGitHubScript, 'ready'>,
    script: Pick<FixtureGitHubSetupOptions, 'install' | 'signin'> = {}
) {
    return new FixtureTransport({ gitWrites: { github }, gitHub: script });
}

/** Starts the store on `transport` and draws the section once the setup is read. */
async function start(transport: Transport = machine(), status: 'ready' | 'failed' = 'ready') {
    store = new RootStore(transport, { storage });
    await store.load();
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <GitHubSection />
            </RootStoreProvider>
        );
    });
    await until(() => expect(store.github.status).toBe(status));
}

const card = (name: string) => container.querySelector<HTMLElement>(`section[aria-label="${name}"]`);
const gitHub = () => card('GitHub CLI')!;
const button = (within: ParentNode, label: string) =>
    [...within.querySelectorAll<HTMLElement>('button, a')].find(
        element => element.textContent?.trim() === label || element.getAttribute('aria-label') === label
    );
const press = (element: HTMLElement | undefined) => act(async () => element!.click());
const isDisabled = (element: HTMLElement | undefined) =>
    element!.hasAttribute('disabled') || element!.getAttribute('aria-disabled') === 'true';

async function installGitOnlyFromMenu() {
    await press(button(gitHub(), m.desktop_settings_copy_installation_actions()));
    await press(
        [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            item => item.textContent === m.desktop_install_git_only()
        )
    );
}

beforeEach(() => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    toasts.queue.add.mockReset().mockReturnValue('progress');
    toasts.queue.close.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(async () => {
    act(() => reactRoot.unmount());
    for (const modal of Modal.opened) await modal.close(false);
    container.remove();
    store.dispose();
});

describe('a machine that is set up', () => {
    it('shows one GitHub card with who is signed in and the version of gh, and no Git card', async () => {
        await start();

        expect(container.querySelector('h2')?.textContent).toBe('GitHub');
        expect(
            [...container.querySelectorAll('section[aria-label]')].map(section => section.getAttribute('aria-label'))
        ).toEqual(['GitHub CLI']);
        expect(gitHub().textContent).toContain('v2.98.0');
        expect(gitHub().textContent).toContain(`Signed in as @${FIXTURE_GITHUB_LOGIN}`);
        const signInAgain = button(gitHub(), 'Sign in again');
        expect(signInAgain).toBeDefined();
        expect(signInAgain?.getAttribute('data-variant')).toBe('bordered');
        expect(signInAgain?.getAttribute('data-color')).toBe('secondary');
        expect(signInAgain?.closest('[class*="rowActions"]')).toBeNull();
        expect(button(gitHub(), 'Install')).toBeUndefined();
        expect(button(gitHub(), 'Sign in')).toBeUndefined();
    });

    it('says nothing about what gh is for, as a provider says nothing about its CLI', async () => {
        await start();

        expect(gitHub().textContent).not.toMatch(/pull request|needed|requires/i);
    });

    it('shows a loading line until the first answer', async () => {
        const transport = machine('slow');

        store = new RootStore(transport, { storage });
        await store.load();
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <GitHubSection />
                </RootStoreProvider>
            );
        });

        expect(container.textContent).toContain('Checking version');
        expect(card('GitHub CLI')?.textContent).toContain('Checking sign-in status');

        await until(() => expect(card('GitHub CLI')?.textContent).not.toContain('Checking version'));
    });
});

describe('gh that is not installed', () => {
    it('says Not installed and offers Install, with the command the installer runs on the button', async () => {
        await start(machine('no_gh'));

        expect(gitHub().textContent).toContain('Not installed');
        expect(button(gitHub(), 'Install')).toBeDefined();
        expect(button(gitHub(), 'Sign in')).toBeUndefined();
        expect(card('Git')).toBeNull();
        expect(gitHub().textContent).not.toMatch(/v\d/);
    });

    it('installs it from one press, in a window with the output, and then says Not signed in with Sign in', async () => {
        await start(machine('no_gh'));
        const install = vi.spyOn(store.github, 'install');

        await press(button(gitHub(), 'Install'));

        expect(install).toHaveBeenCalledWith('gh');
        await until(() =>
            expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Install GitHub CLI')
        );
        await until(() =>
            expect(toasts.success).toHaveBeenCalledWith(expect.objectContaining({ title: 'GitHub CLI' }))
        );
        await until(() => expect(gitHub().textContent).toContain('Not signed in'));

        expect(gitHub().textContent).toContain('v2.98.0');
        expect(button(gitHub(), 'Sign in')).toBeDefined();
        expect(button(gitHub(), 'Install')).toBeUndefined();
        await until(() => expect(document.querySelector('[data-modal="github-install-gh"]')).toBeNull());
    });

    it('shows an install that runs as a link to its window, with what it printed, and no Install button', async () => {
        await start(machine('no_gh', { install: 'running' }));

        await press(button(gitHub(), 'Install'));
        await until(() => expect(store.github.setup?.gh.maintenance?.state).toBe('running'));
        const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;

        await press(
            [...dialog.querySelectorAll<HTMLElement>('button')].find(
                element => element.getAttribute('aria-label') === 'Close'
            )
        );
        await until(() => expect(document.querySelector('[data-modal="github-install-gh"]')).toBeNull());

        expect(button(gitHub(), 'Installing')).toBeDefined();
        expect(button(gitHub(), 'Install')).toBeUndefined();
        expect(gitHub().textContent).toContain('Fetching gh');
        // Closed, the window is a progress toast, as a provider's is.
        expect(toasts.queue.add).toHaveBeenCalledWith(expect.objectContaining({ title: 'Installing GitHub CLI' }));

        await press(button(gitHub(), 'Installing'));
        await until(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('Fetching gh'));
    });

    it('says what the installer said when it failed, and offers Install again', async () => {
        await start(machine('no_gh', { install: 'failed' }));

        await press(button(gitHub(), 'Install'));
        await until(() => expect(gitHub().textContent).toContain(FIXTURE_GITHUB_INSTALL_FAILED_LINE));

        expect(button(gitHub(), 'Show output')).toBeDefined();
        expect(button(gitHub(), 'Install')).toBeDefined();
        expect(gitHub().textContent).toContain('Not installed');
    });

    it('is refused as a toast when the daemon refuses, with the card as it was', async () => {
        await start(
            overrideTransport(machine('no_gh'), {
                installGitHubTool: () => Promise.reject(new Error('GitHub CLI is being installed already')),
            })
        );

        await press(button(gitHub(), 'Install'));
        await until(() =>
            expect(toasts.error).toHaveBeenCalledWith({ message: 'GitHub CLI is being installed already' })
        );

        expect(button(gitHub(), 'Install')).toBeDefined();
        await until(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    });

    it('offers the guide and Check again, with no Install, where the machine has no installer', async () => {
        await start(machine('no_installer'));

        expect(gitHub().textContent).toContain('Not installed');
        expect(button(gitHub(), 'Install')).toBeUndefined();
        expect(button(gitHub(), 'Open installation guide')?.getAttribute('href')).toBe(
            'https://github.com/cli/cli#installation'
        );

        const read = vi.spyOn(store.github, 'refresh');

        await press(button(gitHub(), 'Check again'));

        expect(read).toHaveBeenCalled();
    });
});

describe('gh that is installed and not signed in', () => {
    it('says Not signed in and offers Sign in', async () => {
        await start(machine('not_signed_in'));

        expect(gitHub().textContent).toContain('Not signed in');
        expect(gitHub().textContent).toContain('v2.98.0');
        const signIn = button(gitHub(), 'Sign in');
        expect(signIn).toBeDefined();
        expect(signIn?.getAttribute('data-variant')).toBe('bordered');
        expect(signIn?.getAttribute('data-color')).toBe('secondary');
        expect(signIn?.closest('[class*="rowActions"]')).toBeNull();
        expect(button(gitHub(), 'Install')).toBeUndefined();
        expect(button(gitHub(), 'Sign in again')).toBeUndefined();
    });

    it('shows the one-time code and the link while the sign-in runs, and ends with the login', async () => {
        await start(machine('not_signed_in'));

        await press(button(gitHub(), 'Sign in'));
        await until(() =>
            expect(document.querySelector('[role="dialog"]')?.textContent).toContain(FIXTURE_GITHUB_CODE)
        );

        expect(document.querySelector('[role="dialog"]')?.querySelectorAll('li')).toHaveLength(3);
        expect(gitHub().textContent).not.toContain('Not signed in');
        expect(button(document.querySelector('[role="dialog"]')!, 'Open GitHub')?.getAttribute('href')).toBe(
            FIXTURE_GITHUB_SIGN_IN_URL
        );
        expect(button(gitHub(), 'Cancel')).toBeUndefined();
        expect(button(gitHub(), 'Sign in')).toBeUndefined();

        await until(() => expect(gitHub().textContent).toContain(`Signed in as @${FIXTURE_GITHUB_LOGIN}`));

        expect(gitHub().textContent).not.toContain(FIXTURE_GITHUB_CODE);
        expect(gitHub().textContent).not.toContain('Waiting for sign-in');
        const signInAgain = button(gitHub(), 'Sign in again');
        expect(signInAgain).toBeDefined();
        expect(signInAgain?.getAttribute('data-variant')).toBe('bordered');
        expect(signInAgain?.getAttribute('data-color')).toBe('secondary');
        expect(signInAgain?.closest('[class*="rowActions"]')).toBeNull();
    });

    it('keeps a failed sign-in in its window with retry', async () => {
        await start(machine('not_signed_in', { signin: 'failed' }));

        await press(button(gitHub(), 'Sign in'));
        await until(() =>
            expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(
                FIXTURE_GITHUB_SIGN_IN_FAILED_LINE
            )
        );

        expect(gitHub().textContent).toContain('Not signed in');
        expect(button(gitHub(), 'Sign in')).toBeDefined();
    });

    it('keeps the daemon refusal in the sign-in window', async () => {
        await start(
            overrideTransport(machine('not_signed_in'), {
                startGitHubSignIn: () => Promise.reject(new Error('A sign-in to GitHub CLI is already running')),
            })
        );

        await press(button(gitHub(), 'Sign in'));

        await until(() =>
            expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain(
                'A sign-in to GitHub CLI is already running'
            )
        );
    });

    it('says it could not tell who is signed in when the read did not answer, with the reason and Sign in', async () => {
        await start(machine('failed'));

        expect(gitHub().textContent).toContain('Could not tell who is signed in');
        expect(button(gitHub(), 'Sign in')).toBeDefined();
    });
});

describe('git that is not installed', () => {
    it('installs both tools from the GitHub CLI card on a machine that has neither', async () => {
        const transport = machine('none');
        await start(transport);

        expect(card('Git')).toBeNull();
        await press(button(gitHub(), 'Install Git and GitHub CLI'));
        await until(() => expect(button(gitHub(), 'Sign in')).toBeDefined());

        expect(await transport.getGitHubSetup()).toMatchObject({
            git: { installed: true },
            gh: { installed: true },
        });
    });

    it('offers to install Git alone when GitHub CLI is already installed', async () => {
        await start(machine('no_git'));

        expect(card('Git')).toBeNull();
        expect(isDisabled(button(gitHub(), 'Sign in again'))).toBe(true);
        await press(button(gitHub(), 'Install Git'));
        await until(() => expect(isDisabled(button(gitHub(), 'Sign in again'))).toBe(false));

        expect(toasts.success).toHaveBeenCalledWith(expect.objectContaining({ title: 'Git' }));
    });

    it('installs just Git when chosen from the installation menu', async () => {
        const transport = machine('none');
        await start(transport);

        await installGitOnlyFromMenu();
        await until(() => expect(toasts.success).toHaveBeenCalledWith(expect.objectContaining({ title: 'Git' })));

        expect(await transport.getGitHubSetup()).toMatchObject({
            git: { installed: true },
            gh: { installed: false },
        });
    });

    it('keeps the Git installer output and retry action visible after a Git-only failure', async () => {
        await start(machine('none', { install: 'failed' }));

        await installGitOnlyFromMenu();
        await until(() => expect(button(gitHub(), m.desktop_workspace_show_output())).toBeDefined());
        expect(button(gitHub(), m.desktop_install_name({ name: 'Git' }))).toBeDefined();
    });
});

describe('reading', () => {
    it('says the read failed with a way to try again, and shows the cards when it works', async () => {
        const base = machine();
        let fail = true;

        await start(
            overrideTransport(base, {
                getGitHubSetup: () =>
                    fail ? Promise.reject(new Error('The daemon did not answer')) : base.getGitHubSetup(),
            }),
            'failed'
        );

        expect(container.textContent).toContain('GitHub could not be checked. The daemon did not answer');
        expect(card('GitHub CLI')).toBeNull();
        expect(container.textContent).not.toContain('Checking version');

        fail = false;
        await press(button(container, 'Try again'));
        await until(() => expect(card('GitHub CLI')).not.toBeNull());

        expect(container.textContent).not.toContain('could not be checked');
    });

    it('keeps the cards when a later read fails, and says so', async () => {
        const base = machine();
        let fail = false;

        await start(
            overrideTransport(base, {
                getGitHubSetup: () =>
                    fail ? Promise.reject(new Error('The daemon did not answer')) : base.getGitHubSetup(),
            })
        );

        fail = true;
        await act(async () => {
            window.dispatchEvent(new Event('focus'));
        });
        await until(() => expect(container.textContent).toContain('GitHub could not be checked'));

        expect(card('GitHub CLI')).not.toBeNull();
    });

    it('reads again when the window gets the focus back, so a program installed in a terminal shows up', async () => {
        await start();
        const read = vi.spyOn(store.github, 'refresh');

        await act(async () => {
            window.dispatchEvent(new Event('focus'));
        });

        expect(read).toHaveBeenCalledTimes(1);
    });

    it('reads again when the daemon says the setup changed', async () => {
        await start();
        const read = vi.spyOn(store.github, 'refresh');

        store.github.changed();
        await flush();

        expect(read).toHaveBeenCalledTimes(1);
    });

    it('reads GitHub setup and GitHub App status from the bound remote transport', async () => {
        const localTransport = machine();
        const remoteSetup = vi.fn(async () => ({
            git: {
                id: 'git' as const,
                name: 'Git',
                installed: true,
                version: '2.44.0',
                installGuide: 'https://git-scm.com/downloads',
            },
            gh: {
                id: 'gh' as const,
                name: 'GitHub CLI',
                installed: true,
                version: '2.50.0',
                canInstall: false,
                installGuide: 'https://github.com/cli/cli#installation',
            },
            signIn: { status: 'signed-in' as const, login: 'remote-gh-user', checkedAt: Date.now() },
        }));
        const remoteApp = vi.fn(async () => ({
            connected: false,
            installUrl: 'https://github.com/apps/clowdy-app/installations/new',
        }));
        const remoteTransport = overrideTransport(machine(), {
            getGitHubSetup: remoteSetup,
            getGitHubAppStatus: remoteApp,
        });
        const localSetup = vi.spyOn(localTransport, 'getGitHubSetup');

        store = new RootStore(localTransport, {
            storage,
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4555',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
        });
        await store.load();
        const peer = await store.openEnrolledDaemon({
            connectionId: 'conn_1',
            machineId: 'mach_1',
            backendId: 'bk_1',
        });
        localSetup.mockClear();
        remoteSetup.mockClear();

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <PlaceTransportProvider value={peer.gatedTransport}>
                        <GitHubSection />
                    </PlaceTransportProvider>
                </RootStoreProvider>
            );
        });

        await until(() => expect(container.textContent).toContain('remote-gh-user'));
        expect(remoteSetup).toHaveBeenCalled();
        expect(remoteApp).toHaveBeenCalled();
        expect(localSetup).not.toHaveBeenCalled();
    });
});
