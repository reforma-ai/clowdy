import {
    BLOCKED_LABEL,
    BLOCKED_LABEL_COLOR,
    MAX_TASK_LABEL_NAME,
    TASK_LABEL_COLORS,
    type TaskLabel,
} from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_LABELS, FIXTURE_PERSONAL_PROJECT_ID, FIXTURE_PROJECT_ID } from './fixtureData';
import { FixtureTransport } from './fixtureTransport';

import type { ClowdyEvent, CommandResult, Task } from '@clowdy/protocol';
import type { CommandInput } from './transport';

/*
 * The fixture daemon must behave as the real one for task labels (`apps/daemon/test/task-labels.test.ts` has the originals): the checks, the messages and the events in their order.
 */

beforeEach(() => {
    vi.useFakeTimers();
});

afterEach(() => {
    vi.useRealTimers();
});

async function connected() {
    const transport = new FixtureTransport();
    const { cursor } = await transport.getRootSnapshot();
    const events: ClowdyEvent[] = [];

    transport.subscribe(
        cursor,
        event => events.push(event),
        () => undefined
    );
    await vi.advanceTimersByTimeAsync(0);

    const send = async <T = Record<string, unknown>>(command: CommandInput) => {
        const result = await transport.command(command);

        await vi.advanceTimersByTimeAsync(0);

        return result as CommandResult<T>;
    };
    const labels = async (projectId = FIXTURE_PROJECT_ID) => (await transport.getProjectSnapshot(projectId)).labels;
    const label = async (name: string) => (await labels()).find(candidate => candidate.name === name) as TaskLabel;
    const task = async (id: string) => (await transport.getTaskDetail(id)).task;
    /** The events since the last call, as `type` or `type:id`, so a test reads the order. */
    const seen = () => {
        const names = events.map(event => {
            const { data } = event;

            if (data.type === 'task.upserted') return `task.upserted:${data.task.key}`;

            if (data.type === 'task.label.upserted') return `task.label.upserted:${data.label.name}`;

            if (data.type === 'task.label.deleted') return `task.label.deleted:${data.labelId}`;

            return data.type;
        });

        events.length = 0;

        return names;
    };

    return { transport, events, send, labels, label, task, seen };
}

const refusal = (result: CommandResult) =>
    result.ok ? undefined : { code: result.error.code, message: result.error.message };

const make = (
    name: string,
    rest: Partial<Extract<CommandInput, { type: 'task.label.create' }>> = {}
): CommandInput => ({
    type: 'task.label.create',
    projectId: FIXTURE_PROJECT_ID,
    name,
    ...rest,
});

