// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { LOCAL_TASK_ASSIGNEE_ID } from '@clowdy/protocol';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { undoStack } from '../../hotkeys/undo';
import { openCreateTask } from './CreateTaskDialog';
import {
    buttonNamed,
    click,
    closePage,
    draw,
    menuItemNamed,
    mountScreen,
    openPage,
    page,
    pillOf,
    press,
    project,
    ui,
    wait,
} from './screenHarness';
import { DEPTH_LIMIT_HINT } from './taskTree';
import { REFRESH_DELAY_MS } from './useTaskComments';

import type { CommandResult, TaskComment } from '@clowdy/protocol';
import type { Editor } from '@tiptap/core';
import type { CommandInput } from '../../daemon/transport';

// `Modal` cannot load under the desktop's Vitest (decorators), and neither dialog is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./CreateTaskDialog', () => ({ openCreateTask: vi.fn() }));
// The demo project has no Cloud, so its runs are only named here. Their section has its own tests in automations.
vi.mock('../automations/TaskRuns', () => ({ TaskRuns: ({ taskId }: { taskId: string }) => `Runs about ${taskId}` }));

/*
 * The detail panel on the demo project, through the Tasks screen: the Payments tree (CAR-31 active, with CAR-32 active holding CAR-33 done and CAR-34 todo, CAR-35 todo with a checklist
 * of five steps and two done, CAR-36 review, CAR-37 canceled) and the roots around it. What the panel sends is read from the commands the daemon was asked.
 */

let sent: CommandInput[];
let refuse: (input: CommandInput) => string | undefined;

/** The fixture daemon, remembering what it was asked and refusing what the test says. */
const daemon = (base: FixtureTransport) =>
    overrideTransport(base, {
        command: async input => {
            sent.push(input);

            const message = refuse(input);

            return message
                ? ({ ok: false, requestId: 'r', error: { code: 'invalid', message } } satisfies CommandResult)
                : base.command(input);
        },
    });

beforeEach(() => {
    sent = [];
    refuse = () => undefined;
    openPage();
});

afterEach(() => {
    closePage();
    document.body.querySelectorAll('[data-modal-clickout-layer]').forEach(layer => layer.remove());
    vi.mocked(openCreateTask).mockClear();
    vi.restoreAllMocks();
});

const panel = (key: string) => page.container.querySelector<HTMLElement>(`aside[aria-label="Task ${key}"]`)!;

/** A section of the panel, found by its heading. */
const sectionOf = (key: string, title: string) =>
    [...panel(key).querySelectorAll<HTMLElement>('section')].find(section => section.textContent?.startsWith(title))!;

const updates = () => sent.filter(input => input.type === 'task.update');

const parentPill = (key: string) => pillOf('Parent', panel(key))!;

const task = (taskId: string) => project().tasks.get(taskId)!;

describe('work locations', () => {
    it('shows multiple places and opens only safe pull request links', async () => {
        const data = createFixtureData();
        const task = data.tasks.find(item => item.id === 't-34')!;
        const chat = data.chats.find(item => item.projectId === task.projectId)!;
        task.locations = [
            { id: 'one', taskId: task.id, chatId: chat.id, path: '/checkout', prUrl: 'https://example.com/pr/1' },
            { id: 'two', taskId: task.id, chatId: 'missing-chat', path: '/missing', prUrl: 'javascript:alert(1)' },
        ];
        await mountScreen({
            data,
            prepare: window => window.openTask(task.id),
            transport: base =>
                overrideTransport(base, {
                    getTaskDetail: async id => ({
                        ...(await base.getTaskDetail(id)),
                        locationStates: [
                            { id: 'one', path: '/checkout', branch: 'feature' },
                            { id: 'two', path: '/missing' },
                        ],
                    }),
                }),
        });
        await wait(20);
        const section = sectionOf('CAR-34', 'Work locations');
        expect(section.textContent).toContain('feature');
        expect(section.textContent).toContain('Checkout unavailable');
        expect(section.textContent).toContain('Chat unavailable');
        expect(section.querySelectorAll('a')).toHaveLength(1);
        expect(section.querySelector('a')?.getAttribute('href')).toBe('https://example.com/pr/1');
        expect(section.querySelectorAll('[role="row"]')).toHaveLength(2);
        await click(buttonNamed(chat.title, section));
        expect(ui().chatId).toBe(chat.id);
    });
});

it('shows the automation runs about the task', async () => {
    await mountScreen({ prepare: window => window.openTask('t-34') });

    expect(panel('CAR-34').textContent).toContain('Runs about t-34');
});

describe('the Parent pill', () => {
    it('names the parent by its status, key and title, and opens it from its menu', async () => {
        await mountScreen({ prepare: window => window.openTask('t-34'), transport: daemon });

        const pill = parentPill('CAR-34');
        const titleEl = panel('CAR-34').querySelector('[aria-label="Title"]')!;

        expect(pill.textContent).toBe('CAR-32 Card checkout');
        expect(pill.hasAttribute('data-empty')).toBe(false);
        expect(pill.hasAttribute('data-borderless')).toBe(true);
        expect(pill.compareDocumentPosition(titleEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        await click(pill);
        await wait(50);

        expect(menuItemNamed('Change parent')).toBeDefined();
        expect(menuItemNamed('Remove parent')).toBeDefined();

        await click(menuItemNamed('Open CAR-32'));

        expect(ui().taskId).toBe('t-32');
        expect(panel('CAR-32')).not.toBeNull();
    });

    it('says "Parent" quietly for a root, and opens the picker without a menu', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });

        const pill = parentPill('CAR-28');
        const titleEl = panel('CAR-28').querySelector('[aria-label="Title"]')!;

        expect(pill.textContent).toBe('Parent');
        expect(pill.getAttribute('aria-label')).toBe('Parent, None');
        expect(pill.hasAttribute('data-empty')).toBe(true);
        expect(pill.hasAttribute('data-borderless')).toBe(true);
        expect(pill.compareDocumentPosition(titleEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

        await openPicker('CAR-28', 'Set parent');

        expect(menuItemNamed('Remove parent')).toBeUndefined();
        expect(labels()[0]).toBe('No parent');

        await closePicker();
    });

    it('takes the task out of its parent from the menu, and the undo moves it back', async () => {
        await mountScreen({ prepare: window => window.openTask('t-34'), transport: daemon });
        await click(parentPill('CAR-34'));
        await wait(50);
        await click(menuItemNamed('Remove parent'));
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-34', parentId: null }]);
        expect(task('t-34').parentId).toBeUndefined();
        expect(parentPill('CAR-34').textContent).toBe('Parent');

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));

        expect(task('t-34').parentId).toBe('t-32');
    });
});

