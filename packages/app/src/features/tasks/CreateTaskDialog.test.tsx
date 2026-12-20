// @vitest-environment happy-dom

import { LOCAL_TASK_ASSIGNEE_ID } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { RootStore } from '../../stores';
import { openCreateTask } from './CreateTaskDialog';
import { lateTaskEvents, memoryStorage } from './screenHarness';
import { emptyDraft } from './taskDraft';

import type { CommandInput } from '../../daemon/transport';

const modal = vi.hoisted(() => ({
    create: vi.fn<(options: { component: unknown }) => void>(),
    cancel: vi.fn<() => void>(),
    setDismissable: vi.fn<(dismissable: boolean) => void>(),
}));

// `Modal` itself cannot load under the desktop's Vitest (decorators): the dialog's form is drawn from the options it was given.
vi.mock('@clowdy/components/Modal', () => ({
    Modal: { create: modal.create },
    useModalContext: () => ({ modal: { cancel: modal.cancel, setDismissable: modal.setDismissable } }),
}));

const toasts = vi.hoisted(() => ({
    error: vi.fn<(options: { title?: string; message?: string }) => void>(),
    info: vi.fn<(options: { message?: string }) => void>(),
    success: vi.fn<(options: { message?: string }) => void>(),
}));

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let sent: CommandInput[];
let late: ReturnType<typeof lateTaskEvents>;
/** The titles the daemon refuses to make, as a refusal of its own. */
let refused: Set<string>;
let storage: ReturnType<typeof memoryStorage>;

beforeEach(async () => {
    sent = [];
    refused = new Set();
    storage = memoryStorage();
    late = lateTaskEvents();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);

    const base = new FixtureTransport();

    root = new RootStore(
        overrideTransport(late.wrap(base), {
            command: async input => {
                sent.push(input);

                if (input.type === 'task.create' && refused.has(input.title))
                    return { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Too deep' } };

                return base.command(input);
            },
        }),
        { storage }
    );
    await root.load();
});

afterEach(() => {
    act(() => reactRoot.unmount());
    root.dispose();
    container.remove();
    modal.create.mockClear();
    modal.cancel.mockClear();
    modal.setDismissable.mockClear();
    toasts.error.mockClear();
    toasts.info.mockClear();
    toasts.success.mockClear();
    document.body.querySelectorAll('[data-modal-clickout-layer], [role="listbox"]').forEach(layer => layer.remove());
});

const emptyTaskDraft = () => emptyDraft(root.selectedProject!.statuses);

/** Opens the dialog the way a screen does and draws its form. */
async function open(parentId?: string) {
    const project = root.selectedProject!;

    openCreateTask({ root, project, ui: root.ui.forProject(FIXTURE_PROJECT_ID), parentId });

    // A dialog is built new each time it opens, so the one before it is gone and keeps no state.
    await act(async () => reactRoot.render(null));
    await act(async () => reactRoot.render(modal.create.mock.calls[0][0].component as never));
}

const pointer = {
    bubbles: true,
    cancelable: true,
    pointerId: 1,
    pointerType: 'mouse',
    button: 0,
    width: 1,
    height: 1,
    pressure: 0.5,
    detail: 1,
};

/** A press on a control of the page, as React Aria listens for it. */
const press = (element: Element) =>
    act(async () => {
        element.dispatchEvent(new PointerEvent('pointerdown', pointer));
        element.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        element.dispatchEvent(new PointerEvent('pointerup', pointer));
        element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
    });

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 60));
    });

/** The path in the window's head: `Tasks › New task`, or the parent's key and `New sub-task`. */
const path = () => container.querySelector('nav[aria-label="Path"]')!.textContent;

const button = (name: string, within: ParentNode = container) =>
    [...within.querySelectorAll<HTMLButtonElement>('button')].find(candidate => candidate.textContent === name)!;

/** Types into a title field: the window's, or the one of the sub-task card. */
async function typeTitle(title: string, within: ParentNode = container) {
    const field = within.querySelector<HTMLInputElement>('input[aria-label="Title"]')!;

    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, title);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

/** `Cmd+Enter` on an element of a composer. */
const commandEnter = (target: Element) =>
    act(async () => {
        target.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })
        );
    });

/** Types a title and creates the task with `Cmd+Enter`, waiting for the daemon's answers. */
async function submit(title: string) {
    await typeTitle(title);
    await commandEnter(container.querySelector('input[aria-label="Title"]')!);
    await settle();
}