describe('the demo data', () => {
    it('gives every project its Blocked label first, and the car project four more', async () => {
        const { labels } = await connected();

        expect((await labels()).map(label => label.name)).toEqual([
            BLOCKED_LABEL,
            'Payments',
            'Bug',
            'Design',
            'Waiting for the legal review of the rental terms',
        ]);
        expect((await labels(FIXTURE_PERSONAL_PROJECT_ID)).map(label => label.name)).toEqual([BLOCKED_LABEL]);
        expect((await labels()).every(label => /^#[0-9a-f]{6}$/.test(label.color))).toBe(true);
        expect((await labels())[0]).toMatchObject({ id: FIXTURE_LABELS.blocked, color: BLOCKED_LABEL_COLOR });
    });

    it('has tasks that carry none, one, two, three and four labels, and one carries Blocked', async () => {
        const { transport } = await connected();
        const { tasks } = await transport.getProjectSnapshot(FIXTURE_PROJECT_ID);
        const counts = new Set(tasks.map(task => task.labelIds?.length ?? 0));

        expect([...counts].sort()).toEqual([0, 1, 2, 3, 4]);
        expect(tasks.filter(task => task.labelIds?.includes(FIXTURE_LABELS.blocked)).map(task => task.key)).toEqual([
            'CAR-34',
        ]);
    });

    it('keeps every label of the demo within the length a name may have', async () => {
        const { labels } = await connected();

        expect((await labels()).every(label => label.name.length <= MAX_TASK_LABEL_NAME)).toBe(true);
    });
});

describe('task.label.create', () => {
    it('makes a label, answers it and announces it', async () => {
        const { send, seen, labels } = await connected();
        const result = await send<{ label: TaskLabel }>(make('  Research  ', { color: '#AABBCC' }));

        expect(result).toMatchObject({
            ok: true,
            data: { label: { projectId: FIXTURE_PROJECT_ID, name: 'Research', color: '#aabbcc' } },
        });
        expect(seen()).toEqual(['task.label.upserted:Research']);
        expect((await labels()).at(-1)?.name).toBe('Research');
    });

    it('takes the next color of the palette, counting the labels that are not Blocked', async () => {
        const { send } = await connected();
        // Four labels besides Blocked are in the demo, so the fifth takes the fifth color of the palette.
        const first = await send<{ label: TaskLabel }>(make('One'));
        const second = await send<{ label: TaskLabel }>(make('Two'));

        expect(first.ok && first.data.label.color).toBe(TASK_LABEL_COLORS[4]);
        expect(second.ok && second.data.label.color).toBe(TASK_LABEL_COLORS[5]);
    });

    it('refuses a name that another label has, in any case, and names that label', async () => {
        const { send, seen } = await connected();

        expect(refusal(await send(make('  payments ')))).toEqual({
            code: 'invalid',
            message: 'The space already has a label named Payments',
        });
        expect(refusal(await send(make('BLOCKED')))).toEqual({
            code: 'invalid',
            message: 'The space already has a label named Blocked',
        });
        expect(seen()).toEqual([]);
    });

    it('refuses an empty name, a long one and a bad color', async () => {
        const { send } = await connected();

        expect(refusal(await send(make('   ')))?.message).toBe('A label name cannot be empty');
        expect(refusal(await send(make('x'.repeat(MAX_TASK_LABEL_NAME + 1))))).toEqual({
            code: 'invalid',
            message: `A label name is at most ${MAX_TASK_LABEL_NAME} characters`,
        });
        expect(refusal(await send(make('x'.repeat(MAX_TASK_LABEL_NAME))))).toBeUndefined();
        expect(refusal(await send(make('Teal', { color: 'teal' })))).toEqual({
            code: 'invalid',
            message: '"teal" is not a color: write it as #rrggbb',
        });
    });

    it('lets two spaces have a label of the same name', async () => {
        const { send } = await connected();

        expect(refusal(await send(make('Payments', { projectId: FIXTURE_PERSONAL_PROJECT_ID })))).toBeUndefined();
    });

    it('refuses a space that does not exist', async () => {
        const { send } = await connected();

        expect(refusal(await send(make('Bug', { projectId: 'p-none' })))?.code).toBe('not_found');
    });
});

describe('task.label.update', () => {
    it('renames and recolors a label, and announces it once', async () => {
        const { send, seen, label } = await connected();
        const bug = await label('Bug');
        const result = await send<{ label: TaskLabel }>({
            type: 'task.label.update',
            labelId: bug.id,
            name: 'Defect',
            color: '#112233',
        });

        expect(result).toMatchObject({ ok: true, data: { label: { id: bug.id, name: 'Defect', color: '#112233' } } });
        expect(seen()).toEqual(['task.label.upserted:Defect']);
    });

    it('announces nothing when it sets what is set', async () => {
        const { send, seen, label } = await connected();
        const bug = await label('Bug');

        expect(
            await send({ type: 'task.label.update', labelId: bug.id, name: ' Bug ', color: bug.color })
        ).toMatchObject({ ok: true, data: { label: bug } });
        expect(seen()).toEqual([]);
        // A name in another case is a new name for a label that is not Blocked, so it is a change.
        expect(await send({ type: 'task.label.update', labelId: bug.id, name: 'bug' })).toMatchObject({ ok: true });
        expect(seen()).toEqual(['task.label.upserted:bug']);
    });

    it('refuses the name of another label, in any case', async () => {
        const { send, label } = await connected();
        const bug = await label('Bug');

        expect(refusal(await send({ type: 'task.label.update', labelId: bug.id, name: 'DESIGN' }))).toEqual({
            code: 'invalid',
            message: 'The space already has a label named Design',
        });
    });

    it('recolors Blocked and refuses to rename it, whatever the case', async () => {
        const { send, seen, label, labels } = await connected();
        const blocked = await label(BLOCKED_LABEL);

        expect(await send({ type: 'task.label.update', labelId: blocked.id, color: '#112233' })).toMatchObject({
            ok: true,
            data: { label: { name: BLOCKED_LABEL, color: '#112233' } },
        });
        expect(seen()).toEqual(['task.label.upserted:Blocked']);
        expect(refusal(await send({ type: 'task.label.update', labelId: blocked.id, name: 'Waiting' }))).toEqual({
            code: 'invalid',
            message: 'The Blocked label cannot be renamed: it has a meaning of its own, the task waits for the person',
        });
        // The same name in another case is the same name: nothing changes.
        expect(await send({ type: 'task.label.update', labelId: blocked.id, name: 'blocked' })).toMatchObject({
            ok: true,
            data: { label: { name: BLOCKED_LABEL } },
        });
        expect(seen()).toEqual([]);
        expect((await labels())[0]).toMatchObject({ name: BLOCKED_LABEL, color: '#112233' });
    });

    it('refuses a bad color and an unknown label', async () => {
        const { send, label } = await connected();
        const bug = await label('Bug');

        expect(refusal(await send({ type: 'task.label.update', labelId: bug.id, color: '#12' }))?.code).toBe('invalid');
        expect(refusal(await send({ type: 'task.label.update', labelId: 'lbl-none', name: 'X' }))?.code).toBe(
            'not_found'
        );
    });
});

describe('task.label.delete', () => {
    it('takes the label off every task that carries it, archived ones too, then announces its deletion', async () => {
        const { send, seen, task, labels, label } = await connected();
        const design = await label('Design');
        const before = await task('t-24');

        // Design is on CAR-24, CAR-32, CAR-35 and the archived CAR-38.
        vi.setSystemTime(Date.now() + 5000);
        expect(await send({ type: 'task.label.delete', labelId: design.id })).toMatchObject({
            ok: true,
            data: { labelId: design.id },
        });
        expect(seen()).toEqual([
            'task.upserted:CAR-24',
            'task.upserted:CAR-32',
            'task.upserted:CAR-35',
            'task.upserted:CAR-38',
            `task.label.deleted:${design.id}`,
        ]);
        expect((await labels()).map(candidate => candidate.name)).not.toContain('Design');

        const after = await task('t-24');

        expect(after.labelIds).toBeUndefined();
        expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
        // The others keep the rest, in their order.
        expect((await task('t-32')).labelIds).toEqual([FIXTURE_LABELS.payments, FIXTURE_LABELS.bug]);
        expect((await task('t-38')).labelIds).toBeUndefined();
        expect((await task('t-38')).archivedAt).toBeDefined();
    });

    it('refuses to delete Blocked, and an unknown label', async () => {
        const { send, seen, label, labels } = await connected();
        const blocked = await label(BLOCKED_LABEL);

        expect(refusal(await send({ type: 'task.label.delete', labelId: blocked.id }))).toEqual({
            code: 'invalid',
            message: 'The Blocked label cannot be deleted: it has a meaning of its own, the task waits for the person',
        });
        expect(refusal(await send({ type: 'task.label.delete', labelId: 'lbl-none' }))?.code).toBe('not_found');
        expect(seen()).toEqual([]);
        expect((await labels())[0].name).toBe(BLOCKED_LABEL);
    });
});

describe('labelIds on a task', () => {
    const create = (title: string, labelIds?: string[]): CommandInput => ({
        type: 'task.create',
        projectId: FIXTURE_PROJECT_ID,
        title,
        ...(labelIds && { labelIds }),
    });

    it('is set by task.create, deduplicated and in the order given', async () => {
        const { send } = await connected();
        const { payments, bug } = FIXTURE_LABELS;
        const result = await send<{ task: Task }>(create('Labelled', [bug, payments, bug]));

        expect(result.ok && result.data.task.labelIds).toEqual([bug, payments]);
    });

    it('is left out of a task made without labels, or with an empty list', async () => {
        const { send } = await connected();
        const none = await send<{ task: Task }>(create('None'));
        const empty = await send<{ task: Task }>(create('Empty', []));

        expect(none.ok && 'labelIds' in none.data.task).toBe(false);
        expect(empty.ok && 'labelIds' in empty.data.task).toBe(false);
    });

    it('refuses a label of another space and an unknown id, on create and on update', async () => {
        const { send, labels } = await connected();
        const [personalBlocked] = await labels(FIXTURE_PERSONAL_PROJECT_ID);

        expect(refusal(await send(create('Other', [personalBlocked.id])))).toEqual({
            code: 'invalid',
            message: `Label ${personalBlocked.id} does not belong to space ${FIXTURE_PROJECT_ID}`,
        });
        expect(refusal(await send({ type: 'task.update', taskId: 't-24', labelIds: ['lbl-none'] }))?.code).toBe(
            'invalid'
        );
    });

    it('is replaced whole by task.update, and [] takes every label off', async () => {
        const { send, task, seen } = await connected();
        const { payments, bug } = FIXTURE_LABELS;

        await send({ type: 'task.update', taskId: 't-24', labelIds: [payments, bug] });
        expect((await task('t-24')).labelIds).toEqual([payments, bug]);
        expect(seen()).toEqual(['task.upserted:CAR-24']);

        await send({ type: 'task.update', taskId: 't-24', labelIds: [bug, payments] });
        expect((await task('t-24')).labelIds).toEqual([bug, payments]);

        await send({ type: 'task.update', taskId: 't-24', labelIds: [] });
        expect('labelIds' in (await task('t-24'))).toBe(false);
    });

    it('is left alone when an update does not name it, and an update that sets what is set announces nothing', async () => {
        const { send, task, seen } = await connected();

        await send({ type: 'task.update', taskId: 't-24', title: 'Renamed' });
        expect((await task('t-24')).labelIds).toEqual([FIXTURE_LABELS.design]);
        seen();

        const same = await send<{ task: Task }>({
            type: 'task.update',
            taskId: 't-24',
            labelIds: [FIXTURE_LABELS.design, FIXTURE_LABELS.design],
        });

        expect(same.ok).toBe(true);
        expect(seen()).toEqual([]);
    });

    it('stays on a task that is closed or archived', async () => {
        const { send, task } = await connected();
        const done = await send({ type: 'task.update', taskId: 't-32', statusId: 'done' });

        expect(done.ok).toBe(true);
        expect((await task('t-32')).labelIds).toEqual([
            FIXTURE_LABELS.payments,
            FIXTURE_LABELS.bug,
            FIXTURE_LABELS.design,
        ]);
        expect((await task('t-38')).labelIds).toEqual([FIXTURE_LABELS.design]);
    });
});

describe('a new space', () => {
    it('starts with Blocked, and its snapshot lists it', async () => {
        const { send, transport } = await connected();
        const result = await send<{ project: { id: string } }>({ type: 'project.add', name: 'Fresh' });

        expect(result.ok).toBe(true);

        const { id } = (result as { ok: true; data: { project: { id: string } } }).data.project;
        const { labels } = await transport.getProjectSnapshot(id);

        expect(labels.map(label => label.name)).toEqual([BLOCKED_LABEL]);
        expect(labels[0]).toMatchObject({ projectId: id, color: BLOCKED_LABEL_COLOR });
    });
});