/** What a picker lists, by the label of each row; the empty-state row has no key. */
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
const labels = () => options().map(option => option.textContent);

/**
 * Opens the parent picker, and waits for it to place itself (it takes a frame, and focus goes to its field after 50 ms): a root's pill opens it, a pill with a parent opens a menu
 * whose "Change parent" does.
 */
async function openPicker(key: string, name: 'Set parent' | 'Change parent') {
    await click(parentPill(key));

    if (name === 'Change parent') {
        await wait(50);
        await click(menuItemNamed('Change parent'));
    }

    await wait(100);
}

/** Picks a row of the open picker by its text, as a press does. */
async function pick(text: string) {
    const row = options().find(option => option.textContent?.includes(text));

    if (!row) throw new Error(`No row says ${text}: ${labels().join(' | ')}`);

    await act(async () => row.click());
    await draw();
}

const closePicker = () =>
    act(
        async () =>
            void document
                .querySelector('input[type="text"]')
                ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    );

describe('assignees', () => {
    it('assigns a local task to Me and clears it through the same picker', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        const pill = () => pillOf('Assignees', panel('CAR-28'))!;
        expect(pill().getAttribute('aria-label')).toBe('Assignees, Unassigned');
        expect(pill().textContent).toBe('Assignees');
        await click(pill());
        await wait(100);
        await pick('Me');
        expect(updates().at(-1)).toMatchObject({ assignees: [{ kind: 'user', id: LOCAL_TASK_ASSIGNEE_ID }] });
        expect(task('t-28').assignees).toMatchObject([{ id: LOCAL_TASK_ASSIGNEE_ID }]);
        expect(pill().getAttribute('aria-label')).toBe('Assignees, Me');
        // The list stays open for the next one.
        await pick('Unassigned');
        expect(updates().at(-1)).toMatchObject({ assignees: [] });
        expect(task('t-28').assignees).toBeUndefined();
    });
});

describe('the Status pill', () => {
    it('shows the status, changes it from the list, and the undo puts it back', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });

        const pill = () => pillOf('Status', panel('CAR-28'))!;
        const done = project().statuses.find(status => status.category === 'done')!;

        expect(pill().getAttribute('aria-label')).toBe('Status, Backlog');

        await click(pill());
        await wait(100);
        await pick(done.name);

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-28', statusId: done.id }]);
        expect(pill().textContent).toBe(done.name);

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));

        expect(task('t-28').statusId).toBe('backlog');
    });
});

describe('the Dependencies pill', () => {
    it('says "Dependencies" quietly for none, and adds one from the picker of its popover', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });

        const pill = () => pillOf('Dependencies', panel('CAR-28'))!;

        expect(pill().textContent).toBe('Dependencies');
        expect(pill().hasAttribute('data-empty')).toBe(true);

        await click(pill());
        await wait(50);
        await click(buttonNamed('Add dependency', document.body));
        await wait(100);
        await pick('CAR-24');

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-28', dependsOn: ['t-24'] }]);
        expect(pill().textContent).toBe('1 dependency');
    });

    it('counts the dependencies in the warning tone while one is open, and opens one from its row', async () => {
        await mountScreen({ prepare: window => window.openTask('t-26'), transport: daemon });

        const pill = pillOf('Dependencies', panel('CAR-26'))!;

        expect(pill.textContent).toBe('2 dependencies');
        expect(pill.getAttribute('data-color')).toBe('warning');
        expect(pill.getAttribute('aria-label')).toBe('Dependencies, 2 dependencies, 2 open');

        await click(pill);
        await wait(50);
        await click(
            [...document.querySelectorAll<HTMLElement>('[aria-label="Dependencies"] [role="row"]')].find(row =>
                row.textContent?.includes('CAR-25')
            )
        );

        expect(ui().taskId).toBe('t-25');
    });
});

