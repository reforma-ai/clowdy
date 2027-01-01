// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { RootStore } from '../../../stores';
import { openSpaceFoldersDialog } from './SpaceFoldersDialog';

import type { Transport } from '../../../daemon/transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const settle = (ms = 60) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));
const button = (name: string) =>
    [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.trim() === name)!;
const press = async (name: string) => {
    await act(async () => button(name).click());
    await settle();
};
/** Opens the menu of a folder's row. */
const folderMenu = async (name: string) => {
    await act(async () =>
        document.body.querySelector<HTMLButtonElement>(`button[aria-label="More actions for ${name}"]`)!.click()
    );
    await settle();
    return [...document.body.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
};
const rows = () =>
    [...document.body.querySelectorAll('[data-folder-path]')].map(row => row.getAttribute('data-folder-path'));
const type = (field: HTMLInputElement, value: string) =>
    act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
const EXISTING = '/Users/dev/clowdy';
let root: RootStore;
const saved = () => root.projectById(FIXTURE_EMPTY_PROJECT_ID)!.folders.map(folder => folder.path);
const open = async (overrides: Partial<Transport> = {}, extra: string[] = [], path = EXISTING) => {
    const data = createFixtureData();
    const project = data.projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)!;
    project.folders[0].path = path;
    project.folders.push(...extra.map((path, index) => ({ id: `extra-${index}`, path })));
    root = new RootStore(overrideTransport(new FixtureTransport({ data }), overrides));
    await root.load();
    act(() => openSpaceFoldersDialog({ project, root }));
    await settle();
};

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    root?.dispose();
    vi.restoreAllMocks();
    delete (window as { desktop?: unknown }).desktop;
    document.body.innerHTML = '';
});

