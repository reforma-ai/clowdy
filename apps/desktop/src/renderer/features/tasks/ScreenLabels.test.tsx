// @vitest-environment happy-dom
import { BLOCKED_LABEL_COLOR, MAX_TASK_LABEL_NAME, TASK_LABEL_COLORS } from '@clowdy/protocol';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_LABELS, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { overrideTransport } from '../../daemon/testing';
import { undoStack } from '../../hotkeys/undo';
import {
    buttonNamed,
    click,
    closePage,
    draw,
    itemOf,
    mountScreen,
    openPage,
    page,
    project,
    ui,
    wait,
} from './screenHarness';

import type { CommandResult } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';

// `Modal` cannot load under the desktop's Vitest (decorators), and neither dialog is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./CreateTaskDialog', () => ({ openCreateTask: vi.fn() }));

/*
 * Task labels on the Tasks screen, over the demo project: Blocked, Payments, Bug, Design and a label with a very long name. CAR-23 carries Payments and Bug, CAR-24 Design, CAR-32
 * Payments, Bug and Design, CAR-34 Blocked, CAR-35 four labels (Payments, the long one, Bug, Design), the archived CAR-38 Design, and the rest none.
 */

const { blocked, payments, bug, design } = FIXTURE_LABELS;
const LONG = 'Waiting for the legal review of the rental terms';

let sent: CommandInput[];
let refuse: (input: CommandInput) => string | undefined;

/** The fixture daemon, remembering what it was asked and refusing what the test says. */
const daemon = (base: Parameters<NonNullable<Parameters<typeof mountScreen>[0]>['transport'] & {}>[0]) =>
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
    vi.restoreAllMocks();
});

const panel = (key: string) => page.container.querySelector<HTMLElement>(`aside[aria-label="Task ${key}"]`)!;
const sectionOf = (key: string) =>
    [...panel(key).querySelectorAll<HTMLElement>('section')].find(section =>
        section.textContent?.startsWith('Labels')
    )!;
/** The label chips inside a card, a row or a part of the panel, by their names, in order; the `+N` chip is told apart by its own mark. */
const chipNames = (within: ParentNode | null) =>
    [...(within?.querySelectorAll<HTMLElement>('[data-label-id], [data-label-more]') ?? [])].map(
        chip => chip.textContent ?? ''
    );
const removeLabel = (name: string, within: ParentNode) =>
    [...within.querySelectorAll<HTMLElement>('[data-label-id]')]
        .find(tag => tag.textContent?.trim() === name)
        ?.querySelector<HTMLElement>('button') ?? undefined;
const updates = () => sent.filter(input => input.type === 'task.update');
const sentLabels = () => sent.filter(input => input.type.startsWith('task.label.'));
const task = (taskId: string) => project().tasks.get(taskId)!;

describe('the chips of a task', () => {
    it('are on a board card, a color dot and a name each, none for a task without labels', async () => {
        await mountScreen();

        expect(chipNames(itemOf('t-23'))).toEqual(['Payments', 'Bug']);
        expect(chipNames(itemOf('t-24'))).toEqual(['Design']);
        expect(chipNames(itemOf('t-28'))).toEqual([]);
        expect(itemOf('t-24')!.querySelector('[data-label-id]')!.getAttribute('aria-label')).toBe('Label Design');
    });

    it('stop at three on a card, and a +N chip names the rest, here and in the details', async () => {
        await mountScreen({ prepare: window => window.setTasksScope('t-31') });

        // CAR-35 carries four labels.
        expect(chipNames(itemOf('t-35'))).toEqual(['Payments', LONG, 'Bug', '+1']);
        expect(itemOf('t-35')!.querySelector('[data-label-more]')!.getAttribute('aria-label')).toBe(
            '1 more label: Design'
        );
    });

    it('show Blocked like any other label', async () => {
        await mountScreen({ prepare: window => window.setTasksScope('t-32') });

        expect(chipNames(itemOf('t-34'))).toEqual(['Blocked']);
        expect(itemOf('t-34')!.querySelector('[data-label-id]')!.getAttribute('aria-label')).toBe('Label Blocked');
    });

    it('are on the rows of the list', async () => {
        await mountScreen({ prepare: window => window.setTasksView('list') });

        expect(chipNames(itemOf('t-23'))).toEqual(['Payments', 'Bug']);
        expect(chipNames(itemOf('t-24'))).toEqual(['Design']);
        expect(chipNames(itemOf('t-28'))).toEqual([]);
    });

    it('follow a rename and a recolor of the label, and a label taken off by the daemon', async () => {
        await mountScreen();
        await act(async () => {
            await page.store.command({ type: 'task.label.update', labelId: design, name: 'Visual' });
        });
        await draw();

        expect(chipNames(itemOf('t-24'))).toEqual(['Visual']);

        await act(async () => {
            await page.store.command({ type: 'task.label.delete', labelId: design });
        });
        await draw();

        expect(chipNames(itemOf('t-24'))).toEqual([]);
        expect(task('t-24').labelIds).toBeUndefined();
    });

    it('are in the archive view and, read only, in the panel of an archived task', async () => {
        await mountScreen({
            prepare: window => {
                window.setTasksArchive(true);
                window.openTask('t-38');
            },
        });
        await wait(0);
        await draw();

        const row = page.container.querySelector<HTMLElement>('[data-archived-task="t-38"]');

        expect(chipNames(row)).toEqual(['Design']);

        const labels = [...panel('CAR-38').querySelectorAll<HTMLElement>('section')].find(section =>
            section.textContent?.startsWith('Labels')
        )!;

        expect(chipNames(labels)).toEqual(['Design']);
        expect(buttonNamed('Add label', labels)).toBeUndefined();
        expect(removeLabel('Design', labels)).toBeUndefined();
    });
});

