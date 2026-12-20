// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_API_FOLDER,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
    withFixtureWorktrees,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { undoStack } from '../../hotkeys/undo';
import { openInFiles } from '../files/openInFiles';
import { buttonNamed, click, closePage, draw, mountScreen, openPage, page, project, ui, wait } from './screenHarness';

import type { CommandResult, Task, TaskReference } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';

// `Modal` cannot load under the desktop's Vitest (decorators), and neither dialog is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./CreateTaskDialog', () => ({ openCreateTask: vi.fn() }));

const toasts = vi.hoisted(() => ({ error: vi.fn() }));

vi.mock('@clowdy/components/Toast', async importOriginal => {
    const original = await importOriginal<typeof import('@clowdy/components/Toast')>();

    return { ...original, toast: Object.assign(Object.create(original.toast), { error: toasts.error }) };
});

// What opens in the side panel is `openInFiles`' own, tested with the file manager; here it is what the press asks of it.
vi.mock('../files/openInFiles', async importOriginal => ({
    ...(await importOriginal<typeof import('../files/openInFiles')>()),
    openInFiles: vi.fn(async () => true),
}));

/*
 * The References section of the detail panel, through the Tasks screen on the fixture daemon. CAR-26 (t-26) has the references; the rest of the panel is tested in
 * `DetailPanel.test.tsx`. What the panel sends is read from the commands the daemon was asked.
 */

const FOLDER = 'fld_car_rental';
const price: TaskReference = { folderId: FOLDER, path: 'src/booking/price.ts' };
const booking: TaskReference = { folderId: FOLDER, path: 'src/booking/' };
const readme: TaskReference = { folderId: FOLDER, path: 'README.md' };

let sent: CommandInput[];

const daemon = (base: FixtureTransport) =>
    overrideTransport(base, {
        command: async input => {
            sent.push(input);

            return base.command(input) as Promise<CommandResult>;
        },
    });

/** The demo data with the references of CAR-26 as the test says: a daemon would refuse a folder that is gone, so a task that points at one is set up in the data. */
function withReferences(references: TaskReference[], data = createFixtureData()) {
    const task = data.tasks.find(candidate => candidate.id === 't-26') as Task;

    if (references.length > 0) task.references = references;

    return data;
}

beforeEach(() => {
    sent = [];
    toasts.error.mockClear();
    vi.mocked(openInFiles).mockClear();
    openPage();
});

afterEach(() => {
    closePage();
    document.body.querySelectorAll('[data-modal-clickout-layer]').forEach(layer => layer.remove());
});

const section = () =>
    [...page.container.querySelectorAll<HTMLElement>('aside[aria-label="Task CAR-26"] section')].find(candidate =>
        candidate.textContent?.startsWith('References')
    )!;
const updates = () => sent.filter(input => input.type === 'task.update');
const task = () => project().tasks.get('t-26')!;

/** The rows of the section: its buttons that open a path, and the dimmed ones that cannot. */
const rows = () => [...section().querySelectorAll<HTMLElement>('[role="row"]')];
const rowOf = (name: string) => rows().find(row => row.querySelector('[data-reference-name]')?.textContent === name)!;

async function mount({
    references = [],
    data = withReferences(references),
}: {
    references?: TaskReference[];
    data?: ReturnType<typeof createFixtureData>;
} = {}) {
    await mountScreen({ data, prepare: window => window.openTask('t-26'), transport: daemon });
}

/** What the picker lists, by the text of each row. */
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
const labels = () => options().map(option => option.textContent);

async function openPicker() {
    await click(buttonNamed('Add file or folder', section()));
    await wait(100);
}

/** Types into the picker's search field the way a person does, and waits for the files to be found. */
async function typeInPicker(text: string) {
    const field = document.querySelector<HTMLInputElement>('[data-picker-popover] input')!;

    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await wait(400);
}

async function pick(id: string) {
    const row = options().find(option => option.getAttribute('data-key') === id);

    if (!row) throw new Error(`No row for ${id}: ${labels().join(' | ')}`);

    await act(async () => row.click());
    await draw();
}