describe('Space folders', () => {
    it('opens an editable list with the folder actions and inline inputs', async () => {
        await open({}, ['/work/extra']);

        expect(rows()).toEqual([EXISTING, '/work/extra']);
        expect((await folderMenu('extra')).map(item => item.textContent)).toEqual([
            'Edit',
            'Worktree settings…',
            'Hide folder',
            'Remove…',
        ]);
        expect(button('Add from Git…')).toBeDefined();
        expect(button('Save')).toBeUndefined();
    });

    it('opens the worktree setup dialog for a folder from its menu', async () => {
        const bounds = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...bounds, toJSON: () => bounds });
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([bounds] as unknown as DOMRectList);
        await open({}, ['/work/extra']);

        const items = await folderMenu('extra');
        await act(async () => items.find(item => item.textContent === 'Worktree settings…')!.click());
        await settle();

        const form = document.body.querySelector('form')!;
        expect(form.textContent).toContain('Worktree setup for extra');
        expect(Modal.opened).toHaveLength(2);

        type(form.querySelector<HTMLInputElement>('input[aria-label="Base branch"]')!, 'next');
        await press('Save');

        expect(root.projectById(FIXTURE_EMPTY_PROJECT_ID)?.folders[1]?.settings?.baseBranch).toBe('next');
        expect(Modal.opened).toHaveLength(1);
    });

    it('applies the name and browsed path together when the folder editor is saved', async () => {
        const bounds = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...bounds, toJSON: () => bounds });
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([bounds] as unknown as DOMRectList);
        (window as { desktop?: unknown }).desktop = { chooseDirectories: async () => ['/work/clowdy'] };
        await open();

        await act(async () => (await folderMenu('clowdy'))[0]!.click());
        await settle();
        type(document.body.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!, 'Source');
        await press('Browse…');
        expect(saved()).toEqual([EXISTING]);
        await press('Save');

        expect(root.projectById(FIXTURE_EMPTY_PROJECT_ID)?.folders[0]?.settings?.name).toBe('Source');
        expect(saved()).toEqual(['/work/clowdy']);
        expect(document.body.querySelector('button[aria-label="More actions for Source"]')).not.toBeNull();
        expect(Modal.opened).toHaveLength(1);
    });

    it('can change the path again after the path saved but the name failed', async () => {
        const bounds = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...bounds, toJSON: () => bounds });
        vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([bounds] as unknown as DOMRectList);
        const chooseDirectories = vi.fn(async () => [EXISTING]).mockResolvedValueOnce(['/work/clowdy']);
        (window as { desktop?: unknown }).desktop = { chooseDirectories };
        await open();
        const send = root.commandFor.bind(root);
        vi.spyOn(root, 'commandFor').mockImplementation((transport, command) =>
            command.type === 'project.updateFolder'
                ? Promise.reject(new Error('Device disconnected'))
                : send(transport, command)
        );
        await act(async () => (await folderMenu('clowdy'))[0]!.click());
        await settle();
        type(document.body.querySelector<HTMLInputElement>('input[aria-label="Folder name"]')!, 'Source');
        await press('Browse…');
        await press('Save');
        expect(saved()).toEqual(['/work/clowdy']);

        vi.mocked(root.commandFor).mockRestore();
        await press('Browse…');
        await press('Save');

        expect(saved()).toEqual([EXISTING]);
        expect(root.projectById(FIXTURE_EMPTY_PROJECT_ID)?.folders[0]?.settings?.name).toBe('Source');
        expect(Modal.opened).toHaveLength(1);
    });

    it('adds a typed folder as soon as it is submitted', async () => {
        await open();
        type(document.body.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!, '/work/project/');
        await press('Add folder');

        expect(saved()).toEqual([EXISTING, '/work/project']);
        expect(rows()).toEqual(saved());
        expect(Modal.opened).toHaveLength(1);
    });

    it('ignores the picker result if the dialog was dismissed before it arrived', async () => {
        let resolve!: (paths: string[]) => void;
        (window as { desktop?: unknown }).desktop = {
            chooseDirectories: () =>
                new Promise<string[]>(done => {
                    resolve = done;
                }),
        };
        await open();
        await press('Add folders…');
        await act(async () => Modal.opened.at(-1)!.cancel());
        await act(async () => resolve(['/work/late']));

        expect(saved()).toEqual([EXISTING]);
        expect(rows()).toEqual([]);
    });

    it('keeps the row until the local confirmation returns a successful removal', async () => {
        let cancel!: (value: { canceled: true }) => void;
        const confirmSpaceFolderRemoval = vi.fn(
            () =>
                new Promise<{ canceled: true }>(resolve => {
                    cancel = resolve;
                })
        );
        (window as { desktop?: unknown }).desktop = { confirmSpaceFolderRemoval };
        await open({}, ['/work/extra']);
        await act(async () => (await folderMenu('extra')).find(item => item.textContent === 'Remove…')!.click());
        await settle();

        expect(confirmSpaceFolderRemoval).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
                projectId: FIXTURE_EMPTY_PROJECT_ID,
                expectedFolders: expect.arrayContaining([expect.objectContaining({ path: '/work/extra' })]),
            })
        );
        expect(rows()).toEqual([EXISTING, '/work/extra']);
        await act(async () => cancel({ canceled: true }));
        expect(saved()).toEqual(rows());
    });

    describe('cloning from it', () => {
        const REPOSITORY = 'https://github.com/acme/booking-api.git';
        const TARGET = '/Users/dev/Clowdy/Projects/clowdy/booking-api';

        /** A clone the test ends itself. */
        const pendingClone = () => {
            let signal: AbortSignal | undefined;
            let report: ((progress: { label: string; percent?: number }) => void) | undefined;
            let settleClone: { resolve: (path: string) => void; reject: (error: unknown) => void } | undefined;
            const cloneGit = vi.fn(
                (_request: unknown, onProgress?: typeof report, abort?: AbortSignal) =>
                    new Promise<string>((resolve, reject) => {
                        signal = abort;
                        report = onProgress;
                        settleClone = { resolve, reject };
                        abort?.addEventListener('abort', () => reject(abort.reason), { once: true });
                    })
            );

            return {
                cloneGit: cloneGit as unknown as Transport['cloneGit'],
                calls: cloneGit,
                signal: () => signal,
                report: (progress: { label: string; percent?: number }) => report?.(progress),
                finish: (path: string) => settleClone!.resolve(path),
                fail: (error: unknown) => settleClone!.reject(error),
            };
        };

        /** Starts the clone of `REPOSITORY` from the dialog and leaves it running. */
        const startClone = async () => {
            await press('Add from Git…');
            type(document.body.querySelector<HTMLInputElement>('input[aria-label="Repository URL"]')!, REPOSITORY);
            await settle(450);
            await press('Clone');
        };

        beforeEach(() => {
            // A window opened over another is anchored to it and closes when its anchor is not on the page: happy-dom lays nothing out, so every element would be gone.
            const box = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };

            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => box });
            vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
        });

        it('shows clone progress and adds the completed clone while the editor stays open', async () => {
            const clone = pendingClone();
            await open({ cloneGit: clone.cloneGit });
            await startClone();

            const row = document.body.querySelector(`[data-folder-path="${TARGET}"]`)!;
            await act(async () => clone.report({ label: 'Receiving objects', percent: 42 }));
            expect(row.textContent).toContain('Receiving objects 42%');
            expect(row.querySelector('[role="status"]')).not.toBeNull();
            expect(saved()).toEqual([EXISTING]);

            await act(async () => clone.finish('/private/dev/booking-api'));
            await settle();

            expect(saved()).toEqual([EXISTING, '/private/dev/booking-api']);
            expect(rows()).toEqual(saved());
            expect(Modal.opened).toHaveLength(1);
        });

        it('takes the row of a clone away when it is cancelled', async () => {
            const clone = pendingClone();
            await open({ cloneGit: clone.cloneGit });
            await startClone();
            await act(async () => button('Cancel')!.click());
            await settle();

            expect(clone.signal()?.aborted).toBe(true);
            expect(rows()).toEqual([EXISTING]);
            expect(saved()).toEqual([EXISTING]);
        });

        it('keeps a saved folder when a clone targeting it fails', async () => {
            const clone = pendingClone();
            await open({ cloneGit: clone.cloneGit }, [], TARGET);
            await startClone();

            await act(async () => clone.fail(new Error('Clone failed')));
            await settle();

            expect(rows()).toEqual([TARGET]);
            expect(saved()).toEqual([TARGET]);
        });

        it('adds the clone when it finishes after the editor was closed', async () => {
            const clone = pendingClone();
            await open({ cloneGit: clone.cloneGit });
            await startClone();
            await act(async () => Modal.opened.at(-1)!.cancel());
            await act(async () => clone.finish(TARGET));
            await settle();

            expect(saved()).toEqual([EXISTING, TARGET]);
        });
    });

    it('toggles Hide folder from the row menu, keeps the menu open, and swaps the folder icon to EyeOff', async () => {
        await open({}, ['/work/infra']);
        const row = () => document.body.querySelector<HTMLElement>('[data-folder-path="/work/infra"]')!;
        expect(row().hasAttribute('data-folder-hidden')).toBe(false);

        const items = await folderMenu('infra');
        const hideItem = items.find(item => item.textContent === 'Hide folder')!;
        expect(hideItem).toBeDefined();

        await act(async () => {
            hideItem.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            hideItem.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            hideItem.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            hideItem.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            hideItem.click();
        });
        await settle();

        expect(root.isFolderHidden(FIXTURE_EMPTY_PROJECT_ID, root.daemons.primaryId, 'extra-0')).toBe(true);
        expect(row().getAttribute('data-folder-hidden')).toBe('true');
        expect(document.body.querySelector('[role^="menuitem"][data-key="hide"]')).not.toBeNull();
        expect(
            document.body
                .querySelector('[role^="menuitem"][data-key="hide"] [data-switch-indicator]')
                ?.getAttribute('data-selected')
        ).toBe('true');

        await act(async () => {
            const target = document.body.querySelector<HTMLElement>('[role^="menuitem"][data-key="hide"]')!;
            target.dispatchEvent(
                new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            target.dispatchEvent(
                new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
            );
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            target.click();
        });
        await settle();

        expect(root.isFolderHidden(FIXTURE_EMPTY_PROJECT_ID, root.daemons.primaryId, 'extra-0')).toBe(false);
        expect(row().hasAttribute('data-folder-hidden')).toBe(false);
    });
});