describe('the Parent picker', () => {
    it('lists "No parent" first and then the tasks it may go under, never itself or a task inside it, and marks the present parent', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await openPicker('CAR-32', 'Change parent');

        const rows = labels();

        expect(rows[0]).toBe('No parent');
        // CAR-31 is the present parent; CAR-33 and CAR-34 are inside CAR-32, and a task cannot go under what it holds.
        expect(rows.some(row => row?.includes('CAR-31'))).toBe(true);
        expect(rows.some(row => row?.includes('CAR-32'))).toBe(false);
        expect(rows.some(row => row?.includes('CAR-33'))).toBe(false);
        expect(rows.some(row => row?.includes('CAR-34'))).toBe(false);
        expect(rows.some(row => row?.includes('CAR-24'))).toBe(true);
        expect(
            options()
                .filter(option => option.querySelector('[aria-label="Current"]'))
                .map(option => option.textContent)
        ).toEqual([expect.stringContaining('CAR-31')]);

        await closePicker();
    });

    it('marks "No parent" for a root', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28', 'Set parent');

        expect(
            options()
                .filter(option => option.querySelector('[aria-label="Current"]'))
                .map(option => option.textContent)
        ).toEqual(['No parent']);

        await closePicker();
    });

    it('does not offer a task that is too deep to hold another: only the last level is left out for a task with nothing inside it', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });

        // CAR-33 is level 3; five more under it make Level 8, the last level.
        let parentId = 't-33';

        for (let level = 4; level <= 8; level++) {
            const result = await page.store.command({
                type: 'task.create',
                projectId: FIXTURE_PROJECT_ID,
                title: `Level ${level}`,
                parentId,
            });

            parentId = (result as { ok: true; data: { task: { id: string } } }).data.task.id;
        }

        await draw();
        await openPicker('CAR-28', 'Set parent');

        expect(labels().some(row => row?.includes('Level 7'))).toBe(true);
        expect(labels().some(row => row?.includes('Level 8'))).toBe(false);

        await closePicker();
    });

    it('sets the parent of a root, which the daemon takes and the row shows, and the undo puts it back as a root', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28', 'Set parent');
        await pick('CAR-31');
        await wait(0);
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-28', parentId: 't-31' }]);
        expect(task('t-28').parentId).toBe('t-31');
        expect(parentPill('CAR-28').textContent).toContain('CAR-31');
        expect(undoStack.entries.map(entry => entry.label)).toEqual(['Parent of CAR-28 changed']);

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));
        await draw();

        // A root is put back by detaching it: an absent parent would have left it where it is.
        expect(updates().at(-1)).toEqual({ type: 'task.update', taskId: 't-28', parentId: null });
        expect(task('t-28').parentId).toBeUndefined();
        expect(parentPill('CAR-28').textContent).toBe('Parent');
    });

    it('changes the parent to another task, and the undo puts the first one back', async () => {
        await mountScreen({ prepare: window => window.openTask('t-34'), transport: daemon });
        await openPicker('CAR-34', 'Change parent');
        await pick('CAR-35');
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-34', parentId: 't-35' }]);
        expect(task('t-34').parentId).toBe('t-35');
        expect(parentPill('CAR-34').textContent).toContain('Refund flow');

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));

        expect(updates().at(-1)).toEqual({ type: 'task.update', taskId: 't-34', parentId: 't-32' });
        expect(task('t-34').parentId).toBe('t-32');
    });

    it('detaches a task with "No parent", and the undo moves it back under its parent', async () => {
        await mountScreen({ prepare: window => window.openTask('t-34'), transport: daemon });
        await openPicker('CAR-34', 'Change parent');
        await pick('No parent');
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-34', parentId: null }]);
        expect(task('t-34').parentId).toBeUndefined();
        expect(parentPill('CAR-34').textContent).toBe('Parent');

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));

        expect(updates().at(-1)).toEqual({ type: 'task.update', taskId: 't-34', parentId: 't-32' });
        expect(task('t-34').parentId).toBe('t-32');
    });

    it('sends nothing for the parent the task has already, or for "No parent" on a root', async () => {
        await mountScreen({ prepare: window => window.openTask('t-34'), transport: daemon });
        await openPicker('CAR-34', 'Change parent');
        await pick('CAR-32');

        expect(updates()).toEqual([]);

        await act(async () => root().ui.forProject(FIXTURE_PROJECT_ID).openTask('t-28'));
        await draw();
        await openPicker('CAR-28', 'Set parent');
        await pick('No parent');

        expect(updates()).toEqual([]);
        expect(undoStack.entries).toEqual([]);
    });

    it("shows the daemon's refusal as a toast, changes nothing and records nothing to undo", async () => {
        const error = vi.spyOn(toast, 'error');

        refuse = input =>
            input.type === 'task.update' && input.parentId === 't-31'
                ? 'CAR-31 is archived, restore it first'
                : undefined;
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28', 'Set parent');
        await pick('CAR-31');

        expect(error).toHaveBeenCalledWith({ message: 'CAR-31 is archived, restore it first' });
        expect(task('t-28').parentId).toBeUndefined();
        expect(parentPill('CAR-28').textContent).toBe('Parent');
        expect(undoStack.entries).toEqual([]);
    });

    it('has no picker to open for the only task of a project, which has nothing to go under', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });

        const tasks = [...project().tasks.keys()].filter(id => id !== 't-28');

        for (const id of tasks) await page.store.command({ type: 'task.delete', taskId: id });

        await draw();

        expect(project().tasks.size).toBe(1);
        expect(parentPill('CAR-28').querySelector('button') ?? parentPill('CAR-28')).toHaveProperty('disabled', true);
    });
});

const root = () => page.store;