describe('the list', () => {
    it('has a row for each reference, in the order they were added, with its name and the folders above it, and the count in the header', async () => {
        await mount({ references: [price, booking, readme] });

        expect(section().querySelector('h6, [class*="head"]')?.textContent).toBe('References3');
        expect(rows().map(row => row.textContent?.replace(/^Remove.*/, ''))).toEqual([
            'price.tssrc/booking/',
            'bookingsrc/',
            'README.md',
        ]);
        expect(section().textContent).not.toContain('No files or documents linked yet');
    });

    it('draws the icon of a file and of a folder, and the whole path as the title of a row', async () => {
        await mount({ references: [price, booking] });

        const images = [...section().querySelectorAll('img')].map(image => image.getAttribute('src'));

        expect(images).toHaveLength(2);
        expect(images[0]).not.toBe(images[1]);
        expect(section().querySelector('[title="src/booking/price.ts"]')).not.toBeNull();
        expect(section().querySelector('[title="src/booking"]')).not.toBeNull();
    });

    it('offers only Add for a task with no references, with no count and no empty line', async () => {
        await mount();

        expect(section().textContent).not.toContain('No files or documents linked yet');
        expect(section().textContent?.startsWith('References')).toBe(true);
        expect(section().textContent).not.toMatch(/References\d/);
        expect(rows()).toEqual([]);
        expect(buttonNamed('Add file or folder', section())).toBeDefined();
    });

    it('names the folder of a path in a space that has several, and is dimmed and cannot be opened for a folder the space no longer has', async () => {
        const data = withReferences(
            [
                price,
                { folderId: FIXTURE_API_FOLDER.id, path: 'src/server.ts' },
                { folderId: 'fld_gone', path: 'a/b.ts' },
            ],
            withFixtureWorktrees(withFixtureWorkspace(createFixtureData()))
        );

        await mount({ data });

        expect(rows().map(row => row.textContent?.replace(/^Remove.*/, ''))).toEqual([
            'price.tscar-rental/src/booking/',
            'server.tscar-rental-api/src/',
            'b.tsa/',
        ]);

        const gone = rowOf('b.ts');

        expect(gone.querySelector('button')?.className ?? '').not.toContain('open');
        expect(gone.querySelector('[title="Its folder is no longer in the space"]')).not.toBeNull();
        expect(gone.querySelector('[title="a/b.ts"]')).toBeNull();

        await click(gone.querySelector('[title="Its folder is no longer in the space"]'));

        expect(openInFiles).not.toHaveBeenCalled();
    });
});

