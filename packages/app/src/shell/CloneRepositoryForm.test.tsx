// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { ToastRegion } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { type GitCloneProgress, type Transport, TransportError } from '../daemon/transport';
import { homeFolder } from '../shared/homeFolder';
import { openCloneRepository } from './CloneRepositoryForm';

import type { GitCloneRequest, GitCloneTarget } from '@clowdy/protocol';
import type { CloneJob } from './cloneJob';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** The window draws on the next animation frame and its content mounts a little later. */
async function settle(ms = 60) {
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, ms));
    });
}

/** Longer than the rest the address and the folder get before the daemon is asked. */
const afterDelay = () => settle(450);

const REPOSITORY = 'https://github.com/acme/booking-api.git';

let toastRoot: Root;
let toastHost: HTMLDivElement;

let onAdd: ReturnType<typeof vi.fn<(paths: string[]) => void>>;

async function open(overrides: Partial<Transport> = {}, bridge?: { chooseDirectories: () => Promise<string[]> }) {
    if (bridge) (window as { desktop?: unknown }).desktop = bridge;

    toastHost = document.createElement('div');
    document.body.append(toastHost);
    toastRoot = createRoot(toastHost);
    await act(async () => toastRoot.render(<ToastRegion />));
    onAdd = vi.fn();
    // What a list does with the clone, as a list that shows no row for it does: the folder is added once it is made.
    const onClone = (job: CloneJob) => void job.result.then(made => made !== undefined && onAdd([made]));
    act(() => openCloneRepository({ transport: overrideTransport(new FixtureTransport(), overrides), onClone }));
    await settle();
}

const dialog = () => document.body.querySelector('form');
const button = (text: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
        candidate => candidate.textContent?.trim() === text
    );
const address = () =>
    document.body.querySelector<HTMLInputElement>(
        `input[aria-label="${m.desktop_settings_copy_repository_address()}"]`
    )!;
const folderField = () =>
    document.body.querySelector<HTMLInputElement>(`input[aria-label="${m.desktop_settings_clone_to()}"]`)!;
const destination = () =>
    (folderField()?.value ?? '') +
    [...(dialog()?.querySelectorAll('[aria-live="polite"]') ?? [])].map(region => region.textContent).join('');
const browse = () => button(m.desktop_settings_clone_browse());
const useDefault = () => button(m.desktop_settings_folder_use_default());
const alertText = () => document.body.querySelector('[role="alert"]')?.textContent;
const bar = () => document.body.querySelector('[role="progressbar"]');

