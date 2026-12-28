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
import * as documents from '../files/openDocument';
import { openInFiles } from '../files/openInFiles';
import { openEffects } from '../openWith';
import { buttonNamed, click, closePage, draw, mountScreen, openPage, page, project, ui, wait } from './screenHarness';

import type { Artifact, CommandResult, Task, TaskReference } from '@clowdy/protocol';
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
vi.mock('../files/openDocument', async importOriginal => ({
    ...(await importOriginal<typeof import('../files/openDocument')>()),
}));
vi.mock('../files/openInFiles', async importOriginal => ({
    ...(await importOriginal<typeof import('../files/openInFiles')>()),
    openInFiles: vi.fn(async () => true),
}));

/*
 * The Outputs section of the detail panel, through the Tasks screen on the fixture daemon. CAR-26 (t-26) has the references; the rest of the panel is tested in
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
    vi.restoreAllMocks();
    document.body.querySelectorAll('[data-modal-clickout-layer]').forEach(layer => layer.remove());
});

const section = () =>
    [...page.container.querySelectorAll<HTMLElement>('aside[aria-label="Task CAR-26"] section')].find(candidate =>
        candidate.textContent?.startsWith('Outputs')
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

describe('the list', () => {
    it('has a row for each reference, in the order they were added, with its name and the folders above it, and the count in the header', async () => {
        await mount({ references: [price, booking, readme] });

        expect(section().querySelector('h6, [class*="head"]')?.textContent).toBe('Outputs3');
        expect(rows().map(row => row.textContent?.replace(/^Remove.*/, ''))).toEqual([
            'price.tssrc/booking/',
            'bookingsrc/',
            'README.md',
        ]);
        expect(buttonNamed('Add file or folder', section())).toBeUndefined();
    });

    it('draws the icon of a file and of a folder, and the whole path as the title of a row', async () => {
        await mount({ references: [price, booking] });

        const images = [...section().querySelectorAll('img')].map(image => image.getAttribute('src'));

        expect(images).toHaveLength(2);
        expect(images[0]).not.toBe(images[1]);
        expect(section().querySelector('[title="src/booking/price.ts"]')).not.toBeNull();
        expect(section().querySelector('[title="src/booking"]')).not.toBeNull();
    });

    it('is not there for a task with no outputs', async () => {
        await mount();

        expect(section()).toBeUndefined();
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
            'src/booking/price.ts',
            expect.objectContaining({ transport: expect.anything() })
        );

        await click(section().querySelector('[title="src/booking"]'));

        expect(openInFiles).toHaveBeenLastCalledWith(
            page.store,
            FIXTURE_PROJECT_ID,
            { folder: expect.objectContaining({ id: FOLDER }) },
            'src/booking',
            expect.objectContaining({ transport: expect.anything() })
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
            'src/booking/price.ts',
            expect.objectContaining({ transport: expect.anything() })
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

describe('links', () => {
    const pull: TaskReference = { kind: 'url', url: 'https://github.com/acme/app/pull/12', title: 'Fix the price' };
    const site: TaskReference = { kind: 'url', url: 'https://example.com/report' };
    const unsafe: TaskReference = { kind: 'url', url: 'javascript:alert(1)', title: 'Bad' };

    it('open in the browser, a pull request with an icon of its own, and one that is not safe does not open', async () => {
        const open = vi.spyOn(openEffects, 'openUrl').mockImplementation(() => undefined);

        await mount({ references: [pull, site, unsafe] });

        expect(rowOf('#12 Fix the price').textContent).toContain('#12 Fix the priceacme/app (github.com)');
        expect(rowOf('#12 Fix the price').querySelector('svg')?.innerHTML).not.toBe(
            rowOf('example.com/report').querySelector('svg')?.innerHTML
        );

        await click(rowOf('#12 Fix the price').querySelector('[data-reference-name]'));
        expect(open).toHaveBeenLastCalledWith('https://github.com/acme/app/pull/12');
        await click(rowOf('example.com/report').querySelector('[data-reference-name]'));
        expect(open).toHaveBeenLastCalledWith('https://example.com/report');
        await click(rowOf('Bad').querySelector('[data-reference-name]'));
        expect(open).toHaveBeenCalledTimes(2);
        expect(rowOf('Bad').querySelector('[title="This link cannot be opened"]')).not.toBeNull();
    });

    it('are removed by their button, and put back by the undo', async () => {
        await mount({ references: [price, pull] });
        await click(buttonNamed('Remove output #12 Fix the price', section()));

        expect(task().references).toEqual([price]);

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));

        expect(task().references).toEqual([price, pull]);
    });
});

describe('what the runs produced', () => {
    const artifact = (id: string, kind: Artifact['kind'], title: string, ref: Artifact['ref']): Artifact => ({
        id,
        projectId: FIXTURE_PROJECT_ID,
        taskId: 't-26',
        kind,
        title,
        ref,
        createdAt: 1,
    });

    it('lists documents and builds after the references with no Remove, and leaves the rest in Results', async () => {
        const data = withReferences([price]);
        const openDoc = vi.spyOn(documents, 'openDocument').mockResolvedValue(undefined as never);

        data.artifacts.push(
            artifact('doc', 'doc', 'Pricing notes', { path: 'decisions/pricing.md' }),
            artifact('build', 'build', 'App build', { path: 'release/app.zip' }),
            artifact('commit', 'commit', 'Add the table', { sha: 'f00dcafe' })
        );
        await mount({ data });
        await wait(250);
        await draw();

        expect(rows().map(row => row.querySelector('[data-reference-name]')?.textContent)).toEqual([
            'price.ts',
            'Pricing notes',
            'App build',
        ]);
        expect(section().querySelectorAll('button[aria-label^="Remove output"]')).toHaveLength(1);

        const results = [...page.container.querySelectorAll('aside section')].find(candidate =>
            candidate.textContent?.startsWith('Results')
        );

        expect(results?.querySelectorAll('[role="row"]')).toHaveLength(1);
        expect(results?.textContent).toContain('Add the table');

        await click(rowOf('Pricing notes').querySelector('[data-reference-name]'));
        expect(openDoc).toHaveBeenCalledWith(page.store, project(), 'decisions/pricing.md', null);
    });

    it('has no Results for a task that only has a document', async () => {
        const data = createFixtureData();

        data.artifacts.push(artifact('doc', 'doc', 'Pricing notes', { path: 'decisions/pricing.md' }));
        await mount({ data });
        await wait(250);
        await draw();

        expect(rows()).toHaveLength(1);
        expect(
            [...page.container.querySelectorAll('aside section')].some(item => item.textContent?.startsWith('Results'))
        ).toBe(false);
    });
});

describe('removing a reference', () => {
    it('sends the list without it, and the row goes', async () => {
        await mount({ references: [price, booking, readme] });
        await click(buttonNamed('Remove output booking', section()));

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-26', references: [price, readme] }]);
        expect(task().references).toEqual([price, readme]);
        expect(rows().map(row => row.querySelector('[data-reference-name]')?.textContent)).toEqual([
            'price.ts',
            'README.md',
        ]);
        expect(undoStack.entries.map(entry => entry.label)).toEqual(['Outputs of CAR-26 changed']);
    });

    it('sends [] for the last one, and the section goes', async () => {
        await mount({ references: [readme] });
        await click(buttonNamed('Remove output README.md', section()));

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-26', references: [] }]);
        expect(task().references).toBeUndefined();
        expect(section()).toBeUndefined();
    });

    it('is taken back by the undo, which sends the list as it was', async () => {
        await mount({ references: [price, booking, readme] });
        await click(buttonNamed('Remove output booking', section()));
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