describe('the New task dialog', () => {
    it('names the task a new task goes inside in its path, and says Tasks for a task of the roots', async () => {
        await open('t-31');

        expect(path()).toBe('CAR-31New sub-task');

        modal.create.mockClear();
        await open();

        expect(path()).toBe('TasksNew task');
    });

    it('sends the parent with the new task, and opens the task it made', async () => {
        await open('t-31');
        await submit('Retry a failed payment');

        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({
            type: 'task.create',
            projectId: FIXTURE_PROJECT_ID,
            title: 'Retry a failed payment',
            parentId: 't-31',
        });

        const created = root.selectedProject!.taskList.find(task => task.title === 'Retry a failed payment')!;

        expect(created.parentId).toBe('t-31');
        expect(root.ui.forProject(FIXTURE_PROJECT_ID).taskId).toBe(created.id);
        expect(modal.cancel).toHaveBeenCalled();
    });

    it('says nothing about a parent, and sends none, for a task of the roots', async () => {
        await open();
        await submit('A task of the roots');

        expect(path()).toBe('TasksNew task');
        expect(sent[0]).toMatchObject({ type: 'task.create', title: 'A task of the roots' });
        expect(sent[0]).not.toHaveProperty('parentId', expect.anything());
        expect(
            root.selectedProject!.taskList.find(task => task.title === 'A task of the roots')?.parentId
        ).toBeUndefined();
    });

    it('shows what the daemon refused and stays open, for a parent that is gone', async () => {
        await open('t-gone');
        await submit('Orphan');

        expect(container.querySelector('[role="alert"]')?.textContent).toBeTruthy();
        expect(modal.cancel).not.toHaveBeenCalled();
        // No key for a parent the project does not hold.
        expect(path()).toBe('TasksNew task');
    });

    it('leaves the scope where it is for a task made inside it, and moves it to the roots for a task made outside it, so the new task shows', async () => {
        const window = root.ui.forProject(FIXTURE_PROJECT_ID);

        window.setTasksScope('t-31');
        await open('t-31');
        await submit('Inside the scope');

        expect(window.tasksScope).toBe('t-31');

        modal.create.mockClear();
        await open();
        await submit('Outside the scope');

        expect(window.tasksScope).toBeNull();
        expect(window.taskId).toBe(root.selectedProject!.taskList.find(task => task.title === 'Outside the scope')!.id);
    });

    describe("when the daemon's event comes after the reply, so the project does not hold the new task yet", () => {
        const made = (title: string) => root.selectedProject!.taskList.find(task => task.title === title);

        it('keeps the scope for a task made inside it, opens the task, and shows it once the event is in', async () => {
            const window = root.ui.forProject(FIXTURE_PROJECT_ID);

            window.setTasksScope('t-31');
            late.hold();
            await open('t-31');
            await submit('Inside, and late');

            expect(made('Inside, and late')).toBeUndefined();
            expect(window.taskId).not.toBeNull();
            expect(window.tasksScope).toBe('t-31');

            await late.release();

            expect(window.taskId).toBe(made('Inside, and late')!.id);
            expect(window.tasksScope).toBe('t-31');
        });

        it('moves the scope to the roots for a task made outside it, at once, and not after the event', async () => {
            const window = root.ui.forProject(FIXTURE_PROJECT_ID);

            window.setTasksScope('t-31');
            late.hold();
            await open();
            await submit('Outside, and late');

            expect(made('Outside, and late')).toBeUndefined();
            expect(window.tasksScope).toBeNull();

            await late.release();

            expect(window.taskId).toBe(made('Outside, and late')!.id);
            expect(window.tasksScope).toBeNull();
        });

        it('moves a board of one level to the task a deeper task is made in, which is where its card is', async () => {
            const window = root.ui.forProject(FIXTURE_PROJECT_ID);

            window.setTasksScope('t-31');
            late.hold();
            await open('t-32');
            await submit('Deeper, and late');

            expect(window.tasksScope).toBe('t-32');

            await late.release();

            expect(made('Deeper, and late')!.parentId).toBe('t-32');
            expect(window.tasksScope).toBe('t-32');
        });
    });
});