describe('the Sub-tasks section', () => {
    const rowsOf = (key: string) => [
        ...sectionOf(key, 'Sub-tasks').querySelectorAll<HTMLElement>('[role="row"]:not([data-key="create-subtask"])'),
    ];

    it('lists the tasks directly inside the task with their keys and titles, by workflow status and then number, and not the ones inside those', async () => {
        await mountScreen({ prepare: window => window.openTask('t-31'), transport: daemon });

        const rows = rowsOf('CAR-31');
        const statuses = project().statuses;
        const rank = (taskId: string) => statuses.findIndex(status => status.id === task(taskId).statusId);

        // The workflow's order decides, and the number within a status: CAR-35 is todo, CAR-32 in progress, CAR-36 in review, CAR-37 canceled.
        expect(rows.map(row => /CAR-\d+/.exec(row.textContent ?? '')?.[0])).toEqual([
            'CAR-35',
            'CAR-32',
            'CAR-36',
            'CAR-37',
        ]);
        expect(rank('t-35')).toBeLessThan(rank('t-32'));
        expect(sectionOf('CAR-31', 'Sub-tasks').textContent).not.toContain('CAR-33');
        expect(rows[0].textContent).toContain('Refund flow');
    });

    it('draws a status icon on each row', async () => {
        await mountScreen({ prepare: window => window.openTask('t-31'), transport: daemon });

        expect(rowsOf('CAR-31').every(row => row.querySelector('[data-tone]') !== null)).toBe(true);
    });

    it('shows how far the work inside has come over every level, a canceled task out of the count, in the header', async () => {
        await mountScreen({ prepare: window => window.openTask('t-31'), transport: daemon });

        // CAR-32 to CAR-36 count (CAR-33 is done); CAR-37 is canceled and is in neither number.
        const chip = sectionOf('CAR-31', 'Sub-tasks').querySelector('[role="img"]');

        expect(chip?.getAttribute('aria-label')).toBe('1 of 5 sub-tasks done');
        expect(chip?.textContent).toBe('1/5');
    });

    it('opens a sub-task in the panel, and leaves the board where it is', async () => {
        await mountScreen({ prepare: window => window.openTask('t-31'), transport: daemon });

        const open = rowsOf('CAR-31').find(row => row.textContent?.includes('CAR-32'))!;

        await click(open);

        expect(ui().taskId).toBe('t-32');
        // Opening a task never changes the scope: the task opens over the roots.
        expect(ui().tasksScope).toBeNull();
        expect(panel('CAR-32')).not.toBeNull();
        expect(sectionOf('CAR-32', 'Sub-tasks').textContent).toContain('CAR-33');
    });

    it("opens the task for a grandchild too, from its parent's panel", async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await click(rowsOf('CAR-32').find(row => row.textContent?.includes('CAR-34')));

        expect(ui().taskId).toBe('t-34');
        expect(ui().tasksScope).toBeNull();
        expect(rowsOf('CAR-34')).toEqual([]);
    });

    it('writes a sub-task in the card that opens in place, makes it inside this task, and keeps the card for the next one', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await click(sectionOf('CAR-32', 'Sub-tasks').querySelector('[data-key="create-subtask"]'));

        const card = sectionOf('CAR-32', 'Sub-tasks').querySelector<HTMLElement>('[data-task-composer]')!;
        const title = card.querySelector<HTMLInputElement>('input[aria-label="Title"]')!;

        expect(openCreateTask).not.toHaveBeenCalled();

        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(title, 'Save the card');
            title.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
            title.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })
            );
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 30));
        });

        expect(page.store.selectedProject!.taskList.find(task => task.title === 'Save the card')?.parentId).toBe(
            't-32'
        );
        expect(sectionOf('CAR-32', 'Sub-tasks').querySelector('[data-task-composer] input')).toHaveProperty(
            'value',
            ''
        );
    });

    it('is there for a task with nothing inside it, which says so, has no roll-up, and opens the card for its first sub-task', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });

        const section = sectionOf('CAR-28', 'Sub-tasks');

        expect(rowsOf('CAR-28')).toEqual([]);
        expect(section.querySelector('[role="img"]')).toBeNull();

        await click(section.querySelector('[data-key="create-subtask"]'));

        expect(sectionOf('CAR-28', 'Sub-tasks').querySelector('[data-task-composer]')).not.toBeNull();
        expect(openCreateTask).not.toHaveBeenCalled();
    });

    it("turns the button off for a task at the last level, and says why where the screen's own button does", async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });

        // CAR-33 is level 3; five more under it make Level 8, the last level.
        let parentId = 't-33';

        for (let level = 4; level <= 8; level++) {
            const result = await page.store.command({
                type: 'task.create',
                projectId: FIXTURE_PROJECT_ID,
                title: `Level ${level}`,
                parentId,
            });

            parentId = (result as { ok: true; data: { task: { id: string } } }).data.task.id;
        }

        await act(async () => ui().openTask(parentId));
        await draw();

        const section = sectionOf('CAR-45', 'Sub-tasks');
        const row = section.querySelector<HTMLElement>('[data-key="create-subtask"]')!;
        expect(row.getAttribute('aria-disabled')).toBe('true');
        expect(row.textContent).toContain(DEPTH_LIMIT_HINT);
        await click(row);
        expect(openCreateTask).not.toHaveBeenCalled();
    });

    it('leaves out a sub-task that was archived, which the board does not hold', async () => {
        await mountScreen({ prepare: window => window.openTask('t-31'), transport: daemon });
        await act(async () => void (await page.store.command({ type: 'task.archive', taskId: 't-37' })));
        await draw();

        expect(rowsOf('CAR-31').map(row => /CAR-\d+/.exec(row.textContent ?? '')?.[0])).toEqual([
            'CAR-35',
            'CAR-32',
            'CAR-36',
        ]);
    });
});

describe('the checklist chip', () => {
    it('shows the steps done under the title when the description has a checklist', async () => {
        await mountScreen({ prepare: window => window.openTask('t-35'), transport: daemon });

        const chip = panel('CAR-35').querySelector('[aria-label="2 of 5 steps done"]');

        expect(chip?.textContent).toBe('2/5');
        // Under the title: before the status and the description.
        expect(
            panel('CAR-35').querySelector('textarea[aria-label="Title"]')!.compareDocumentPosition(chip!) &
                Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
    });

    it('shows nothing for a description with no checklist, or none', async () => {
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });

        expect(panel('CAR-24').querySelector('[aria-label$="steps done"]')).toBeNull();

        await act(async () => ui().openTask('t-28'));
        await draw();

        expect(panel('CAR-28').querySelector('[aria-label$="steps done"]')).toBeNull();
    });
});