function type(field: HTMLInputElement, value: string) {
    act(() => {
        field.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function press(element: HTMLElement | undefined) {
    await act(async () => element!.click());
    await settle();
}

/** Types the address and the folder, and waits until the daemon has said where it goes. */
async function aim(url: string, folder = '') {
    type(address(), url);

    if (folder) {
        type(folderField(), folder);
        act(() => folderField().blur());
    }

    await afterDelay();
}

/** A clone that the test ends itself, and the request it was made with. */
function pendingClone() {
    const calls: Array<{ request: GitCloneRequest; signal?: AbortSignal; progress?: (p: GitCloneProgress) => void }> =
        [];
    let settleClone: { resolve: (path: string) => void; reject: (error: unknown) => void } | undefined;
    const cloneGit: Transport['cloneGit'] = (request, progress, signal) => {
        calls.push({ request, signal, progress });

        return new Promise<string>((resolve, reject) => {
            settleClone = { resolve, reject };
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
    };

    return { calls, cloneGit, settle: () => settleClone! };
}

beforeEach(() => {
    homeFolder.set('/Users/dev');
    // The modal animates by itself, whatever the motion setting; a test that ends while it moves leaves a cancelled animation behind.
    const create = Modal.create.bind(Modal);

    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);

    await act(async () => {
        for (const close of document.querySelectorAll<HTMLButtonElement>('[data-toast] button[aria-label="Close"]')) {
            close.click();
        }
    });
    if (toastRoot) await act(async () => toastRoot.unmount());
    toastHost?.remove();
    vi.restoreAllMocks();
    delete (window as { desktop?: unknown }).desktop;
    homeFolder.set(undefined);
    document.body.innerHTML = '';
});

describe('Clone repository', () => {
    it('opens with the address field focused and Clone off, naming the default folder before anything is typed', async () => {
        await open();
        await settle(200);

        expect(dialog()).not.toBeNull();
        expect(document.activeElement).toBe(address());
        expect(address().placeholder).toBe('https://github.com/owner/repo.git');
        expect(button('Clone')!.disabled).toBe(true);
        expect(folderField().placeholder).toBe('');
        expect(destination()).toBe('~/Clowdy/Projects');
    });

    it('says the repository is made inside the default folder when no folder was chosen, with the whole path', async () => {
        await open({}, { chooseDirectories: async () => [] });
        await aim(REPOSITORY);

        expect(destination()).toBe('~/Clowdy/Projects/booking-api');
        expect(button('Clone')!.disabled).toBe(false);
    });

    it('uses the typed folder itself when it is new or empty, without repeating the path below the input', async () => {
        await open();

        await aim(REPOSITORY, '/Users/dev/somewhere/new');
        expect(destination()).toBe('~/somewhere/new');
        expect(button('Clone')!.disabled).toBe(false);

        type(folderField(), '/Users/dev/empty/');
        act(() => folderField().blur());
        await afterDelay();
        // The separator a copy leaves at the end is no difference.
        expect(destination()).toBe('~/empty');
        expect(button('Clone')!.disabled).toBe(false);
    });

    it('keeps a space typed in the folder field, and asks for the folder without the spaces around it', async () => {
        const asked: Array<string | undefined> = [];

        await open({
            getGitCloneTarget: async (url, folder) => {
                asked.push(folder);

                return { folder: folder ?? '/Users/dev/Clowdy/Projects', path: `${folder ?? ''}/${url.length}` };
            },
        });
        type(address(), REPOSITORY);
        type(folderField(), '/Users/dev/my ');

        // The field shows what was typed, so the next letter can come after the space.
        expect(folderField().value).toBe('/Users/dev/my ');
        await afterDelay();
        expect(asked.at(-1)).toBe('/Users/dev/my');
    });

    it('shows the subfolder inside a typed parent and restores the default destination on request', async () => {
        await open();
        await aim(REPOSITORY, '/Users/dev/code');

        expect(destination()).toBe('~/code/booking-api');
        expect(button('Clone')!.disabled).toBe(false);

        await press(useDefault());
        await afterDelay();
        expect(document.activeElement).toBe(address());
        expect(destination()).toBe('~/Clowdy/Projects/booking-api');
    });

    it('takes the folder from the system dialog in the desktop app, and goes back to the default folder on request', async () => {
        const chooseDirectories = vi.fn(async () => ['/Users/dev/empty']);

        await open({}, { chooseDirectories });
        expect(folderField()).toBeNull();

        await aim(REPOSITORY);
        await press(browse());
        await afterDelay();

        expect(chooseDirectories).toHaveBeenCalledOnce();
        expect(destination()).toBe('~/empty');

        await press(useDefault());
        await afterDelay();

        expect(useDefault()).toBeUndefined();
        expect(destination()).toContain('~/Clowdy/Projects/booking-api');
    });

    it('keeps the folder as it is when the system dialog is closed without a choice', async () => {
        await open({}, { chooseDirectories: async () => [] });
        await aim(REPOSITORY);
        await press(browse());
        await afterDelay();

        expect(destination()).toContain('~/Clowdy/Projects/booking-api');
    });

    it('gives no folder for an address that names no repository, and leaves Clone off', async () => {
        await open();
        await aim('nonsense');

        expect(destination()).toContain(m.desktop_settings_clone_invalid_url());
        expect(button('Clone')!.disabled).toBe(true);
    });

    it('shows a blocked target in the danger colour and leaves Clone off', async () => {
        await open();
        await aim('https://github.com/acme/car-rental.git');

        expect(destination()).toContain('~/Clowdy/Projects/car-rental');
        expect(destination()).toContain('already exists and is not an empty folder');
        expect(document.body.querySelector('[class*="danger"]')?.textContent).toContain('already exists');
        expect(button('Clone')!.disabled).toBe(true);
    });

    it('says when the daemon cannot tell where the clone would go', async () => {
        await open({
            getGitCloneTarget: async () => {
                throw new TransportError("Couldn't read the folder", 503);
            },
        });
        await aim(REPOSITORY);

        expect(destination()).toContain("Couldn't read the folder");
        expect(button('Clone')!.disabled).toBe(true);
    });

    it('drops the answer to an older address that arrives after the answer to a newer one', async () => {
        const waiting = new Map<string, (target: GitCloneTarget) => void>();
        const asked: string[] = [];

        await open({
            // A daemon that answers when it likes, whatever the window has stopped waiting for.
            getGitCloneTarget: (url, _folder) =>
                new Promise<GitCloneTarget>(resolve => {
                    asked.push(url);
                    waiting.set(url, resolve);
                }),
        });
        await afterDelay();
        waiting.get('')!({ folder: '/Users/dev/Clowdy/Projects' });
        await settle();

        type(address(), 'https://github.com/acme/one.git');
        await afterDelay();
        type(address(), 'https://github.com/acme/two.git');
        await afterDelay();

        expect(asked).toEqual(['', 'https://github.com/acme/one.git', 'https://github.com/acme/two.git']);

        await act(async () =>
            waiting.get('https://github.com/acme/two.git')!({
                folder: '/Users/dev/Clowdy/Projects',
                path: '/Users/dev/Clowdy/Projects/two',
            })
        );
        await act(async () =>
            waiting.get('https://github.com/acme/one.git')!({
                folder: '/Users/dev/Clowdy/Projects',
                path: '/Users/dev/Clowdy/Projects/one',
            })
        );
        await settle();

        expect(destination()).toContain('~/Clowdy/Projects/two');
        expect(destination()).not.toContain('/one');
    });

    it('does not offer Clone while the daemon has not answered for the address and folder now in the fields', async () => {
        const base = new FixtureTransport();
        let answer: (target: GitCloneTarget) => void = () => undefined;
        let slow = false;

        await open({
            getGitCloneTarget: (url, folder, signal) =>
                slow ? new Promise(resolve => (answer = resolve)) : base.getGitCloneTarget(url, folder, signal),
        });
        await aim(REPOSITORY);
        expect(button('Clone')!.disabled).toBe(false);

        // The folder changes: until the daemon answers for it, the old path is not one to clone to.
        slow = true;
        type(folderField(), '/Users/dev/code');
        await afterDelay();
        expect(destination()).toBe('/Users/dev/code');
        expect(button('Clone')!.disabled).toBe(true);

        await act(async () => answer({ folder: '/Users/dev/code', path: '/Users/dev/code/booking-api' }));
        expect(button('Clone')!.disabled).toBe(false);
        // The daemon's answer stays out of the way while the person is typing.
        expect(folderField().value).toBe('/Users/dev/code');
        await act(async () => {
            folderField().dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
            );
        });
        await settle();
        expect(document.activeElement).toBe(button('Clone'));
        expect(destination()).toBe('~/code/booking-api');
    });

    it('closes the dialog, shows progress and adds the finished clone', async () => {
        const clone = pendingClone();
        await open({ cloneGit: clone.cloneGit });
        await aim(REPOSITORY, '/Users/dev/code');
        await press(button('Clone'));
        expect(dialog()).toBeNull();
        expect(clone.calls[0].request).toEqual({ url: REPOSITORY, path: '/Users/dev/code/booking-api' });
        expect(button('Cancel')).toBeDefined();
        expect(document.querySelector('button[aria-label="Close"]')).toBeNull();
        act(() => clone.calls[0].progress!({ label: 'Receiving objects', percent: 42 }));
        await settle();
        expect(bar()).toBeNull();
        expect(document.querySelector('[data-toast-region]')?.textContent).toContain('Receiving objects 42%');
        await act(async () => clone.settle().resolve('/Users/dev/code/booking-api'));
        expect(onAdd).toHaveBeenCalledExactlyOnceWith(['/Users/dev/code/booking-api']);
    });

    it('cancels the background clone without adding a folder', async () => {
        const clone = pendingClone();
        await open({ cloneGit: clone.cloneGit });
        await aim(REPOSITORY);
        await press(button('Clone'));
        await press(button('Cancel'));
        expect(clone.calls[0].signal?.aborted).toBe(true);
        expect(onAdd).not.toHaveBeenCalled();
    });

    it('closes the form with Cancel without starting a clone', async () => {
        const clone = pendingClone();
        await open({ cloneGit: clone.cloneGit });
        await aim(REPOSITORY);
        await press(button(m.common_cancel()));

        expect(dialog()).toBeNull();
        expect(clone.calls).toHaveLength(0);
    });

    it('reports a background clone failure', async () => {
        const clone = pendingClone();
        await open({ cloneGit: clone.cloneGit });
        await aim(REPOSITORY);
        await press(button('Clone'));
        await act(async () =>
            clone.settle().reject(new TransportError('repository not found', 409, 'Check the address'))
        );
        expect(document.body.textContent).toContain('repository not found');
        expect(document.body.textContent).toContain('Check the address');
        expect(onAdd).not.toHaveBeenCalled();
    });

    it('keeps the last destination while looking up a new URL in the same folder and disables Clone', async () => {
        const base = new FixtureTransport();
        let answer: (target: GitCloneTarget) => void = () => undefined;
        let slow = false;

        await open({
            getGitCloneTarget: (url, folder, signal) =>
                slow ? new Promise(resolve => (answer = resolve)) : base.getGitCloneTarget(url, folder, signal),
        });
        await aim(REPOSITORY);
        expect(destination()).toContain('~/Clowdy/Projects/booking-api');

        slow = true;
        type(address(), 'https://github.com/acme/booking-ap');
        await afterDelay();

        expect(destination()).toContain('~/Clowdy/Projects/booking-api');
        expect(document.body.querySelector('[aria-busy="true"]')).not.toBeNull();
        expect(button('Clone')!.disabled).toBe(true);

        await act(async () =>
            answer({ folder: '/Users/dev/Clowdy/Projects', path: '/Users/dev/Clowdy/Projects/booking-ap' })
        );

        expect(destination()).toContain('~/Clowdy/Projects/booking-ap');
        expect(document.body.querySelector('[aria-busy="true"]')).toBeNull();
    });

    it('shows why a folder is refused even when the daemon named no path', async () => {
        await open({
            getGitCloneTarget: async () => ({
                folder: '/Users/dev/notes.txt',
                blocked: '/Users/dev/notes.txt is a file',
            }),
        });
        await aim('nonsense');

        expect(destination()).toContain('/Users/dev/notes.txt is a file');
        expect(destination()).not.toContain(m.desktop_settings_clone_invalid_url());
        expect(button('Clone')!.disabled).toBe(true);
    });

    it('shows the default folder immediately on reset and returns focus to Browse', async () => {
        await open({}, { chooseDirectories: async () => ['/Users/dev/empty'] });
        await aim(REPOSITORY);
        await press(browse());
        await afterDelay();
        expect(destination()).toBe('~/empty');

        await press(useDefault());

        // At once, before the daemon answers for the reset: the folder it named for the default folder, not the one just left.
        expect(destination()).toBe('~/Clowdy/Projects');
        // The button that was pressed is gone with the folder: the focus is in the window, on the way to choose another.
        expect(document.activeElement).toBe(browse());
    });

    it('takes one folder from the system dialog and says so when it hands back several', async () => {
        await open({}, { chooseDirectories: async () => ['/Users/dev/code', '/Users/dev/empty'] });
        await aim(REPOSITORY);
        await press(browse());

        expect(alertText()).toBe('Choose one folder');
        expect(destination()).toContain('~/Clowdy/Projects/booking-api');
        expect(button('Clone')!.disabled).toBe(false);
    });

    it('goes through on the fixtures: progress, then the folder made, which closes the dialog', async () => {
        await open();
        await aim(REPOSITORY, '/Users/dev/empty');
        await press(button('Clone'));
        await vi.waitFor(() => expect(onAdd).toHaveBeenCalledOnce(), { timeout: 8000, interval: 100 });
        await settle();

        expect(onAdd).toHaveBeenCalledExactlyOnceWith(['/Users/dev/empty']);
        expect(dialog()).toBeNull();
    }, 15_000);
});