describe('the Parent pill of the New task dialog', () => {
    const field = () => container.querySelector<HTMLButtonElement>('button[aria-label^="Parent,"]')!;
    const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    const option = (name: string) => options().find(candidate => candidate.textContent?.includes(name))!;

    async function pickParent(name: string) {
        await press(field());
        await settle();
        await press(option(name));
        await settle();
    }

    afterEach(() => {
        document.body
            .querySelectorAll('[data-modal-clickout-layer], [role="listbox"]')
            .forEach(layer => layer.remove());
    });

    it('starts on the parent the dialog was opened for, and on "No parent" for a task of the roots', async () => {
        await open('t-31');

        expect(field().textContent).toContain('CAR-31');
        expect(field().textContent).toContain('Payments');

        modal.create.mockClear();
        await open();

        expect(field().getAttribute('aria-label')).toBe('Parent, None');
    });

    it('creates a task assigned to Me from the new task form', async () => {
        await open();
        await press(container.querySelector<HTMLButtonElement>('button[aria-label^="Assignee,"]')!);
        await settle();
        await press(option('Me'));
        await settle();
        await submit('Owned by me');
        expect(sent[0]).toMatchObject({ type: 'task.create', assigneeUserId: LOCAL_TASK_ASSIGNEE_ID });
        expect(root.selectedProject!.taskList.find(task => task.title === 'Owned by me')?.assigneeUserId).toBe(
            LOCAL_TASK_ASSIGNEE_ID
        );
    });

    it('creates a task assigned to a named AI member', async () => {
        const project = root.selectedProject!;
        const member = {
            id: 'ai_00000000-0000-4000-8000-000000000001',
            name: 'Maya',
            role: 'Marketing',
            instructions: 'Draft campaigns',
        };
        await act(async () => {
            await root.command({ type: 'project.update', projectId: project.id, aiMember: member });
        });
        await settle();
        sent.length = 0;
        await open();
        await press(container.querySelector<HTMLButtonElement>('button[aria-label^="Assignee,"]')!);
        await settle();
        await press(option('Maya'));
        await settle();
        await submit('Campaign');
        expect(sent[0]).toMatchObject({ type: 'task.create', assigneeUserId: member.id });
        expect(root.selectedProject!.taskList.find(task => task.title === 'Campaign')?.assigneeUserId).toBe(member.id);
    });

    it('lists "No parent" first and then every task that has room for another level, whichever level it is on', async () => {
        await open();
        await press(field());
        await settle();

        expect(options()[0].textContent).toBe('No parent');
        // CAR-33 is level 3: a new task goes under it at level 4.
        expect(options().some(candidate => candidate.textContent?.includes('CAR-33'))).toBe(true);
        expect(options().some(candidate => candidate.textContent?.includes('CAR-24'))).toBe(true);
    });

    it('does not list a task at the last level, which has no room for another', async () => {
        // CAR-33 is level 3; five more under it make Level 8, the last level the daemon allows.
        let parentId = 't-33';

        for (let level = 4; level <= 8; level++) {
            const result = await root.command({
                type: 'task.create',
                projectId: FIXTURE_PROJECT_ID,
                title: `Level ${level}`,
                parentId,
            });

            parentId = (result as { ok: true; data: { task: { id: string } } }).data.task.id;
        }

        await open();
        await press(field());
        await settle();

        expect(options().some(candidate => candidate.textContent?.includes('Level 7'))).toBe(true);
        expect(options().some(candidate => candidate.textContent?.includes('Level 8'))).toBe(false);
    });

    it('changes the parent: the path follows it, and the task is made there, in a screen that moves to show it', async () => {
        const window = root.ui.forProject(FIXTURE_PROJECT_ID);

        await open('t-31');
        await pickParent('CAR-24');

        expect(field().textContent).toContain('CAR-24');
        expect(path()).toBe('CAR-24New sub-task');

        await submit('Moved over');

        expect(sent[0]).toMatchObject({ type: 'task.create', title: 'Moved over', parentId: 't-24' });
        expect(root.selectedProject!.taskList.find(task => task.title === 'Moved over')?.parentId).toBe('t-24');
        // At the roots, a board of one level has no card for it, so the screen goes to the task it is in.
        expect(window.tasksScope).toBe('t-24');
    });

    it('clears the parent with "No parent", which makes a task of the roots', async () => {
        const window = root.ui.forProject(FIXTURE_PROJECT_ID);

        window.setTasksScope('t-31');
        await open('t-31');
        await pickParent('No parent');

        expect(field().getAttribute('aria-label')).toBe('Parent, None');
        expect(path()).toBe('TasksNew task');

        await submit('Made a root');

        expect(sent[0]).toMatchObject({ type: 'task.create', title: 'Made a root' });
        expect(sent[0]).not.toHaveProperty('parentId', expect.anything());
        expect(root.selectedProject!.taskList.find(task => task.title === 'Made a root')?.parentId).toBeUndefined();
        expect(window.tasksScope).toBeNull();
    });

    it('gives a task of the roots a parent', async () => {
        await open();
        await pickParent('CAR-31');

        expect(path()).toBe('CAR-31New sub-task');

        await submit('Under Payments');

        expect(sent[0]).toMatchObject({ type: 'task.create', title: 'Under Payments', parentId: 't-31' });
        expect(root.selectedProject!.taskList.find(task => task.title === 'Under Payments')?.parentId).toBe('t-31');
    });
});