describe('the Labels section of the details', () => {
    it('lists every label of the task with a button to take each off, and Add label', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32') });

        const section = sectionOf('CAR-32');

        expect(chipNames(section)).toEqual(['Payments', 'Bug', 'Design']);
        expect(removeLabel('Bug', section)).toBeDefined();
        expect(buttonNamed('Add label', section)).toBeDefined();
        // The details list them all, past the cap of a card.
        expect(section.textContent).toContain('3');
    });

    it('lists all four labels of a task that its card cuts at three', async () => {
        await mountScreen({ prepare: window => window.openTask('t-35') });

        expect(chipNames(sectionOf('CAR-35'))).toEqual(['Payments', LONG, 'Bug', 'Design']);
    });

    it('offers adding a label for a task that has none', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28') });

        expect(chipNames(sectionOf('CAR-28'))).toEqual([]);
        expect(buttonNamed('Add label', sectionOf('CAR-28'))).toBeDefined();
    });

    it('takes a label off with its button: the whole new list is sent, the chip goes when the daemon says so, and the undo puts it back', async () => {
        await mountScreen({ prepare: window => window.openTask('t-32'), transport: daemon });
        await click(removeLabel('Bug', sectionOf('CAR-32')));
        await wait(0);
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-32', labelIds: [payments, design] }]);
        expect(task('t-32').labelIds).toEqual([payments, design]);
        expect(chipNames(sectionOf('CAR-32'))).toEqual(['Payments', 'Design']);
        expect(undoStack.entries.map(entry => entry.label)).toEqual(['Labels of CAR-32 changed']);

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));
        await draw();

        expect(updates().at(-1)).toEqual({
            type: 'task.update',
            taskId: 't-32',
            labelIds: [payments, bug, design],
        });
        expect(task('t-32').labelIds).toEqual([payments, bug, design]);
    });

    it('takes the last label off with an empty list, and the undo puts it on again', async () => {
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await click(removeLabel('Design', sectionOf('CAR-24')));
        await wait(0);
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-24', labelIds: [] }]);
        expect(task('t-24').labelIds).toBeUndefined();

        await act(async () => void (await undoStack.undoLatest(FIXTURE_PROJECT_ID)));
        await draw();

        expect(task('t-24').labelIds).toEqual([design]);
    });

    it('says a refusal of the daemon in a toast and changes nothing', async () => {
        refuse = input => (input.type === 'task.update' ? 'Label lbl-x does not belong to this space' : undefined);
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await click(removeLabel('Design', sectionOf('CAR-24')));
        await wait(0);
        await draw();

        expect(task('t-24').labelIds).toEqual([design]);
        expect(undoStack.entries).toEqual([]);
    });
});

/** What the picker lists, by the label of each row. */
const options = () => [...document.querySelectorAll<HTMLElement>('[data-picker-popover] [role="option"][data-key]')];
const rowNames = () => options().map(option => option.textContent);
const marked = () =>
    options()
        .filter(option => option.querySelector('[aria-label="Current"]'))
        .map(option => option.textContent);
const pickerText = () => document.querySelector('[data-picker-popover]')?.textContent ?? '';

async function openPicker(key: string) {
    await click(buttonNamed('Add label', sectionOf(key)));
    await wait(100);
}

