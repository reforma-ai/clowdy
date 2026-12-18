// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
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
const rows = () =>
    [...document.body.querySelectorAll('[data-folder-path]')].map(row => row.getAttribute('data-folder-path'));
const type = (field: HTMLInputElement, value: string) =>
    act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
const EXISTING = '/Users/dev/clowdy';
const open = async (
    onSave: (paths: readonly string[], trash: boolean) => Promise<void>,
    overrides: Partial<Transport> = {},
    path = EXISTING
) => {
    const project = createFixtureData().projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)!;
    project.folders[0].path = path;
    const transport = overrideTransport(new FixtureTransport(), overrides);
    act(() => openSpaceFoldersDialog({ project, transport, onSave }));
    await settle();
};

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    vi.restoreAllMocks();
    delete (window as { desktop?: unknown }).desktop;
    document.body.innerHTML = '';
});

describe('Space folders', () => {
    it('opens with the saved folder and no changes to save', async () => {
        await open(vi.fn());

        expect(document.body.querySelector('h3, [class*="heading"]')?.textContent).toBe('Edit folders');
        expect(document.body.querySelector('input[aria-label="Name"]')).toBeNull();
        expect(rows()).toEqual([EXISTING]);
        expect(button('Clone repository…')).toBeDefined();
        expect(button('Save').disabled).toBe(true);
    });

    it('lets a browser type a path, keeps it in the list and sends it with the button', async () => {
        const onSave = vi.fn();
        await open(onSave);
        type(document.body.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!, '/work/project/');
        await press('Add folder');

        expect(rows()).toEqual([EXISTING, '/work/project']);
        expect(onSave).not.toHaveBeenCalled();
        expect(document.body.textContent).toContain('Main');

        await press('Save');

        expect(onSave).toHaveBeenCalledExactlyOnceWith([EXISTING, '/work/project'], false);
        expect(Modal.opened).toHaveLength(0);
    });

    it('collects the folders of several picks, once each, and sends the list together', async () => {
        const choose = vi
            .fn()
            .mockResolvedValueOnce(['/work/a', '/work/b'])
            .mockResolvedValueOnce(['/work/b', '/work/c']);
        (window as { desktop?: unknown }).desktop = { chooseDirectories: choose };
        const onSave = vi.fn();
        await open(onSave);
        await press('Add folders…');
        await press('Add folders…');

        expect(rows()).toEqual([EXISTING, '/work/a', '/work/b', '/work/c']);

        await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="Remove b"]')!.click());
        await settle();
        await press('Save');

        expect(onSave).toHaveBeenCalledExactlyOnceWith([EXISTING, '/work/a', '/work/c'], false);
        expect(Modal.opened).toHaveLength(0);
    });

    it('keeps the dialog usable when the picker is cancelled or fails', async () => {
        const choose = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('unavailable'));
        (window as { desktop?: unknown }).desktop = { chooseDirectories: choose };
        const onSave = vi.fn();
        await open(onSave);
        await press('Add folders…');
        await press('Add folders…');

        expect(choose).toHaveBeenCalledTimes(2);
        expect(rows()).toEqual([EXISTING]);
        expect(onSave).not.toHaveBeenCalled();
        expect(button('Save').disabled).toBe(true);
        expect(button('Add folders…').disabled).toBe(false);
    });

    it('ignores the picker result if the dialog was dismissed before it arrived', async () => {
        let resolve!: (paths: string[]) => void;
        const choose = vi.fn(
            () =>
                new Promise<string[]>(done => {
                    resolve = done;
                })
        );
        (window as { desktop?: unknown }).desktop = { chooseDirectories: choose };
        const onSave = vi.fn();
        await open(onSave);
        await press('Add folders…');
        await act(async () => Modal.opened.at(-1)!.cancel());
        await act(async () => resolve(['/work/late']));

        expect(onSave).not.toHaveBeenCalled();
        expect(rows()).toEqual([]);
    });

    it('keeps the folder draft when the local removal confirmation is cancelled', async () => {
        (window as { desktop?: unknown }).desktop = { trashSpaceFolders: vi.fn() };
        const onSave = vi.fn(async () => false);
        const project = createFixtureData().projects.find(project => project.id === FIXTURE_EMPTY_PROJECT_ID)!;
        project.folders.push({ id: 'extra', path: '/work/extra' });
        act(() => openSpaceFoldersDialog({ project, transport: new FixtureTransport(), onSave }));
        await settle();
        await act(async () =>
            document.body.querySelector<HTMLButtonElement>('button[aria-label="Remove extra"]')!.click()
        );
        await press('Save');

        expect(onSave).toHaveBeenCalledExactlyOnceWith([EXISTING], true);
        expect(rows()).toEqual([EXISTING]);
        expect(button('Save').disabled).toBe(false);
    });

    describe('cloning from it', () => {
        const REPOSITORY = 'https://github.com/acme/booking-api.git';
        const TARGET = '/Users/dev/Clowdy/Projects/booking-api';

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
            await press('Clone repository…');
            type(document.body.querySelector<HTMLInputElement>('input[aria-label="Repository address"]')!, REPOSITORY);
            await settle(450);
            await press('Clone');
        };

        beforeEach(() => {
            // A window opened over another is anchored to it and closes when its anchor is not on the page: happy-dom lays nothing out, so every element would be gone.
            const box = { x: 0, y: 0, top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400 };

            vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...box, toJSON: () => box });
            vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([box] as unknown as DOMRectList);
        });

        it('lists the folder at once, says how far the clone has got, and keeps the dialog open', async () => {
            const clone = pendingClone();
            await open(vi.fn(), { cloneGit: clone.cloneGit });
            await startClone();

            expect(clone.calls).toHaveBeenCalledOnce();
            expect(document.body.querySelector('input[aria-label="Repository address"]')).toBeNull();
            expect(rows()).toEqual([EXISTING, TARGET]);
            const row = document.body.querySelector(`[data-folder-path="${TARGET}"]`)!;
            expect(row.querySelector('[role="status"]')).not.toBeNull();
            expect(row.textContent).toContain('Starting the clone');
            expect(button('Save').disabled).toBe(true);

            await act(async () => clone.report({ label: 'Receiving objects', percent: 42 }));

            expect(document.body.textContent).toContain('Receiving objects 42%');
        });

        it('turns the row into the folder the clone made', async () => {
            const clone = pendingClone();
            const onSave = vi.fn();
            await open(onSave, { cloneGit: clone.cloneGit });
            await startClone();
            await act(async () => clone.finish('/private/Users/dev/code/booking-api'));
            await settle();

            expect(rows()).toEqual([EXISTING, '/private/Users/dev/code/booking-api']);
            expect(document.body.textContent).not.toContain('Starting the clone');
            expect(onSave).not.toHaveBeenCalled();

            await press('Save');

            expect(onSave).toHaveBeenCalledExactlyOnceWith([EXISTING, '/private/Users/dev/code/booking-api'], false);
        });

        it('cancels the clone when its row is removed, and a failed clone takes its row away', async () => {
            const clone = pendingClone();
            await open(vi.fn(), { cloneGit: clone.cloneGit });
            await startClone();
            await act(async () =>
                document.body.querySelector<HTMLButtonElement>('button[aria-label="Remove booking-api"]')!.click()
            );
            await settle();

            expect(clone.signal()?.aborted).toBe(true);
            expect(rows()).toEqual([EXISTING]);

            await startClone();
            await act(async () => clone.fail(new Error('Repository not found')));
            await settle();

            expect(rows()).toEqual([EXISTING]);
        });

        it('keeps a saved folder when a clone targeting it fails', async () => {
            const clone = pendingClone();
            const onSave = vi.fn();
            await open(onSave, { cloneGit: clone.cloneGit }, TARGET);
            await startClone();

            await act(async () => clone.fail(new Error('Clone failed')));
            await settle();

            expect(rows()).toEqual([TARGET]);
            expect(button('Save').disabled).toBe(true);
            expect(onSave).not.toHaveBeenCalled();
        });

        it('keeps the row of a new clone when the clone it replaced ends late', async () => {
            const calls: Array<{ resolve: (path: string) => void; reject: (error: unknown) => void }> = [];
            const cloneGit = vi.fn(
                () =>
                    new Promise<string>((resolve, reject) => {
                        calls.push({ resolve, reject });
                    })
            ) as unknown as Transport['cloneGit'];
            const onSave = vi.fn();
            await open(onSave, { cloneGit });
            await startClone();
            await act(async () =>
                document.body.querySelector<HTMLButtonElement>('button[aria-label="Remove booking-api"]')!.click()
            );
            await startClone();

            expect(calls).toHaveLength(2);
            expect(rows()).toEqual([EXISTING, TARGET]);

            // The daemon is slow to clean up after the first one: it ends once the second has taken its place.
            await act(async () => calls[0]!.reject(new DOMException('Aborted', 'AbortError')));
            await settle();

            expect(rows()).toEqual([EXISTING, TARGET]);
            expect(document.body.textContent).toContain('Starting the clone');

            await act(async () => calls[1]!.resolve(TARGET));
            await settle();
            await press('Save');

            expect(onSave).toHaveBeenCalledExactlyOnceWith([EXISTING, TARGET], false);
        });

        it('saves picked and cloned folders together once the clone finishes', async () => {
            const clone = pendingClone();
            const onSave = vi.fn();
            (window as { desktop?: unknown }).desktop = { chooseDirectories: async () => ['/work/ready'] };
            await open(onSave, { cloneGit: clone.cloneGit });
            await press('Add folders…');
            await startClone();

            expect(rows()).toEqual([EXISTING, '/work/ready', TARGET]);
            expect(button('Save').disabled).toBe(true);
            expect(onSave).not.toHaveBeenCalled();

            await act(async () => clone.finish(TARGET));
            await settle();
            await press('Save');

            expect(onSave).toHaveBeenCalledExactlyOnceWith([EXISTING, '/work/ready', TARGET], false);
        });

        it('does not attach a clone that completes after the editor is closed', async () => {
            const clone = pendingClone();
            const onSave = vi.fn();
            await open(onSave, { cloneGit: clone.cloneGit });
            await startClone();
            await act(async () => Modal.opened.at(-1)!.cancel());
            await act(async () => clone.finish(TARGET));
            await settle();

            expect(onSave).not.toHaveBeenCalled();
        });

        it('browses and selects an existing remote directory via Add folders on remote transports', async () => {
            const onSave = vi.fn();
            await open(onSave, { isLocal: false });

            await press('Add folders…');
            await settle();

            const list = document.body.querySelector('[aria-label="Remote folders"]')!;
            expect(list.textContent).toContain('code');

            await press('Choose this folder');
            await settle();

            expect(rows()).toEqual([EXISTING, '/Users/dev']);

            await press('Save');
            await settle();

            expect(onSave).toHaveBeenCalledExactlyOnceWith([EXISTING, '/Users/dev'], false);
        });
    });
});
