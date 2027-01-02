// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { createUndoStack, type UndoStack } from '../../hotkeys/undo';
import { RootStore } from '../../stores';
import { sendWithUndo } from './taskUndo';

import type { CommandResult, TaskAssignee } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';
import type { KeyValueStorage } from '../../stores/storage';
import type { BackendTaskSource } from '../backends/taskSource';

const toasts = vi.hoisted(() => {
    let count = 0;
    const next = () => `toast-${++count}`;

    return {
        error: vi.fn<(options: { message: string }) => void>(),
        show: vi.fn<
            (options: { message: string; timeout?: number; action?: { label: string; onPress: () => void } }) => string
        >(next),
        success: vi.fn<(options: { message: string }) => string>(next),
        queue: { close: vi.fn<(key: string) => void>() },
    };
});

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

/*
 * What the panel sends: one `task.update` per edit, with the field it edits, through the store and the fixture daemon.
 * The fixture project (CAR-20 to CAR-37): CAR-24 In progress, CAR-26 To do and depends on CAR-24 and CAR-25; CAR-33 is inside CAR-32, which is inside CAR-31.
 */

const memoryStorage = (): KeyValueStorage => {
    const data: Record<string, string> = {};

    return { getItem: key => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
};

let root: RootStore;
let stack: UndoStack;
let daemon: FixtureTransport;
let sent: CommandInput[];
let refuse: (input: CommandInput) => string | undefined;

const settle = () => vi.advanceTimersByTimeAsync(0);
const project = () => root.selectedProject!;
const task = (taskId: string) => project().tasks.get(taskId)!;

const update = (taskId: string, changes: Partial<Extract<CommandInput, { type: 'task.update' }>>): CommandInput =>
    ({ type: 'task.update', taskId, ...changes }) as CommandInput;

/** Sends as the panel does and waits for the project to show the daemon's answer. */
async function edit(...inputs: CommandInput[]) {
    const results = await sendWithUndo(root, project(), inputs, stack);

    await settle();

    return results;
}

beforeEach(async () => {
    vi.useFakeTimers();
    sent = [];
    refuse = () => undefined;
    daemon = new FixtureTransport();
    stack = createUndoStack();
    toasts.error.mockClear();
    toasts.show.mockClear();
    toasts.success.mockClear();
    toasts.queue.close.mockClear();

    const transport = overrideTransport(daemon, {
        command: async input => {
            sent.push(input);

            const message = refuse(input);

            return message
                ? ({ ok: false, requestId: 'r', error: { code: 'invalid', message } } satisfies CommandResult)
                : daemon.command(input);
        },
    });

    root = new RootStore(transport, { storage: memoryStorage() });
    await root.load();
    await settle();
});

afterEach(() => {
    root.dispose();
    vi.useRealTimers();
});

describe('what is recorded', () => {
    it('records a rename with the previous title, and offers it as "Renamed CAR-24"', async () => {
        const was = task('t-24').title;

        await edit(update('t-24', { title: 'Booking form v2' }));

        expect(task('t-24').title).toBe('Booking form v2');
        expect(stack.entries.map(entry => entry.label)).toEqual(['Renamed CAR-24']);
        expect(toasts.show).toHaveBeenCalledWith({
            message: 'Renamed CAR-24',
            type: 'info',
            timeout: 5000,
            action: { label: 'Undo', onPress: expect.any(Function) },
        });

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-24').title).toBe(was);
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-24', title: was });
    });

    it('records a first priority with null as the previous one, and the undo clears it', async () => {
        await edit(update('t-25', { priority: 'urgent' }));

        expect(task('t-25').priority).toBe('urgent');
        expect(stack.entries.map(entry => entry.label)).toEqual(['Priority of CAR-25 changed']);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-25').priority).toBeUndefined();
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-25', priority: null });
    });

    it('records an estimate change with the previous size', async () => {
        await edit(update('t-24', { estimate: 'xl' }));
        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-24').estimate).toBe('m');
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-24', estimate: 'm' });
    });

    it('records the change in the project it was made in, and no other project can take it back', async () => {
        await edit(update('t-24', { title: 'Booking form v2' }));

        expect(stack.entries.map(entry => entry.scope)).toEqual([FIXTURE_PROJECT_ID]);
        expect(stack.canUndo('another-project')).toBe(false);

        const sentBefore = sent.length;

        expect(await stack.undoLatest('another-project')).toBe(false);
        expect(sent).toHaveLength(sentBefore);
        expect(task('t-24').title).toBe('Booking form v2');
    });

    it('records a description edit, an empty previous description included', async () => {
        expect(task('t-27').description).toBe('');

        await edit(update('t-27', { description: 'Cover glass and tyres.' }));

        expect(stack.entries.map(entry => entry.label)).toEqual(['Description of CAR-27 changed']);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-27').description).toBe('');
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-27', description: '' });
    });

    it('records a dependency change with the whole previous list, copied before the daemon changed the task', async () => {
        const was = [...task('t-26').dependsOn];

        await edit(update('t-26', { dependsOn: ['t-24'] }));

        expect(task('t-26').dependsOn).toEqual(['t-24']);
        expect(stack.entries.map(entry => entry.label)).toEqual(['Dependencies of CAR-26 changed']);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-26').dependsOn).toEqual(was);
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-26', dependsOn: was });
    });

    it('records the first references of a task with [] as the previous list, and the undo takes them all off', async () => {
        const price = { folderId: 'fld_car_rental', path: 'src/booking/price.ts' };

        expect(task('t-26').references).toBeUndefined();

        await edit(update('t-26', { references: [price] }));

        expect(task('t-26').references).toEqual([price]);
        expect(stack.entries.map(entry => entry.label)).toEqual(['Outputs of CAR-26 changed']);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        // An absent list would leave the references where they are: the command that takes them off says [].
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-26', references: [] });
        expect(task('t-26').references).toBeUndefined();
    });

    it('records a removed reference with the whole list before it, in its order', async () => {
        const [price, docs, plan] = [
            { folderId: 'fld_car_rental', path: 'src/booking/price.ts' },
            { folderId: 'fld_car_rental', path: 'docs/' },
            { folderId: 'fld_car_rental', path: '.briefback/plan.md' },
        ];

        await edit(update('t-26', { references: [price, docs, plan] }));
        await edit(update('t-26', { references: [price, plan] }));

        expect(task('t-26').references).toEqual([price, plan]);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-26', references: [price, docs, plan] });
        expect(task('t-26').references).toEqual([price, docs, plan]);
    });

    it('records nothing for a list that is the one the task has', async () => {
        const price = { folderId: 'fld_car_rental', path: 'src/booking/price.ts' };

        await edit(update('t-26', { references: [] }));
        await edit(update('t-26', { references: [price] }));
        await edit(update('t-26', { references: [{ ...price }] }));

        expect(stack.entries.map(entry => entry.label)).toEqual(['Outputs of CAR-26 changed']);
    });

    it('records the first labels of a task with [] as the previous list, and the undo takes them all off', async () => {
        expect(task('t-26').labelIds).toBeUndefined();

        await edit(update('t-26', { labelIds: ['lbl-car-bug'] }));

        expect(task('t-26').labelIds).toEqual(['lbl-car-bug']);
        expect(stack.entries.map(entry => entry.label)).toEqual(['Labels of CAR-26 changed']);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        // An absent list would leave the labels where they are: the command that takes them off says [].
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-26', labelIds: [] });
        expect(task('t-26').labelIds).toBeUndefined();
    });

    it('records a removed label with the whole list before it, in its order, and nothing for a list the task has', async () => {
        const [payments, bug, design] = ['lbl-car-payments', 'lbl-car-bug', 'lbl-car-design'];

        await edit(update('t-26', { labelIds: [payments, bug, design] }));
        await edit(update('t-26', { labelIds: [payments, bug, design] }));
        await edit(update('t-26', { labelIds: [design, payments] }));

        expect(stack.entries.map(entry => entry.label)).toEqual([
            'Labels of CAR-26 changed',
            'Labels of CAR-26 changed',
        ]);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-26', labelIds: [payments, bug, design] });
        expect(task('t-26').labelIds).toEqual([payments, bug, design]);
    });

    it('treats a different order of the same labels as a change, since the order they were put on is kept', async () => {
        await edit(update('t-26', { labelIds: ['lbl-car-bug', 'lbl-car-design'] }));
        await edit(update('t-26', { labelIds: ['lbl-car-design', 'lbl-car-bug'] }));

        expect(stack.entries).toHaveLength(2);
    });

    it('refuses to put back labels that were changed since, and does not touch the task', async () => {
        await edit(update('t-26', { labelIds: ['lbl-car-bug'] }));
        await daemon.command({ type: 'task.update', taskId: 't-26', labelIds: ['lbl-car-bug', 'lbl-car-design'] });
        await settle();
        sent.length = 0;

        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(sent).toEqual([]);
        expect(task('t-26').labelIds).toEqual(['lbl-car-bug', 'lbl-car-design']);
        expect(toasts.error).toHaveBeenCalledWith({ message: 'CAR-26 changed since, so this cannot be undone' });
    });

    it('records a move under another task with the previous parent, and puts a root back as a root with null', async () => {
        expect(task('t-26').parentId).toBeUndefined();

        await edit(update('t-26', { parentId: 't-35' }));

        expect(task('t-26').parentId).toBe('t-35');
        expect(stack.entries.map(entry => entry.label)).toEqual(['Parent of CAR-26 changed']);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        // An absent parentId would leave the task where it is: the command that detaches says null.
        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-26', parentId: null });
        expect('parentId' in task('t-26')).toBe(false);
    });

    it('records a detach with the parent the task left, and moves it back under that parent', async () => {
        expect(task('t-33').parentId).toBe('t-32');

        await edit(update('t-33', { parentId: null }));

        expect('parentId' in task('t-33')).toBe(false);
        expect(stack.entries.map(entry => entry.label)).toEqual(['Parent of CAR-33 changed']);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-33', parentId: 't-32' });
        expect(task('t-33').parentId).toBe('t-32');
    });

    it('records a move from one parent to another with the first one, and calls a move with a status change an update', async () => {
        await edit(update('t-34', { parentId: 't-35' }));
        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-34', parentId: 't-32' });

        await edit(update('t-34', { parentId: 't-36', statusId: 'review' }));

        expect(stack.entries.map(entry => entry.label)).toEqual(['CAR-34 updated']);
    });

    it('takes a detach of a root, and a parent sent unchanged, for no change: nothing is recorded and the command is sent all the same', async () => {
        await edit(update('t-24', { parentId: null }));
        await edit(update('t-33', { parentId: 't-32' }));

        expect(sent.map(input => input.type)).toEqual(['task.update', 'task.update']);
        expect(stack.canUndo(FIXTURE_PROJECT_ID)).toBe(false);
        expect(toasts.show).not.toHaveBeenCalled();
    });

    it('records nothing when the daemon refuses the move, and says why', async () => {
        const results = await edit(update('t-31', { parentId: 't-33' }));

        expect(results[0].ok).toBe(false);
        expect(toasts.error).toHaveBeenCalledWith({
            message: 'Task CAR-33 is inside CAR-31, so it cannot be its parent',
        });
        expect(stack.canUndo(FIXTURE_PROJECT_ID)).toBe(false);
        expect(task('t-31').parentId).toBeUndefined();
    });

    it('records only the fields that changed: a title sent unchanged next to a new status is not part of the undo', async () => {
        const { title } = task('t-24');

        await edit(update('t-24', { title, statusId: 'review' }));
        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(sent.at(-1)).toEqual({ type: 'task.update', taskId: 't-24', statusId: 'active' });
    });

    it('calls a change of several fields an update', async () => {
        await edit(update('t-24', { title: 'Booking form v2', statusId: 'review' }));

        expect(stack.entries.map(entry => entry.label)).toEqual(['CAR-24 updated']);
    });

    it('records one entry for several tasks, and says nothing of a status they do not share', async () => {
        await edit(update('t-26', { statusId: 'active' }), update('t-28', { statusId: 'todo' }));

        expect(stack.entries.map(entry => entry.label)).toEqual(['2 tasks moved']);
    });

    it('records nothing for an update that changes nothing, and sends it all the same', async () => {
        const { title, statusId } = task('t-24');

        await edit(update('t-24', { title, statusId }));

        expect(sent).toHaveLength(1);
        expect(stack.canUndo(FIXTURE_PROJECT_ID)).toBe(false);
        expect(toasts.show).not.toHaveBeenCalled();
    });

    it('records nothing for a command that is not an update, and passes its result on', async () => {
        const results = await edit({ type: 'task.delete', taskId: 't-30' });

        expect(results.map(result => result.ok)).toEqual([true]);
        expect(stack.canUndo(FIXTURE_PROJECT_ID)).toBe(false);
        expect(toasts.show).not.toHaveBeenCalled();
    });

    it('records nothing for a task the project does not know, whatever the daemon says', async () => {
        const results = await edit(update('t-nope', { title: 'Ghost' }));

        expect(results[0].ok).toBe(false);
        expect(stack.canUndo(FIXTURE_PROJECT_ID)).toBe(false);
    });

    it("records nothing and shows only the daemon's message when it refuses", async () => {
        refuse = () => 'The title is too long';

        const results = await edit(update('t-24', { title: 'x'.repeat(10) }));

        expect(results[0].ok).toBe(false);
        expect(toasts.error).toHaveBeenCalledWith({ message: 'The title is too long' });
        expect(stack.canUndo(FIXTURE_PROJECT_ID)).toBe(false);
        expect(toasts.show).not.toHaveBeenCalled();
        expect(task('t-24').title).not.toBe('x'.repeat(10));
    });
});

describe('assignees that can no longer be added', () => {
    const me = { kind: 'user' as const, id: 'me', name: 'Max' };
    const dana = { kind: 'user' as const, id: 'dana', name: 'Dana' };
    const writer = { kind: 'role' as const, id: 'writer', name: 'Writer' };

    /** A Space of a server, which refuses the whole list for one who is gone. */
    function cloud(...now: TaskAssignee[]) {
        const shown = task('t-24');
        runInAction(() => project().tasks.set(shown.id, { ...shown, assignees: now }));
        project().source = {
            assignees: [me],
            connection: { user: me },
            dispose: () => undefined,
            command: async (input: CommandInput) => {
                sent.push(input);
                if (input.type !== 'task.update') throw new Error('Not expected');
                const { assignees } = input;
                const held = task('t-24').assignees ?? [];
                if (assignees?.some(item => item.id !== me.id && !held.some(({ id }) => id === item.id)))
                    return { ok: false, requestId: 'r', error: { code: 'invalid', message: 'Refused' } };
                const next = { ...task('t-24'), ...(assignees && { assignees }) };
                runInAction(() => project().tasks.set(next.id, next));
                return { ok: true, requestId: 'r', data: {} };
            },
        } as unknown as BackendTaskSource;
    }

    it('puts back the others and names who was left out', async () => {
        cloud(me, dana, writer);
        await edit(update('t-24', { assignees: [] }));
        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(true);
        expect(task('t-24').assignees).toEqual([me]);
        expect(toasts.error.mock.calls).toEqual([
            [{ message: m.desktop_task_undo_assignees_left_out({ names: 'Dana, Writer' }) }],
        ]);
        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('keeps one who is still on the task, and sends nothing when nobody can be put back', async () => {
        cloud(me, dana, writer);
        await edit(update('t-24', { assignees: [me, dana] }));
        const before = sent.length;
        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(sent).toHaveLength(before);
        expect(task('t-24').assignees).toEqual([me, dana]);
        expect(toasts.error).toHaveBeenCalledWith({
            message: m.desktop_task_undo_assignees_left_out({ names: 'Writer' }),
        });
    });
});

describe('what an undo checks', () => {
    it('does not call a dependency list that someone only reordered a change', async () => {
        await edit(update('t-26', { dependsOn: ['t-24', 't-25', 't-27'] }));
        await daemon.command({ type: 'task.update', taskId: 't-26', dependsOn: ['t-27', 't-25', 't-24'] });
        await settle();

        expect(task('t-26').dependsOn).toEqual(['t-27', 't-25', 't-24']);
        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(true);
        expect(task('t-26').dependsOn).toEqual(['t-24', 't-25']);
    });

    it('refuses to put back a title that was edited since, and does not touch it', async () => {
        await edit(update('t-24', { title: 'Booking form v2' }));
        await daemon.command({ type: 'task.update', taskId: 't-24', title: 'Booking form v3' });
        await settle();
        sent.length = 0;

        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(sent).toEqual([]);
        expect(task('t-24').title).toBe('Booking form v3');
        expect(toasts.error).toHaveBeenCalledWith({ message: 'CAR-24 changed since, so this cannot be undone' });
    });

    it('refuses to put back a list whose links changed since', async () => {
        await edit(update('t-26', { dependsOn: ['t-24'] }));
        await daemon.command({ type: 'task.update', taskId: 't-26', dependsOn: ['t-24', 't-27'] });
        await settle();
        sent.length = 0;

        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(sent).toEqual([]);
        expect(task('t-26').dependsOn).toEqual(['t-24', 't-27']);
    });

    it('refuses to put back references that were changed since, and does not touch the task', async () => {
        const [price, docs] = [
            { folderId: 'fld_car_rental', path: 'src/booking/price.ts' },
            { folderId: 'fld_car_rental', path: 'docs/' },
        ];

        await edit(update('t-26', { references: [price] }));
        await daemon.command({ type: 'task.update', taskId: 't-26', references: [price, docs] });
        await settle();
        sent.length = 0;

        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(sent).toEqual([]);
        expect(task('t-26').references).toEqual([price, docs]);
        expect(toasts.error).toHaveBeenCalledWith({ message: 'CAR-26 changed since, so this cannot be undone' });
    });

    it('refuses to put back a link whose title was changed since', async () => {
        const url = 'https://github.com/acme/app/pull/7';

        await edit(update('t-26', { references: [{ kind: 'url', url }] }));
        await daemon.command({ type: 'task.update', taskId: 't-26', references: [{ kind: 'url', url, title: 'Fix' }] });
        await settle();

        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(task('t-26').references).toEqual([{ kind: 'url', url, title: 'Fix' }]);
    });

    it('refuses to put back a parent that was changed since, and does not touch the task', async () => {
        await edit(update('t-26', { parentId: 't-35' }));
        await daemon.command({ type: 'task.update', taskId: 't-26', parentId: 't-36' });
        await settle();
        sent.length = 0;

        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(sent).toEqual([]);
        expect(task('t-26').parentId).toBe('t-36');
        expect(toasts.error).toHaveBeenCalledWith({ message: 'CAR-26 changed since, so this cannot be undone' });
    });

    it('does not put back a parent over a task that was detached since: a root is not the parent the change gave it', async () => {
        await edit(update('t-26', { parentId: 't-35' }));
        await daemon.command({ type: 'task.update', taskId: 't-26', parentId: null });
        await settle();
        sent.length = 0;

        expect(await stack.undoLatest(FIXTURE_PROJECT_ID)).toBe(false);
        expect(sent).toEqual([]);
    });

    it("keeps the entry's own toast in step: the offer is replaced by the next change's, and closed when its entry is undone", async () => {
        await edit(update('t-24', { title: 'Booking form v2' }));

        const first = toasts.show.mock.results[0].value;

        await edit(update('t-24', { title: 'Booking form v3' }));

        expect(toasts.queue.close).toHaveBeenCalledWith(first);

        const second = toasts.show.mock.results[1].value;

        await stack.undoLatest(FIXTURE_PROJECT_ID);

        expect(toasts.queue.close).toHaveBeenCalledWith(second);
        expect(toasts.success).toHaveBeenCalledWith({ message: 'Undone: Renamed CAR-24' });
    });

    it('presses Undo on an older toast without taking back the newer change first', async () => {
        await edit(update('t-24', { title: 'Booking form v2' }));

        const [{ action }] = toasts.show.mock.calls[0];

        await edit(update('t-27', { description: 'Cover glass.' }));
        action!.onPress();
        await settle();

        expect(task('t-24').title).not.toBe('Booking form v2');
        expect(task('t-27').description).toBe('Cover glass.');
        expect(stack.entries.map(entry => entry.label)).toEqual(['Description of CAR-27 changed']);
    });
});

describe('a run of description edits', () => {
    const description = (text: string) => update('t-35', { description: text });
    const original = () => task('t-35').description;

    it('is one entry while the offer to undo is on screen: the later edits join the first, which keeps what the description was before it', async () => {
        const was = original();
        const ticked = was.replace('- [ ] Refund part of a booking', '- [x] Refund part of a booking');
        const both = ticked.replace('- [ ] Tell the person by email', '- [x] Tell the person by email');

        await edit(description(ticked));
        await vi.advanceTimersByTimeAsync(2000);
        await edit(description(both));

        expect(task('t-35').description).toBe(both);
        expect(stack.entries.map(entry => entry.label)).toEqual(['Description of CAR-35 changed']);

        // The offer is made again, and the one it replaces is closed.
        expect(toasts.show).toHaveBeenCalledTimes(2);
        expect(toasts.queue.close).toHaveBeenCalledWith(toasts.show.mock.results[0].value);

        sent.length = 0;
        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-35').description).toBe(was);
        expect(sent).toEqual([{ type: 'task.update', taskId: 't-35', description: was }]);
        expect(stack.entries).toEqual([]);
        expect(toasts.queue.close).toHaveBeenCalledWith(toasts.show.mock.results[1].value);
    });

    it('stays joined for as long as each edit comes within the window of the one before it', async () => {
        const was = original();

        for (const step of ['one', 'two', 'three', 'four']) {
            await edit(description(`${was}\n\n${step}`));
            await vi.advanceTimersByTimeAsync(3000);
        }

        expect(stack.entries).toHaveLength(1);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-35').description).toBe(was);
    });

    it('starts a new entry once the window has passed', async () => {
        await edit(description('First.'));
        await vi.advanceTimersByTimeAsync(5000);
        await edit(description('Second.'));

        expect(stack.entries).toHaveLength(2);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-35').description).toBe('First.');
    });

    it('does not join the description of another task, nor an edit after another change', async () => {
        await edit(description('First.'));
        await edit(update('t-27', { description: 'Other task.' }));
        await edit(description('Second.'));

        expect(stack.entries).toHaveLength(3);

        await edit(update('t-35', { title: 'Refunds' }));
        await edit(description('Third.'));

        expect(stack.entries).toHaveLength(5);
    });

    it('does not join an entry that was undone already', async () => {
        await edit(description('First.'));
        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();
        await edit(description('Second.'));

        expect(stack.entries).toHaveLength(1);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-35').description).toBe(original());
        expect(task('t-35').description).not.toBe('First.');
    });

    it('does not join an edit that starts from a text someone else wrote in between, so one undo does not take their text away', async () => {
        const was = original();

        await edit(description('First.'));
        await daemon.command({ type: 'task.update', taskId: 't-35', description: 'An agent wrote this.' });
        await settle();
        await edit(description('Second.'));

        expect(stack.entries).toHaveLength(2);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        // The agent's text is what the edit started from, and what it comes back to; the person's first edit is still its own step.
        expect(task('t-35').description).toBe('An agent wrote this.');
        expect(task('t-35').description).not.toBe(was);
        expect(stack.entries).toHaveLength(1);
    });

    it('joins an edit that was sent before the project showed the one before it, which still starts from a text the entry has held', async () => {
        const was = original();

        // Both read the description as it is now, as two saves in a row do when the daemon's event comes after its reply.
        await Promise.all([edit(description('First.')), edit(description('Second.'))]);

        expect(stack.entries).toHaveLength(1);

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-35').description).toBe(was);
    });

    it('refuses to put back a description that was changed by someone else since, and says so', async () => {
        const was = original();

        await edit(description('First.'));
        await edit(description('Second.'));
        await daemon.command({ type: 'task.update', taskId: 't-35', description: 'An agent wrote this.' });
        await settle();

        await stack.undoLatest(FIXTURE_PROJECT_ID);
        await settle();

        expect(task('t-35').description).toBe('An agent wrote this.');
        expect(task('t-35').description).not.toBe(was);
        expect(toasts.error).toHaveBeenCalledWith({ message: 'CAR-35 changed since, so this cannot be undone' });
    });
});