async function typeInPicker(text: string) {
    const field = document.querySelector<HTMLInputElement>('[data-picker-popover] input')!;

    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, text);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await wait(100);
}

/** Presses a row of the picker, as a click does, and waits for the daemon's event and the screen. */
async function pickRow(id: string) {
    const row = options().find(option => option.getAttribute('data-key') === id);

    if (!row) throw new Error(`No row ${id}: ${rowNames().join(' | ')}`);

    await act(async () => row.click());
    await wait(0);
    await draw();
}

describe('the Add label picker', () => {
    it('lists the project’s labels in the order they were made, with Blocked first, a check on the ones the task has, and an edit button on each row', async () => {
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await openPicker('CAR-24');

        expect(rowNames()).toEqual(['Blocked', 'Payments', 'Bug', 'Design', LONG]);
        expect(marked()).toEqual(['Design']);
        expect(options().every(option => option.querySelector('button[aria-label^="Edit label "]'))).toBe(true);
    });

    it('stays open after a press, so several labels can be put on: each press sends the whole new list, and the check follows the daemon', async () => {
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await openPicker('CAR-24');
        await pickRow(bug);

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-24', labelIds: [design, bug] }]);
        expect(task('t-24').labelIds).toEqual([design, bug]);
        expect(marked()).toEqual(['Bug', 'Design']);
        expect(options().length).toBe(5);

        await pickRow(payments);

        expect(updates().at(-1)).toEqual({ type: 'task.update', taskId: 't-24', labelIds: [design, bug, payments] });
        expect(chipNames(sectionOf('CAR-24'))).toEqual(['Design', 'Bug', 'Payments']);
    });

    it('takes a label off with a second press on its row', async () => {
        await mountScreen({ prepare: window => window.openTask('t-23'), transport: daemon });
        await openPicker('CAR-23');
        await pickRow(payments);

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-23', labelIds: [bug] }]);
        expect(marked()).toEqual(['Bug']);
    });

    it('puts Blocked on a task like any other label', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await pickRow(blocked);

        expect(task('t-28').labelIds).toEqual([blocked]);
        expect(chipNames(sectionOf('CAR-28'))).toEqual(['Blocked']);
    });

    it('filters the labels by what is typed, and offers no new label for a name a label has, in any case', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await typeInPicker('pay');

        expect(rowNames()).toEqual(['Payments', 'Create label "pay"']);

        await typeInPicker('  BUG ');

        expect(rowNames()).toEqual(['Bug']);
        expect(pickerText()).not.toContain('Create label');
    });

    it('makes the label when nothing matches, and then puts it on the task: Create label, then the whole list', async () => {
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await openPicker('CAR-24');
        await typeInPicker('Research');

        expect(rowNames()).toEqual(['Create label "Research"']);

        const row = options()[0];

        await act(async () => row.click());
        await wait(50);
        await draw();

        const made = project().labels.at(-1)!;

        expect(sentLabels()).toEqual([{ type: 'task.label.create', projectId: FIXTURE_PROJECT_ID, name: 'Research' }]);
        // The color is the daemon's: the next of the palette after the four labels the project has besides Blocked.
        expect(made).toMatchObject({ name: 'Research', color: TASK_LABEL_COLORS[4] });
        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-24', labelIds: [design, made.id] }]);
        expect(chipNames(sectionOf('CAR-24'))).toEqual(['Design', 'Research']);
        expect(marked()).toContain('Research');
    });

    it('trims the name it makes the label with', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await typeInPicker('  Research  ');
        await act(async () => options()[0].click());
        await wait(50);
        await draw();

        expect(sentLabels()).toEqual([{ type: 'task.label.create', projectId: FIXTURE_PROJECT_ID, name: 'Research' }]);
    });

    it('says the daemon’s refusal in the picker, puts nothing on the task and keeps the picker open', async () => {
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await openPicker('CAR-24');
        await typeInPicker('x'.repeat(MAX_TASK_LABEL_NAME + 1));
        await act(async () => options()[0].click());
        await wait(50);
        await draw();

        const alert = document.querySelector('[data-picker-popover] [role="alert"]');

        expect(alert?.textContent).toBe(`A label name is at most ${MAX_TASK_LABEL_NAME} characters`);
        expect(updates()).toEqual([]);
        expect(project().labels).toHaveLength(5);
        expect(task('t-24').labelIds).toEqual([design]);
    });

    it('says a refusal of a name the daemon already has, as the daemon words it, when the list was stale', async () => {
        refuse = input =>
            input.type === 'task.label.create' ? 'The space already has a label named Research' : undefined;
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await openPicker('CAR-24');
        await typeInPicker('Research');
        await act(async () => options()[0].click());
        await wait(50);
        await draw();

        expect(document.querySelector('[data-picker-popover] [role="alert"]')?.textContent).toBe(
            'The space already has a label named Research'
        );
        expect(updates()).toEqual([]);

        // Typing again clears it.
        await typeInPicker('Research 2');

        expect(document.querySelector('[data-picker-popover] [role="alert"]')).toBeNull();
    });
});

