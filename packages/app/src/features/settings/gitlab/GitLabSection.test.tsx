// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_GITHUB_CODE } from '../../../daemon/fixtureGitHubSetup';
import { FIXTURE_GITLAB_SELF_HOST, FIXTURE_GITLAB_SIGN_IN_FAILED_LINE } from '../../../daemon/fixtureGitLabSetup';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { GitLabSection } from './GitLabSection';

import type { FixtureGitHubSetupOptions } from '../../../daemon/fixtureGitHubSetup';
import type { FixtureGitLabScript } from '../../../daemon/fixtureGitLabSetup';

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

// xterm needs a layout engine; the fixture's terminal sign-in has no terminal, only its output.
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
 * The GitLab block of Settings > Source control on the fixture daemon: the GitLab CLI card, a row per GitLab host with its login and sign-in, and the field that adds a self-managed host.
 */

const storage = { getItem: () => null, setItem: () => undefined };
const LONG = { timeout: 4_000 };

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const flush = () => act(async () => {});
const until = (check: () => void) =>
    vi.waitFor(async () => {
        await flush();
        check();
    }, LONG);

async function start(gitLab?: Exclude<FixtureGitLabScript, 'ready'>, script: FixtureGitHubSetupOptions = {}) {
    store = new RootStore(new FixtureTransport({ gitLab, gitHub: script }), { storage });
    await store.load();
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <GitLabSection />
            </RootStoreProvider>
        );
    });
    await until(() => expect(store.gitlab.status).toBe('ready'));
}

const glabCard = () => container.querySelector<HTMLElement>('section[aria-label="GitLab CLI"]')!;
const row = (name: string) => glabCard().querySelector<HTMLElement>(`[aria-label="${name}"]`);
const button = (within: ParentNode, label: string) =>
    [...within.querySelectorAll<HTMLElement>('button, a')].find(
        element => element.textContent?.trim() === label || element.getAttribute('aria-label') === label
    );
const press = (element: HTMLElement | undefined) => act(async () => element!.click());
const addHost = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
async function openAddHost() {
    await press(button(container, 'Add host'));
    await until(() => expect(addHost()?.textContent).toContain('Add GitLab host'));
}
const field = () => addHost().querySelector<HTMLInputElement>('input[aria-label="GitLab hostname"]')!;

async function type(text: string) {
    const input = field();

    await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

        setter.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

beforeEach(() => {
    toasts.error.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    act(() => reactRoot.unmount());
    container.remove();
    store.dispose();
});

describe('a machine that is set up', () => {
    it('shows the GitLab CLI and who it is signed in as on each host', async () => {
        await start();

        expect(glabCard().textContent).toContain('GitLab CLI');
        expect(glabCard().textContent).toContain('Installed');
        expect(row('GitLab.com')!.textContent).toContain('Signed in as @dev');
        expect(row(FIXTURE_GITLAB_SELF_HOST)!.textContent).toContain('Signed in as @dana');
        expect(button(row('GitLab.com')!, 'Sign in again')).toBeDefined();
    });

    it('lets a self-managed host be removed, and never GitLab.com', async () => {
        await start();

        expect(button(row('GitLab.com')!, 'Remove GitLab.com')).toBeUndefined();

        await press(button(row(FIXTURE_GITLAB_SELF_HOST)!, `Remove ${FIXTURE_GITLAB_SELF_HOST}`));
        await until(() => expect(row(FIXTURE_GITLAB_SELF_HOST)).toBeNull());
    });
});

describe('a machine without glab', () => {
    it('offers installation and hides host management', async () => {
        await start('no_glab');

        expect(glabCard().textContent).toContain('Not installed');
        expect(button(glabCard(), 'Install')).toBeDefined();
        expect(row('GitLab.com')).toBeNull();
        expect(row(FIXTURE_GITLAB_SELF_HOST)).toBeNull();
        expect(button(container, 'Add host')).toBeUndefined();
    });
});

describe('signing in', () => {
    it('signs in on GitLab.com with a one-time code', async () => {
        await start('not_signed_in', { signin: 'running' });

        expect(row('GitLab.com')!.textContent).toContain('Not signed in');

        await press(button(row('GitLab.com')!, 'Sign in'));
        await until(() =>
            expect(document.querySelector('[role="dialog"]')?.textContent).toContain(FIXTURE_GITHUB_CODE)
        );

        expect(document.querySelector('[role="dialog"]')?.querySelectorAll('li')).toHaveLength(3);
        await act(async () => Modal.opened[0]!.cancel());
        await until(() => expect(store.gitlab.setup?.signInSession?.step).toBe('cancelled'));
        // The other host's row is not the one signing in.
        expect(row(FIXTURE_GITLAB_SELF_HOST)!.textContent).not.toContain(FIXTURE_GITHUB_CODE);
    });

    it('signs in on a self-managed host in a terminal, and shows its end', async () => {
        await start('not_signed_in');

        await press(button(row(FIXTURE_GITLAB_SELF_HOST)!, 'Sign in'));
        await until(() =>
            expect(row(FIXTURE_GITLAB_SELF_HOST)!.textContent).toContain('Answer GitLab CLI in the terminal to sign in')
        );

        expect(button(row(FIXTURE_GITLAB_SELF_HOST)!, 'Open terminal')).toBeDefined();
        await until(() =>
            expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
                m.desktop_gitlab_answer_in_terminal()
            )
        );

        await until(() => expect(row(FIXTURE_GITLAB_SELF_HOST)!.textContent).toContain('Signed in as @dana'));
        await until(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
        expect(toasts.success).toHaveBeenCalledWith({ message: m.desktop_sign_in_success({ name: 'dana' }) });
    });

    it('shows a terminal sign-in that failed with its words', async () => {
        await start('not_signed_in', { signin: 'failed' });

        await press(button(row(FIXTURE_GITLAB_SELF_HOST)!, 'Sign in'));
        await until(() =>
            expect(row(FIXTURE_GITLAB_SELF_HOST)!.textContent).toContain(FIXTURE_GITLAB_SIGN_IN_FAILED_LINE)
        );

        expect(button(row(FIXTURE_GITLAB_SELF_HOST)!, 'Show output')).toBeDefined();
        const retry = () => button(document.querySelector('[role="dialog"]')!, m.desktop_try_again());
        await until(() => expect(retry()).toBeDefined());
        await press(retry());
        await until(() => expect(store.gitlab.setup?.terminalSignIn?.maintenance.state).toBe('running'));
    });
});

describe('adding a host', () => {
    it('adds the hostname of a pasted address as a host to sign in on', async () => {
        await start();
        await openAddHost();

        await type('https://git.example.com:8443/group/project');
        await press(button(addHost(), 'Add host'));
        await until(() => expect(row('git.example.com')).not.toBeNull());

        expect(row('git.example.com')!.textContent).toContain('Not signed in');
        await until(() => expect(addHost()).toBeNull());
    });

    it('says what is wrong with text that is no hostname, without asking the daemon', async () => {
        await start();
        await openAddHost();
        const add = vi.spyOn(store.transport, 'addGitLabHost');

        await type('not a host');
        await press(button(addHost(), 'Add host'));

        expect(addHost().querySelector('[role="alert"]')?.textContent).toBe(
            'Enter a hostname such as gitlab.example.com'
        );
        expect(add).not.toHaveBeenCalled();
    });

    it("shows the daemon's refusal under the field", async () => {
        await start();
        await openAddHost();

        await type('github.com');
        await press(button(addHost(), 'Add host'));
        await until(() => expect(addHost().querySelector('[role="alert"]')?.textContent).toBe('This is a GitHub host'));
    });
});