describe('opening a reference', () => {
    it('asks for the path inside the folder of the place the window is on, a folder without its trailing slash', async () => {
        await mount({ references: [price, booking] });

        await click(section().querySelector('[title="src/booking/price.ts"]'));

        expect(openInFiles).toHaveBeenLastCalledWith(
            page.store,
            FIXTURE_PROJECT_ID,
            { folder: expect.objectContaining({ id: FOLDER }) },
            'src/booking/price.ts'
        );

        await click(section().querySelector('[title="src/booking"]'));

        expect(openInFiles).toHaveBeenLastCalledWith(
            page.store,
            FIXTURE_PROJECT_ID,
            { folder: expect.objectContaining({ id: FOLDER }) },
            'src/booking'
        );
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('asks for the same path in the worktree when the open chat works in one', async () => {
        await mount({ data: withReferences([price], withFixtureWorkspace(createFixtureData())) });
        await act(async () => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await draw();
        await click(section().querySelector('[title="src/booking/price.ts"]'));

        expect(openInFiles).toHaveBeenLastCalledWith(
            page.store,
            FIXTURE_PROJECT_ID,
            { folder: expect.objectContaining({ id: FOLDER }), workspace: expect.objectContaining({ ready: true }) },
            'src/booking/price.ts'
        );
    });

    it('says a file of another folder of the space is not here, and asks for nothing', async () => {
        await mount({
            data: withReferences(
                [{ folderId: FIXTURE_API_FOLDER.id, path: 'src/server.ts' }],
                withFixtureWorktrees(withFixtureWorkspace(createFixtureData()))
            ),
        });
        await click(section().querySelector('[title="car-rental-api/src/server.ts"]'));

        expect(toasts.error).toHaveBeenCalledWith({ message: 'That file is in another folder of the space' });
        expect(openInFiles).not.toHaveBeenCalled();
    });

    it('says the path is not on the disk when the side panel cannot open it', async () => {
        vi.mocked(openInFiles).mockResolvedValueOnce(false);
        await mount({ references: [price] });
        await click(section().querySelector('[title="src/booking/price.ts"]'));

        expect(toasts.error).toHaveBeenCalledWith({ message: 'That file is not on the disk' });
    });
});

describe('removing a reference', () => {
    it('sends the list without it, and the row goes', async () => {
        await mount({ references: [price, booking, readme] });
        await click(buttonNamed('Remove reference booking', section()));

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-26', references: [price, readme] }]);
        expect(task().references).toEqual([price, readme]);
        expect(rows().map(row => row.querySelector('[data-reference-name]')?.textContent)).toEqual([
            'price.ts',
            'README.md',
        ]);
        expect(undoStack.entries.map(entry => entry.label)).toEqual(['References of CAR-26 changed']);
    });

    it('sends [] for the last one, and the section keeps only Add', async () => {
        await mount({ references: [readme] });
        await click(buttonNamed('Remove reference README.md', section()));

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-26', references: [] }]);
        expect(task().references).toBeUndefined();
        expect(rows()).toEqual([]);
        expect(buttonNamed('Add file or folder', section())).toBeDefined();
    });

    it('is taken back by the undo, which sends the list as it was', async () => {
        await mount({ references: [price, booking, readme] });
        await click(buttonNamed('Remove reference booking', section()));
        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));
        await draw();

        expect(updates().at(-1)).toEqual({ type: 'task.update', taskId: 't-26', references: [price, booking, readme] });
        expect(task().references).toEqual([price, booking, readme]);
        expect(rows().map(row => row.querySelector('[data-reference-name]')?.textContent)).toEqual([
            'price.ts',
            'booking',
            'README.md',
        ]);
    });
});

describe('adding a reference', () => {
    it('finds files and the folders above them by what is typed, and lists nothing before that', async () => {
        await mount();
        await openPicker();

        expect(labels()).toEqual([]);
        expect(document.body.textContent).toContain('Type a name to find a file or folder');

        await typeInPicker('booking');

        expect(options().map(option => option.getAttribute('data-key'))).toEqual([
            'src/booking/',
            // The palette's order: the names that start with the word first, then the shorter paths.
            'src/booking/BookingForm.tsx',
            'src/booking/price.ts',
            'src/booking/index.tsx',
            'src/booking/price.test.ts',
        ]);
        expect(labels()[0]).toContain('booking  src');
    });

    it('sends the list with a file at its end, the path inside the folder of the place, and an undo that takes it off', async () => {
        await mount({ references: [readme] });
        await openPicker();
        await typeInPicker('price.ts');
        await pick('src/booking/price.ts');
        await wait(0);
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-26', references: [readme, price] }]);
        expect(task().references).toEqual([readme, price]);
        expect(rows().map(row => row.querySelector('[data-reference-name]')?.textContent)).toEqual([
            'README.md',
            'price.ts',
        ]);
        expect(document.querySelector('[data-picker-popover]')).toBeNull();

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));

        expect(updates().at(-1)).toEqual({ type: 'task.update', taskId: 't-26', references: [readme] });
    });

    it('adds a folder with a slash at the end of its path', async () => {
        await mount();
        await openPicker();
        await typeInPicker('booking');
        await pick('src/booking/');
        await wait(0);
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-26', references: [booking] }]);
        expect(rowOf('booking')).toBeDefined();
    });

    it('keeps the folder of the place: a pick in a chat that works in a worktree is the path in the folder, which the worktree shares', async () => {
        await mount({ data: withFixtureWorkspace(createFixtureData()) });
        await act(async () => ui().openChat(FIXTURE_WORKSPACE_CHAT_ID));
        await draw();
        await openPicker();
        await typeInPicker('weekend');

        expect(options().map(option => option.getAttribute('data-key'))).toEqual(['src/booking/weekend.ts']);

        await pick('src/booking/weekend.ts');
        await wait(0);

        expect(updates()).toEqual([
            { type: 'task.update', taskId: 't-26', references: [{ folderId: FOLDER, path: 'src/booking/weekend.ts' }] },
        ]);
    });

    it('lists what the task has already off and marked, and sends nothing for a press on it', async () => {
        await mount({ references: [price] });
        await openPicker();
        await typeInPicker('price');

        const row = options().find(option => option.getAttribute('data-key') === 'src/booking/price.ts')!;

        expect(row.textContent).toContain('Added');
        expect(row.getAttribute('aria-disabled')).toBe('true');
        expect(
            options()
                .find(option => option.getAttribute('data-key') === 'src/booking/price.test.ts')
                ?.getAttribute('aria-disabled')
        ).not.toBe('true');

        await act(async () => row.click());
        await draw();

        expect(updates()).toEqual([]);
        expect(task().references).toEqual([price]);
    });

    it('says when nothing matches', async () => {
        await mount();
        await openPicker();
        await typeInPicker('zzzzzz');

        expect(options()).toEqual([]);
        expect(document.body.textContent).toContain('No matching files or folders');
    });

    it('has the button off, with the reason, for a task that holds as many as a task may', async () => {
        const many = Array.from({ length: 50 }, (_, index) => ({ folderId: FOLDER, path: `docs/file-${index}.md` }));

        await mount({ references: many });

        expect(section().querySelector('button[disabled]')?.textContent).toBe('Add file or folder');
        expect(section().querySelector('[role="button"][aria-disabled="true"]')).not.toBeNull();
    });
});