/** The form of a label in the open picker. */
const form = () => document.querySelector<HTMLFormElement>('[data-picker-popover] form')!;
/** The delete button asks first and then confirms in place: one button, whose words change. */
const deleteButton = () =>
    [...form().querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Delete'));
const nameField = () => form().querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
const swatches = () => [...form().querySelectorAll<HTMLElement>('[role="radio"]')];
const currentSwatch = () => swatches().filter(swatch => swatch.getAttribute('aria-checked') === 'true');
const formText = () => form().textContent ?? '';

async function editLabel(name: string) {
    await act(async () => document.querySelector<HTMLElement>(`button[aria-label="Edit label ${name}"]`)!.click());
    await wait(0);
    await draw();
}

async function typeName(text: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(nameField(), text);
        nameField().dispatchEvent(new Event('input', { bubbles: true }));
    });
}

const save = async () => {
    await act(async () => buttonNamed('Save', form())!.click());
    await wait(0);
    await draw();
};

describe('the form of a label', () => {
    it('opens from the edit button of a row without toggling the label, and goes back to the list', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await editLabel('Bug');

        expect(updates()).toEqual([]);
        expect(nameField().value).toBe('Bug');
        expect(nameField().disabled).toBe(false);

        await act(async () => buttonNamed('Back to the labels', form())!.click());
        await draw();

        expect(rowNames()).toEqual(['Blocked', 'Payments', 'Bug', 'Design', LONG]);
    });

    it('has Blocked’s name field off with the reason, the color to change and no way to delete it', async () => {
        await mountScreen({ prepare: window => window.openTask('t-34'), transport: daemon });
        await openPicker('CAR-34');
        await editLabel('Blocked');

        expect(nameField().disabled).toBe(true);
        expect(formText()).toContain('The Blocked label cannot be renamed');
        expect(deleteButton()!.hasAttribute('disabled')).toBe(true);
        // The current color is marked, and it is the red of Blocked: one swatch of the palette's own.
        expect(currentSwatch().map(swatch => swatch.getAttribute('aria-label'))).toEqual(['Red']);
        expect(swatches().map(swatch => swatch.getAttribute('aria-label'))).toEqual([
            'Red',
            'Indigo',
            'Cyan',
            'Green',
            'Yellow',
            'Orange',
            'Purple',
            'Gray',
        ]);
        // Nothing is changed yet, so nothing can be saved.
        expect(buttonNamed('Save', form())!.hasAttribute('disabled')).toBe(true);
    });

    it('recolors Blocked: only the color is sent, and the chips take the new color', async () => {
        await mountScreen({ prepare: window => window.openTask('t-34'), transport: daemon });
        await openPicker('CAR-34');
        await editLabel('Blocked');
        await act(async () => swatches()[1].click());

        expect(currentSwatch().map(swatch => swatch.getAttribute('aria-label'))).toEqual(['Indigo']);

        await save();

        expect(sentLabels()).toEqual([{ type: 'task.label.update', labelId: blocked, color: TASK_LABEL_COLORS[0] }]);
        expect(project().labelById.get(blocked)).toMatchObject({ name: 'Blocked', color: TASK_LABEL_COLORS[0] });
        // The form closes to the list.
        expect(options().length).toBe(5);
    });

    it('renames a label and recolors it in one save, and the chips of its tasks follow', async () => {
        await mountScreen({ prepare: window => window.openTask('t-23'), transport: daemon });
        await openPicker('CAR-23');
        await editLabel('Bug');
        await typeName('  Defect ');
        await act(async () => swatches()[3].click());
        await save();

        expect(sentLabels()).toEqual([
            { type: 'task.label.update', labelId: bug, name: 'Defect', color: TASK_LABEL_COLORS[2] },
        ]);
        expect(chipNames(sectionOf('CAR-23'))).toEqual(['Payments', 'Defect']);
    });

    it('says the daemon’s refusal in the form and stays: a name another label has', async () => {
        await mountScreen({ prepare: window => window.openTask('t-23'), transport: daemon });
        await openPicker('CAR-23');
        await editLabel('Bug');
        await typeName('DESIGN');
        await save();

        expect(form().querySelector('[role="alert"]')?.textContent).toBe('The space already has a label named Design');
        expect(project().labelById.get(bug)?.name).toBe('Bug');
    });

    it('marks a color that is none of the swatches, so the current one is always shown', async () => {
        await mountScreen({ prepare: window => window.openTask('t-23'), transport: daemon });
        await act(async () => {
            await page.store.command({ type: 'task.label.update', labelId: bug, color: '#123456' });
        });
        await draw();
        await openPicker('CAR-23');
        await editLabel('Bug');

        expect(swatches()).toHaveLength(9);
        expect(currentSwatch().map(swatch => swatch.getAttribute('aria-label'))).toEqual(['#123456']);
    });

    it('asks before it deletes, says how many tasks lose the label, and takes it off them', async () => {
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await openPicker('CAR-24');
        await editLabel('Design');

        // CAR-24, CAR-32 and CAR-35 are on the board; the archived CAR-38 is not one the window has read.
        expect(formText()).toContain('Deleting it takes it off 3 tasks');

        // The first press only asks.
        await act(async () => deleteButton()!.click());
        await draw();

        expect(sentLabels()).toEqual([]);

        await act(async () => deleteButton()!.click());
        await wait(0);
        await draw();

        expect(sentLabels()).toEqual([{ type: 'task.label.delete', labelId: design }]);
        expect(project().labelById.has(design)).toBe(false);
        expect(task('t-24').labelIds).toBeUndefined();
        expect(task('t-32').labelIds).toEqual([payments, bug]);
        // The picker is back on the list, without the label.
        expect(rowNames()).toEqual(['Blocked', 'Payments', 'Bug', LONG]);
        expect(chipNames(sectionOf('CAR-24'))).toEqual([]);
    });

    it('says no task carries a label that nothing has', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await act(async () => {
            await page.store.command({ type: 'task.label.create', projectId: FIXTURE_PROJECT_ID, name: 'Unused' });
        });
        await draw();
        await openPicker('CAR-28');
        await editLabel('Unused');

        expect(formText()).toContain('No task carries it');
    });

    it('says a refusal of a delete in the form, and the label stays', async () => {
        refuse = input => (input.type === 'task.label.delete' ? 'The label is in use elsewhere' : undefined);
        await mountScreen({ prepare: window => window.openTask('t-24'), transport: daemon });
        await openPicker('CAR-24');
        await editLabel('Bug');
        await act(async () => deleteButton()!.click());
        await draw();
        await act(async () => deleteButton()!.click());
        await wait(0);
        await draw();

        expect(form().querySelector('[role="alert"]')?.textContent).toBe('The label is in use elsewhere');
        expect(project().labelById.has(bug)).toBe(true);
    });

    it('goes back to the list when the label it shows is deleted from elsewhere', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await editLabel('Bug');
        await act(async () => {
            await page.store.command({ type: 'task.label.delete', labelId: bug });
        });
        await draw();

        expect(document.querySelector('[data-picker-popover] form')).toBeNull();
        expect(rowNames()).toEqual(['Blocked', 'Payments', 'Design', LONG]);
    });
});