describe('the description', () => {
    const boxes = (key: string) => [...panel(key).querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];

    it('is a Markdown editor, and a checklist line is a checkbox, ticked as the description says', async () => {
        await mountScreen({ prepare: window => window.openTask('t-35'), transport: daemon });

        expect(panel('CAR-35').textContent).not.toContain('Description');
        expect(panel('CAR-35').querySelector('[contenteditable="true"][aria-label="Description"]')).not.toBeNull();
        expect(boxes('CAR-35').map(box => box.checked)).toEqual([true, true, false, false, false]);
    });

    it('writes a ticked box into the description at once, moves the chip, and takes the whole tick back with one undo', async () => {
        await mountScreen({ prepare: window => window.openTask('t-35'), transport: daemon });

        const was = task('t-35').description;

        await act(async () => boxes('CAR-35')[2].click());
        await wait(0);
        await draw();

        const ticked = was.replace('- [ ] Refund part of a booking', '- [x] Refund part of a booking');

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-35', description: ticked }]);
        expect(task('t-35').description).toBe(ticked);
        expect(panel('CAR-35').querySelector('[aria-label="3 of 5 steps done"]')).not.toBeNull();

        // A second tick shortly after is the same step for the undo.
        await act(async () => boxes('CAR-35')[3].click());
        await wait(0);
        await draw();

        expect(updates()).toHaveLength(2);
        expect(panel('CAR-35').querySelector('[aria-label="4 of 5 steps done"]')).not.toBeNull();
        expect(undoStack.entries.map(entry => entry.label)).toEqual(['Description of CAR-35 changed']);

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));
        await draw();

        expect(task('t-35').description).toBe(was);
        expect(boxes('CAR-35').map(box => box.checked)).toEqual([true, true, false, false, false]);
    });

    it('shows a line an agent ticked, from outside, at once', async () => {
        await mountScreen({ prepare: window => window.openTask('t-35'), transport: daemon });
        await act(
            async () =>
                void (await page.store.command({
                    type: 'task.update',
                    taskId: 't-35',
                    description: task('t-35').description.replace(
                        '- [ ] Tell the person by email',
                        '- [x] Tell the person by email'
                    ),
                }))
        );
        await draw();

        expect(boxes('CAR-35').map(box => box.checked)).toEqual([true, true, false, true, false]);
    });
});

