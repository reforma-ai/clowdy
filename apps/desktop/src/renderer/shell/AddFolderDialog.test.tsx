// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../daemon/fixtureTransport';
import { overrideTransport } from '../daemon/testing';
import { openAddFolderDialog } from './AddFolderDialog';

import type { Transport } from '../daemon/transport';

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
const open = async (onAdd: (paths: string[]) => void, overrides: Partial<Transport> = {}) => {
    act(() => openAddFolderDialog(overrideTransport(new FixtureTransport(), overrides), onAdd));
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

describe('Add to space', () => {
    it('opens with an empty list, a way to fill it and nothing to send yet', async () => {
        await open(vi.fn());

        expect(document.body.querySelector('h3, [class*="heading"]')?.textContent).toBe('Add to space');
        expect(document.body.querySelector('input[aria-label="Name"]')).toBeNull();
        expect(rows()).toEqual([]);
        expect(document.body.textContent).toContain('Choose folders or clone a repository');
        expect(button('Clone repository…')).toBeDefined();
        expect(button('Add to space').disabled).toBe(true);
    });

    it('lets a browser type a path, keeps it in the list and sends it with the button', async () => {
        const onAdd = vi.fn();
        await open(onAdd);
        type(document.body.querySelector<HTMLInputElement>('input[aria-label="Folder path"]')!, '/work/project/');
        await press('Add folder');

        expect(rows()).toEqual(['/work/project']);
        expect(onAdd).not.toHaveBeenCalled();
        expect(document.body.textContent).not.toContain('Main');

        await press('Add to space');

        expect(onAdd).toHaveBeenCalledExactlyOnceWith(['/work/project']);
        expect(Modal.opened).toHaveLength(0);
    });

    it('collects the folders of several picks, once each, and sends the list together', async () => {
        const choose = vi
            .fn()
            .mockResolvedValueOnce(['/work/a', '/work/b'])
            .mockResolvedValueOnce(['/work/b', '/work/c']);
        (window as { desktop?: unknown }).desktop = { chooseDirectories: choose };
        const onAdd = vi.fn();
        await open(onAdd);
        await press('Add folders…');
        await press('Add folders…');

        expect(rows()).toEqual(['/work/a', '/work/b', '/work/c']);

        await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="Remove b"]')!.click());
        await settle();
        await press('Add to space');

        expect(onAdd).toHaveBeenCalledExactlyOnceWith(['/work/a', '/work/c']);
        expect(Modal.opened).toHaveLength(0);
    });

    it('keeps the dialog usable when the picker is cancelled or fails', async () => {
        const choose = vi.fn().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('unavailable'));
        (window as { desktop?: unknown }).desktop = { chooseDirectories: choose };
        const onAdd = vi.fn();
        await open(onAdd);
        await press('Add folders…');
        await press('Add folders…');

        expect(choose).toHaveBeenCalledTimes(2);
        expect(rows()).toEqual([]);
        expect(onAdd).not.toHaveBeenCalled();
        expect(button('Add to space').disabled).toBe(true);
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
        const onAdd = vi.fn();
        await open(onAdd);
        await press('Add folders…');
        await act(async () => Modal.opened.at(-1)!.cancel());
        await act(async () => resolve(['/work/late']));

        expect(onAdd).not.toHaveBeenCalled();
        expect(rows()).toEqual([]);
    });

    describe('cloning from it', () => {
        const REPOSITORY = 'https://github.com/acme/booking-api.git';

        /** A clone the test ends itself. */
        const pendingClone = () => {
            let done!: (path: string) => void;
            const cloneGit = vi.fn(
                () =>
                    new Promise<string>(resolve => {
                        done = resolve;
                    })
            );

            return { cloneGit: cloneGit as unknown as Transport['cloneGit'], finish: (path: string) => done(path) };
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

        it('keeps the dialog open under the clone form, and puts the folder the clone made in the list', async () => {
            const clone = pendingClone();
            const onAdd = vi.fn();
            await open(onAdd, { cloneGit: clone.cloneGit });
            await startClone();

            expect(clone.cloneGit).toHaveBeenCalledOnce();
            expect(document.body.querySelector('input[aria-label="Repository address"]')).toBeNull();
            expect(button('Add to space')).toBeDefined();

            await act(async () => clone.finish('/Users/dev/code/booking-api'));
            await settle();

            expect(rows()).toEqual(['/Users/dev/code/booking-api']);
            expect(onAdd).not.toHaveBeenCalled();
        });

        it('sends the folder to the space itself when the clone ends after the dialog is gone', async () => {
            const clone = pendingClone();
            const onAdd = vi.fn();
            await open(onAdd, { cloneGit: clone.cloneGit });
            await startClone();
            await act(async () => Modal.opened.at(-1)!.cancel());
            await act(async () => clone.finish('/Users/dev/code/booking-api'));
            await settle();

            expect(onAdd).toHaveBeenCalledExactlyOnceWith(['/Users/dev/code/booking-api']);
        });
    });
});