/** Enter in the picker's field, as the key arrives to it. */
const enter = () =>
    act(
        async () =>
            void document
                .querySelector('[data-picker-popover] input')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    );

describe('Enter in the picker', () => {
    it('toggles the first label that matches, once', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await typeInPicker('bug');
        await enter();
        await wait(50);
        await draw();

        expect(updates()).toEqual([{ type: 'task.update', taskId: 't-28', labelIds: [bug] }]);
        expect(task('t-28').labelIds).toEqual([bug]);
    });

    it('makes the label of words that match none, and puts it on the task, once', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await typeInPicker('Research');
        await enter();
        await wait(50);
        await draw();

        expect(sentLabels()).toEqual([{ type: 'task.label.create', projectId: FIXTURE_PROJECT_ID, name: 'Research' }]);
        expect(updates()).toHaveLength(1);
        expect(chipNames(sectionOf('CAR-28'))).toEqual(['Research']);
    });
});

describe('the keys', () => {
    it('leave the detail panel’s own hotkeys alone while the picker is open: a letter typed in the field goes to the field', async () => {
        await mountScreen({ prepare: window => window.openTask('t-28'), transport: daemon });
        await openPicker('CAR-28');
        await typeInPicker('c');

        // `C` makes a task on the screen; in the picker it is text.
        expect(sent.filter(input => input.type === 'task.create')).toEqual([]);
        expect(ui().taskId).toBe('t-28');
    });
});