describe('the Comments section', () => {
    const articles = () => [...panel('CAR-32').querySelectorAll<HTMLElement>('article')];
    const commentIds = () => articles().map(found => found.dataset.commentId);
    const composer = () =>
        panel('CAR-32').querySelector<HTMLElement & { editor: Editor }>(
            '[contenteditable][aria-label="Write a comment"]'
        )!;
    const write = (text: string) =>
        act(async () => void composer().editor.chain().focus('end').insertContent(text).run());
    /** What the section needs to hear a change of the comments and read them again: the screen drawn, the pause that lets a burst of changes be one read, and the read. */
    const refresh = async () => {
        await wait(30);
        await draw();
        await wait(REFRESH_DELAY_MS + 50);
    };
    const scrolled = () => vi.mocked(Element.prototype.scrollIntoView).mock.contexts as Element[];

    /** A daemon that holds the demo's data, to which a test may add comments before the screen is drawn. */
    const withData = (change: (comments: TaskComment[]) => void) => {
        const data = createFixtureData();

        change(data.comments);

        return () => daemon(new FixtureTransport({ data }));
    };

    beforeEach(() => {
        Element.prototype.scrollIntoView = vi.fn();
    });

    it('shows the loader while the comments are read, then the unified timeline oldest first with its count', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });

        expect(panel('CAR-32').querySelector('[role="status"][aria-label="Loading"]')).not.toBeNull();
        expect(panel('CAR-32').textContent).toContain('Loading comments…');

        await wait(250);
        await draw();

        expect(commentIds()).toEqual(['cmt_A001', 'cmt_A002', 'cmt_A003']);
        expect(sectionOf('CAR-32', 'Activity').firstElementChild!.textContent).toBe('Activity5');
        expect(sectionOf('CAR-32', 'Activity').textContent).toContain('moved from To do to In progress');
        expect(panel('CAR-32').querySelector('[role="status"][aria-label="Loading"]')).toBeNull();
    });

    it('renders one unified Activity timeline as the last section above the footer', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });

        const sections = [...panel('CAR-32').querySelectorAll('section')].map(found =>
            found.firstElementChild?.textContent?.replace(/\d+$/, '')
        );

        expect(sections.at(-1)).toBe('Activity');
        expect(sections).not.toContain('Comments');
    });

    it('names the person "You" and an agent by its chat title with provider mark, opens its chat, and knows when the run is gone', async () => {
        const gone: TaskComment = {
            id: 'cmt_gone',
            taskId: 't-32',
            author: { kind: 'run', runId: 'r-deleted' },
            body: 'Done.',
            createdAt: Date.now(),
        };

        await mountScreen({
            prepare: window => window.openTask('t-32'),
            transport: withData(comments => void comments.push(gone)),
        });
        await wait(250);
        await draw();

        expect(articles()[0].querySelector('header')!.textContent).toMatch(/^You/);

        const link = articles()[1].querySelector<HTMLElement>('header button')!;

        expect(link.textContent).toBe('Simplify booking');
        expect(articles()[1].querySelector('header svg[data-provider]')).not.toBeNull();
        expect(articles().at(-1)!.querySelector('header')!.textContent).toMatch(/^Agent/);
        expect(articles().at(-1)!.querySelector('header button')).toBeNull();

        await click(link);

        // Clicking an agent comment's chat title opens the owning chat directly.
        expect(ui().chatId).toBe('c-1');
    });

    it('refreshes the live timeline when the task status changes', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await wait(250);
        await draw();

        const done = project().statuses.find(status => status.category === 'done')!;
        await click(pillOf('Status', panel('CAR-28'))!);
        await wait(100);
        await pick(done.name);
        await refresh();

        expect(sectionOf('CAR-28', 'Activity').textContent).toContain('moved from Backlog to Done');
    });

    it('refetches durable events automatically on task.event.added without a manual redraw', async () => {
        const extraEvent = {
            id: 'evt_live_added',
            taskId: 't-28',
            actor: { kind: 'user' as const },
            kind: 'edited' as const,
            field: 'description' as const,
            createdAt: Date.now() + 1000,
        };
        let includeExtra = false;
        let detailCalls = 0;

        await mountScreen({
            prepare: window => window.openTask('t-28'),
            transport: base =>
                overrideTransport(daemon(base), {
                    getTaskDetail: async taskId => {
                        const detail = await base.getTaskDetail(taskId);
                        if (taskId !== 't-28') return detail;
                        detailCalls++;
                        return includeExtra ? { ...detail, events: [...(detail.events ?? []), extraEvent] } : detail;
                    },
                }),
        });
        await wait(250);

        const callsBefore = detailCalls;
        expect(sectionOf('CAR-28', 'Activity').textContent).not.toContain('edited description');

        includeExtra = true;
        await act(async () => {
            project().applyEvent({
                cursor: project().cursor + 1,
                at: extraEvent.createdAt,
                projectId: FIXTURE_PROJECT_ID,
                data: { type: 'task.event.added', event: extraEvent },
            });
        });
        // No manual draw() call: MobX reaction inside useTaskEvents must trigger the debounced refetch itself.
        await wait(REFRESH_DELAY_MS + 80);

        expect(detailCalls).toBeGreaterThan(callsBefore);
        expect(sectionOf('CAR-28', 'Activity').textContent).toContain('edited description');
    });

    it('surfaces an activity event read failure and retries cleanly', async () => {
        let failEvents = true;

        await mountScreen({
            prepare: window => window.openTask('t-32'),
            transport: base =>
                overrideTransport(daemon(base), {
                    getTaskDetail: async taskId => {
                        if (failEvents && taskId === 't-32') throw new Error('Events offline');
                        return base.getTaskDetail(taskId);
                    },
                }),
        });
        await wait(250);
        await draw();

        const activity = sectionOf('CAR-32', 'Activity');
        const alert = activity.querySelector('[role="alert"]')!;
        expect(alert.textContent).toContain('Activity did not load');

        failEvents = false;
        await click(buttonNamed('Retry', alert));
        await wait(250);
        await draw();

        expect(sectionOf('CAR-32', 'Activity').querySelector('[role="alert"]')).toBeNull();
        expect(sectionOf('CAR-32', 'Activity').textContent).toContain('moved from To do to In progress');
    });

    it("offers Edit and Delete on the person's comments and not on the agent's", async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await wait(250);
        await draw();

        const own = (found: HTMLElement) => found.querySelector('button[aria-label="Comment actions"]') !== null;

        expect(articles().map(own)).toEqual([true, false, true]);
    });

    it('adds a comment, reads the comments again, and brings the composer into view', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await wait(250);
        await draw();

        await write('Ship it.');
        await click(
            [...panel('CAR-32').querySelectorAll('button')].find(button => button.getAttribute('aria-label') === 'Send')
        );
        await refresh();

        expect(sent.filter(input => input.type === 'task.comment.add')).toEqual([
            { type: 'task.comment.add', taskId: 't-32', body: 'Ship it.' },
        ]);
        expect(commentIds()).toHaveLength(4);
        expect(articles().at(-1)!.textContent).toContain('Ship it.');
        expect(sectionOf('CAR-32', 'Activity').firstElementChild!.textContent).toBe('Activity6');
        expect(composer().editor.getMarkdown()).toBe('');
        expect(scrolled()).toHaveLength(1);
        expect(scrolled()[0].contains(composer())).toBe(true);
    });

    it('sends with Cmd/Ctrl+Enter, the key that starts the task from the list, and does not start it', async () => {
        await mountScreen({ prepare: window => window.openTask('t-27'), transport: daemon });
        await wait(250);
        await draw();

        await act(
            async () =>
                void panel('CAR-27')
                    .querySelector<HTMLElement & { editor: Editor }>('[contenteditable][aria-label="Write a comment"]')!
                    .editor.chain()
                    .focus('end')
                    .insertContent('Looks fine.')
                    .run()
        );
        await act(
            async () =>
                void press(
                    'Enter',
                    { mod: true },
                    panel('CAR-27').querySelector('[contenteditable][aria-label="Write a comment"]')!
                )
        );
        await wait(30);

        expect(sent.filter(input => input.type === 'task.comment.add')).toEqual([
            { type: 'task.comment.add', taskId: 't-27', body: 'Looks fine.' },
        ]);
        expect(sent.filter(input => input.type === 'task.start')).toEqual([]);
    });

    it('shows a comment that comes from elsewhere without moving the list', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await wait(250);
        await draw();

        // Another window: the daemon takes a comment the composer here did not send.
        await act(
            async () =>
                void (await page.store.command({
                    type: 'task.comment.add',
                    taskId: 't-32',
                    body: 'From another window.',
                }))
        );
        await refresh();

        expect(commentIds()).toHaveLength(4);
        expect(articles().at(-1)!.textContent).toContain('From another window.');
        expect(scrolled()).toEqual([]);
    });

    it('edits a comment, and shows it with its new body and "edited" once the daemon says so', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await wait(250);
        await draw();

        const first = () => articles()[0];

        expect(first().textContent).not.toContain('edited');

        await click(first().querySelector('button[aria-label="Comment actions"]'));
        await click(
            [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === 'Edit comment')
        );
        await act(
            async () =>
                void first()
                    .querySelector<HTMLElement & { editor: Editor }>('[contenteditable]')!
                    .editor.chain()
                    .focus('end')
                    .insertContent(' Always.')
                    .run()
        );
        await click([...first().querySelectorAll('button')].find(button => button.textContent === 'Save'));
        await refresh();

        expect(sent.filter(input => input.type === 'task.comment.edit')).toEqual([
            {
                type: 'task.comment.edit',
                taskId: 't-32',
                commentId: 'cmt_A001',
                body: 'Use the sandbox keys until the checkout is reviewed. Always.',
            },
        ]);
        expect(first().textContent).toContain('Always.');
        expect(first().textContent).toContain('edited');
        expect(first().querySelector('[contenteditable]')).toBeNull();
    });

    it('deletes a comment after a second press, and the list loses it', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await wait(250);
        await draw();

        await click(articles()[0].querySelector('button[aria-label="Comment actions"]'));
        await click(
            [...document.querySelectorAll('[role="menuitem"]')].find(item => item.textContent === 'Delete comment')
        );
        expect(sent.filter(input => input.type === 'task.comment.delete')).toEqual([]);
        const { openConfirmModal } = await import('@clowdy/components/modals');
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        await refresh();

        expect(sent.filter(input => input.type === 'task.comment.delete')).toEqual([
            { type: 'task.comment.delete', taskId: 't-32', commentId: 'cmt_A001' },
        ]);
        expect(commentIds()).toEqual(['cmt_A002', 'cmt_A003']);
        expect(sectionOf('CAR-32', 'Activity').firstElementChild!.textContent).toBe('Activity4');
    });

    it('shows the creation event for a task without comments, and clears comments from the previous task when moving on', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await wait(250);
        await draw();
        await act(async () => ui().openTask('t-33'));
        await draw();

        // Not the comments of the task before it, while the new ones are read.
        expect(panel('CAR-33').querySelectorAll('article')).toHaveLength(0);

        await wait(250);
        await draw();

        expect(panel('CAR-33').querySelectorAll('article')).toHaveLength(0);
        expect(sectionOf('CAR-33', 'Activity').textContent).toContain('created this task');
    });

    it('keeps the comment typed and not sent when another task opens, and puts it back when the task opens again', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await wait(250);
        await draw();
        await write('Half a thought');
        await act(async () => ui().openTask('t-33'));
        await draw();

        const otherComposer = () =>
            panel('CAR-33').querySelector<HTMLElement & { editor: Editor }>(
                '[contenteditable][aria-label="Write a comment"]'
            )!;

        expect(otherComposer().editor.getMarkdown()).toBe('');

        await act(async () => ui().openTask('t-32'));
        await draw();

        expect(composer().editor.getMarkdown()).toBe('Half a thought');
        expect(sent.filter(input => input.type === 'task.comment.add')).toEqual([]);
    });

    it('reads every page of a task with more than a hundred comments', async () => {
        const many = Array.from(
            { length: 130 },
            (_, index): TaskComment => ({
                id: `cmt_M${String(index).padStart(3, '0')}`,
                taskId: 't-33',
                author: { kind: 'user' },
                body: `Note ${index}`,
                createdAt: 1000 + index,
            })
        );

        await mountScreen({
            prepare: window => window.openTask('t-33'),
            transport: withData(comments => void comments.push(...many)),
        });
        await wait(300);
        await draw();

        const reads = [...panel('CAR-33').querySelectorAll('article')];

        expect(reads).toHaveLength(130);
        expect(reads[0].textContent).toContain('Note 0');
        expect(reads.at(-1)!.textContent).toContain('Note 129');
        expect(sectionOf('CAR-33', 'Activity').firstElementChild!.textContent).toBe('Activity131');
    });

    it('says the comments did not load, and reads them again on Retry', async () => {
        let isDown = true;

        await mountScreen({
            prepare: window => window.openTask('t-32'),
            transport: base =>
                overrideTransport(daemon(base), {
                    getTaskComments: async (taskId, page) => {
                        if (isDown) throw new Error('The daemon cannot be reached');

                        return base.getTaskComments(taskId, page);
                    },
                }),
        });
        await wait(250);
        await draw();

        expect(panel('CAR-32').textContent).toContain('Comments did not load');
        expect(articles()).toHaveLength(0);

        isDown = false;
        await click([...panel('CAR-32').querySelectorAll('button')].find(button => button.textContent === 'Retry'));
        await wait(250);
        await draw();

        expect(commentIds()).toHaveLength(3);
    });

    it('does not read the comments of a task the cursor only passes', async () => {
        const reads: string[] = [];

        await mountScreen({
            prepare: window => window.openTask('t-32'),
            transport: base =>
                overrideTransport(daemon(base), {
                    getTaskComments: async (taskId, page) => {
                        reads.push(taskId);

                        return base.getTaskComments(taskId, page);
                    },
                }),
        });

        for (const taskId of ['t-33', 't-34', 't-35']) {
            await act(async () => ui().openTask(taskId));
            await draw();
            await wait(20);
        }

        await wait(250);

        // Only the one the person stopped on.
        expect(reads).toEqual(['t-35']);
    });
});