describe('the New task composer', () => {
    const card = () => container.querySelector<HTMLElement>('[aria-label="New sub-task"]');
    const drafts = () =>
        [...container.querySelectorAll<HTMLElement>('[aria-label="Sub-tasks to create"] [role="row"]')].map(
            row => row.textContent
        );

    /** Opens the sub-task card, writes a title in it and adds it with its button. */
    async function addSubtask(title: string) {
        if (!card()) await press(button('Add'));

        await typeTitle(title, card()!);
        await press(button('Add sub-task', card()!));
    }

    it('creates from its button, which stays off until there is a title', async () => {
        await open();

        expect(button('Create task').disabled).toBe(true);

        await typeTitle('From the button');
        await press(button('Create task'));
        await settle();

        expect(sent).toEqual([expect.objectContaining({ type: 'task.create', title: 'From the button' })]);
        expect(modal.cancel).toHaveBeenCalled();
    });

    it('lists the sub-tasks written in the card, and makes them inside the new task, in order, after it', async () => {
        await open();
        await addSubtask('First step');
        // Cmd+Enter in the card adds the sub-task, and does not create the task.
        await typeTitle('Second step', card()!);
        await commandEnter(card()!.querySelector('input')!);
        await addSubtask('Dropped step');

        expect(drafts()).toEqual(['First step', 'Second step', 'Dropped step']);
        expect(sent).toEqual([]);

        await press(container.querySelector('button[aria-label="Remove Dropped step"]')!);

        expect(drafts()).toEqual(['First step', 'Second step']);

        await submit('Parent of two');

        const parent = root.selectedProject!.taskList.find(task => task.title === 'Parent of two')!;

        expect(sent.map(input => input.type === 'task.create' && [input.title, input.parentId])).toEqual([
            ['Parent of two', undefined],
            ['First step', parent.id],
            ['Second step', parent.id],
        ]);
        expect(modal.cancel).toHaveBeenCalled();
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('closes the card on Escape and leaves the window open', async () => {
        await open();
        await press(button('Add'));
        await act(async () => {
            card()!
                .querySelector('input')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });

        expect(card()).toBeNull();
        expect(modal.cancel).not.toHaveBeenCalled();
    });

    it('says plainly which sub-tasks were not made, and still makes the rest', async () => {
        refused.add('Refused step');
        await open();
        await addSubtask('Made step');
        await addSubtask('Refused step');
        await submit('Parent with a refusal');

        expect(root.selectedProject!.taskList.some(task => task.title === 'Made step')).toBe(true);
        expect(toasts.error).toHaveBeenCalledWith({
            title: '1 of 2 sub-tasks were not created',
            message: 'Refused step: Too deep',
        });
    });

    it('stays open and empty after Create with Create more on, keeping the properties', async () => {
        await open('t-31');
        await press(container.querySelector('[role="switch"]') ?? container.querySelector('input[type="checkbox"]')!);
        await addSubtask('A step');
        await submit('First of many');

        expect(modal.cancel).not.toHaveBeenCalled();
        expect(container.querySelector<HTMLInputElement>('input[aria-label="Title"]')!.value).toBe('');
        expect(drafts()).toEqual([]);
        expect(path()).toBe('CAR-31New sub-task');
        expect(toasts.success).toHaveBeenCalledWith({ message: expect.stringMatching(/^Created CAR-\d+$/) });

        await submit('Second of many');

        expect(sent.filter(input => input.type === 'task.create' && input.parentId === 't-31')).toHaveLength(2);
    });

    it('lists the files picked with Attach files, and uploads them to the task once it is made', async () => {
        const upload = vi.spyOn(root.transport, 'uploadTaskAttachment');

        await open();

        const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
        const pick = (names: string[]) =>
            act(async () => {
                Object.defineProperty(input, 'files', {
                    configurable: true,
                    value: names.map(name => new File(['x'], name, { type: 'text/plain' })),
                });
                input.dispatchEvent(new Event('change', { bubbles: true }));
            });

        await pick(['plan.md', 'notes.txt']);
        await pick(['extra.txt']);

        const files = () =>
            [...container.querySelectorAll('[aria-label="Files to attach"] [role="row"]')].map(row => row.textContent);

        expect(files()).toEqual(['plan.md1 B', 'notes.txt1 B', 'extra.txt1 B']);

        await press(container.querySelector('button[aria-label="Remove notes.txt"]')!);

        expect(files()).toEqual(['plan.md1 B', 'extra.txt1 B']);

        await submit('With files');

        const created = root.selectedProject!.taskList.find(task => task.title === 'With files')!;

        expect(upload.mock.calls.map(([taskId, file]) => [taskId, file.name])).toEqual([
            [created.id, 'plan.md'],
            [created.id, 'extra.txt'],
        ]);
        expect(toasts.error).not.toHaveBeenCalled();
    });

    describe('drafts', () => {
        const store = () => root.ui.forProject(FIXTURE_PROJECT_ID).taskDraft;
        /** The window as the last `openCreateTask` made it, with the close it runs however it goes. */
        const windowOptions = () =>
            modal.create.mock.calls.findLast(
                ([options]) => (options as { ariaLabel?: string }).ariaLabel
            )![0] as unknown as {
                onClose: () => void;
            };
        /** The window goes: an outside click, Escape on an empty window, or the form's own `modal.cancel()`. */
        const closeWindow = () => act(async () => windowOptions().onClose());
        const confirmation = () =>
            modal.create.mock.calls
                .map(([options]) => (options.component as { props: Record<string, unknown> }).props)
                .find(props => props.title === 'Save to drafts?') as
                | {
                      message: string;
                      confirmLabel: string;
                      onConfirm: () => void;
                      secondaryAction: { label: string; onPress: () => void };
                  }
                | undefined;
        const escape = () =>
            act(async () => {
                container
                    .querySelector('input[aria-label="Title"]')!
                    .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            });
        const title = () => container.querySelector<HTMLInputElement>('input[aria-label="Title"]')!.value;

        it('closes an empty window with nothing to keep, and shows no Save as draft', async () => {
            await open();

            expect(button('Save as draft')).toBeUndefined();

            await press(container.querySelector('button[aria-label="Close"]')!);
            await closeWindow();

            expect(confirmation()).toBeUndefined();
            expect(store().saved).toBeNull();
        });

        it('saves the draft and closes with Save as draft', async () => {
            await open();
            await typeTitle('Half written');
            await press(button('Save as draft'));

            expect(modal.cancel).toHaveBeenCalledTimes(1);

            await closeWindow();

            expect(store().saved).toMatchObject({ openedFor: null, draft: { title: 'Half written' } });
        });

        it('saves the draft without a question on an outside click', async () => {
            await open();
            await typeTitle('Clicked away');
            await closeWindow();

            expect(confirmation()).toBeUndefined();
            expect(store().saved?.draft.title).toBe('Clicked away');
        });

        it('asks on Close: Save keeps the draft', async () => {
            await open();
            await typeTitle('Keep me');
            await press(container.querySelector('button[aria-label="Close"]')!);

            expect(confirmation()).toMatchObject({
                message: 'You can finish this task later from your drafts',
                confirmLabel: 'Save',
                secondaryAction: { label: 'Discard' },
            });

            act(() => confirmation()!.onConfirm());
            await closeWindow();

            expect(store().saved?.draft.title).toBe('Keep me');
        });

        it('asks on Escape: Discard throws the draft away, the one it came back from too', async () => {
            store().save(
                { openedFor: null, draft: { ...emptyTaskDraft(), title: 'Old' }, subtasks: [], card: null },
                []
            );
            await open();
            await escape();

            expect(confirmation()).toBeDefined();

            act(() => confirmation()!.secondaryAction.onPress());

            expect(modal.cancel).toHaveBeenCalledTimes(1);

            await closeWindow();

            expect(store().saved).toBeNull();
        });

        it('leaves the window open on Cancel, which the confirmation itself closes', async () => {
            await open();
            await typeTitle('Still here');
            await press(container.querySelector('button[aria-label="Close"]')!);

            expect(confirmation()).toBeDefined();
            expect(modal.cancel).not.toHaveBeenCalled();
            expect(store().saved).toBeNull();
        });

        it('brings the draft back, sub-tasks and all, when the window opens again', async () => {
            await open();
            await typeTitle('Back again');
            await press(button('Add'));
            await typeTitle('A step', container.querySelector('[aria-label="New sub-task"]')!);
            await press(button('Add sub-task'));
            await typeTitle('Half a step', container.querySelector('[aria-label="New sub-task"]')!);
            await closeWindow();

            modal.create.mockClear();
            await open();

            expect(title()).toBe('Back again');
            expect(
                [...container.querySelectorAll('[aria-label="Sub-tasks to create"] [role="row"]')].map(
                    row => row.textContent
                )
            ).toEqual(['A step']);
            expect(
                container.querySelector<HTMLInputElement>('[aria-label="New sub-task"] input[aria-label="Title"]')!
                    .value
            ).toBe('Half a step');
        });

        it('clears the draft once the task is created', async () => {
            store().save(
                { openedFor: null, draft: { ...emptyTaskDraft(), title: 'Made' }, subtasks: [], card: null },
                []
            );
            await open();
            await act(async () => {
                container
                    .querySelector('input[aria-label="Title"]')!
                    .dispatchEvent(
                        new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true })
                    );
            });
            await settle();
            await closeWindow();

            expect(sent[0]).toMatchObject({ type: 'task.create', title: 'Made' });
            expect(store().saved).toBeNull();
        });

        it('keeps a draft to the parent it was written for', async () => {
            await open();
            await typeTitle('At the roots');
            await closeWindow();

            modal.create.mockClear();
            await open('t-31');

            expect(title()).toBe('');

            // An empty window for another parent leaves the roots' draft alone.
            await closeWindow();

            expect(store().saved?.draft.title).toBe('At the roots');

            modal.create.mockClear();
            await open('t-31');
            await typeTitle('Inside Payments');
            await closeWindow();

            modal.create.mockClear();
            await open();

            expect(title()).toBe('');

            modal.create.mockClear();
            await open('t-31');

            expect(title()).toBe('Inside Payments');
            expect(path()).toBe('CAR-31New sub-task');
        });

        it('keeps the draft across a reload of the window state', async () => {
            await open();
            await typeTitle('Survives');
            await closeWindow();

            const reloaded = new RootStore(new FixtureTransport(), { storage });

            await reloaded.load();

            expect(reloaded.ui.forProject(FIXTURE_PROJECT_ID).taskDraft.saved?.draft.title).toBe('Survives');
            reloaded.dispose();
        });

        it('says once that picked files were not kept, for a draft read after a restart', async () => {
            storage.setItem(
                `clowdy:ui:${FIXTURE_PROJECT_ID}:task-draft`,
                JSON.stringify({
                    openedFor: null,
                    draft: { ...emptyTaskDraft(), title: 'Had files' },
                    subtasks: [],
                    card: null,
                    hadFiles: true,
                })
            );

            const reloaded = new RootStore(new FixtureTransport(), { storage });

            await reloaded.load();
            openCreateTask({
                root: reloaded,
                project: reloaded.selectedProject!,
                ui: reloaded.ui.forProject(FIXTURE_PROJECT_ID),
            });
            await act(async () => reactRoot.render(null));
            await act(async () => reactRoot.render(modal.create.mock.calls.at(-1)![0].component as never));

            expect(title()).toBe('Had files');
            expect(toasts.info).toHaveBeenCalledWith({ message: 'Attached files were not kept with the draft' });
            reloaded.dispose();
        });
    });

    it('sends the priority and the estimate picked in the pills', async () => {
        await open();
        await press(container.querySelector('button[aria-label^="Priority,"]')!);
        await settle();
        await act(async () => {
            document
                .querySelector('[data-picker-popover] input')!
                .dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }));
        });
        await settle();
        await press(container.querySelector('button[aria-label^="Estimate,"]')!);
        await settle();
        await press([...document.querySelectorAll('[role="option"]')].find(option => option.textContent === 'XL')!);
        await settle();

        expect(container.querySelector('button[aria-label^="Priority,"]')!.textContent).toBe('High');

        await submit('Sized');

        expect(sent[0]).toMatchObject({ type: 'task.create', title: 'Sized', priority: 'high', estimate: 'xl' });
        expect(root.selectedProject!.taskList.find(task => task.title === 'Sized')).toMatchObject({
            priority: 'high',
            estimate: 'xl',
        });
    });
});