describe('the Chats section', () => {
    it('gives a chat whose agent works on the task its status', async () => {
        await mountScreen({ prepare: window => window.openTask('t-25'), transport: daemon });

        expect(sectionOf('CAR-25', 'Chats').textContent).toContain('Working');
        expect(sectionOf('CAR-25', 'Chats').textContent).not.toContain('Created');
    });

    it('says of a chat that only made the task that it made it', async () => {
        await mountScreen({ prepare: window => window.openTask('t-26'), transport: daemon });

        expect(sectionOf('CAR-26', 'Chats').textContent).toContain('Simplify booking');
        expect(sectionOf('CAR-26', 'Chats').textContent).toContain('Created');
        expect(sectionOf('CAR-26', 'Chats').querySelector('[title="Created this task"]')).not.toBeNull();
    });

    it('says so when no chat made the task or works on it', async () => {
        await mountScreen({ prepare: window => window.openTask('t-30'), transport: daemon });

        expect(panel('CAR-30').querySelector('[aria-label="Task chats"]')).toBeNull();
    });
});

describe('the names of the agents on a task', () => {
    it('reads the orchestrator of a chat by the chat title in Chats, beside Start and in the activity, never as the daemon number', async () => {
        await mountScreen({ prepare: window => window.openTask('t-25'), transport: daemon });

        const chats = sectionOf('CAR-25', 'Chats');

        expect(chats.textContent).toContain('Simplify booking');
        expect(panel('CAR-25').querySelector('[aria-disabled="true"]')).not.toBeNull();
        expect(sectionOf('CAR-25', 'Activity').textContent).toContain('Simplify booking');
        expect(panel('CAR-25').textContent).not.toMatch(/Orchestrator \d/);
    });
});

describe('Start in new chat', () => {
    it('opens the new-chat page for the task and sends no command, so the person picks the agent and starts it', async () => {
        await mountScreen({ prepare: window => window.openTask('t-27'), transport: daemon });
        await click(buttonNamed('Start in new chat', panel('CAR-27')));

        expect(sent.map(input => input.type)).not.toContain('task.start');
        expect(ui().draft).toBe(true);
        expect(ui().newChatDrafts.get(ui().draftId!)).toMatchObject({ taskId: 't-27', workspace: { mode: 'new' } });
    });

    it('is off while an agent is working on the task, and says who', async () => {
        await mountScreen({ prepare: window => window.openTask('t-25'), transport: daemon });

        expect(panel('CAR-25').querySelector('[aria-disabled="true"]')).not.toBeNull();
    });
});

describe('the detail composition', () => {
    it('keeps Start and the task actions menu in the footer, and only the path and Close in the head', async () => {
        await mountScreen({ prepare: window => window.openTask('t-31'), transport: daemon });
        const detail = panel('CAR-31');
        const head = detail.firstElementChild!;
        const footer = detail.lastElementChild!;
        const startButton = buttonNamed('Start in new chat', footer)!;
        expect(footer.textContent).toBe('Start in new chat');
        expect(startButton.getAttribute('data-color')).toBe('contrast');
        expect(startButton.querySelector('svg')).not.toBeNull();
        expect(head.querySelector('button[aria-label="Task actions"]')).toBeNull();
        expect(buttonNamed('Close', head)).toBeDefined();
        await click(footer.querySelector('button[aria-label="Task actions"]'));
        expect(document.querySelector('[role="menu"]')?.textContent).toContain('Copy key');
        expect(document.querySelector('[role="menu"]')?.textContent).toContain('Open as board');
        expect(document.querySelector('[role="menu"]')?.textContent).toContain('Delete');
    });
});

describe('task attachments', () => {
    it('reads attachments from detail and removes them with undo', async () => {
        const data = createFixtureData();
        const task = data.tasks[0];
        await mountScreen({ data, transport: daemon, prepare: window => window.openTask(task.id) });
        await wait(300);
        expect(page.container.textContent).toContain('Product brief.pdf');
        const attachmentsSection = sectionOf(task.key, 'Attachments');
        const attachRow = attachmentsSection.querySelector<HTMLElement>('[data-key="attach-files"]')!;
        expect(attachRow.textContent).toContain('Attach files');
        expect(attachmentsSection.firstElementChild?.querySelector('button')).toBeNull();
        const picker = attachmentsSection.querySelector<HTMLInputElement>('input[type="file"]')!;
        const clickSpy = vi.spyOn(picker, 'click');
        await click(attachRow);
        expect(clickSpy).toHaveBeenCalledTimes(1);
        clickSpy.mockRestore();
        await click(buttonNamed('Actions for Product brief.pdf'));
        const remove = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item =>
            item.textContent?.includes('Remove')
        )!;
        await click(remove);
        await wait(300);
        expect(sent).toContainEqual({ type: 'task.attachment.remove', taskId: task.id, attachmentId: 'att_demo_pdf' });
        await act(async () => {
            await undoStack.undoLatest(project().id);
        });
        await wait(300);
        expect(page.container.textContent).toContain('Product brief.pdf');
    });
});

it('uploads picked files and follows attachment events from another client', async () => {
    let base!: FixtureTransport;
    const data = createFixtureData();
    const task = data.tasks[0];
    await mountScreen({
        data,
        prepare: window => window.openTask(task.id),
        transport: transport => {
            base = transport;
            return daemon(transport);
        },
    });
    await wait(300);
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(['hello'], 'Notes.txt', { type: 'text/plain' });
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
    await act(async () => {
        picker.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await wait(300);
    expect(page.container.textContent).toContain('Notes.txt');
    await act(async () => {
        await base.uploadTaskAttachment(task.id, new File(['other'], 'Shared.txt'));
    });
    await wait(300);
    expect(page.container.textContent).toContain('Shared.txt');
});
