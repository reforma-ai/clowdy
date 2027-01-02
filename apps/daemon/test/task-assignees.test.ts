import { afterEach, describe, expect, test } from 'bun:test';
import { builtinRoles, MAX_TASK_ASSIGNEES } from '@clowdy/protocol';

import { BackendTaskClient } from '../src/backend/client';
import { backendTaskTools } from '../src/runs/backend-task-tools';
import { automationStore, DIALECTS } from './automation-store-fixture';
import { cleanup } from './backend-workspace-fixture';

import type {
    BackendTask,
    BackendTaskBoard,
    BackendTaskDetail,
    DelegationRoleProfile,
    Run,
    TaskAssignee,
} from '@clowdy/protocol';

afterEach(async () => {
    for (const close of cleanup.splice(0).reverse()) await close();
});

const writer = (more: Partial<DelegationRoleProfile> = {}): DelegationRoleProfile => ({
    id: 'writer',
    label: 'Writer',
    description: '',
    instructions: 'Write',
    assignable: true,
    ...more,
});
const names = ({ assignees }: BackendTask) => assignees.map(({ name }) => name);
const role = (id: string) => ({ kind: 'role' as const, id });
const user = (id: string) => ({ kind: 'user' as const, id });

describe.each(DIALECTS)('assignees of a task on %s', dialect => {
    async function cloud() {
        const c = await automationStore(dialect);
        const alice = c.people.alice.token;
        const bob = c.people.bob.credential.token;
        let revision = 0;
        const roles = async (...list: DelegationRoleProfile[]) => {
            const response = await fetch(`http://127.0.0.1:${c.server.port}/v1/organizations/${c.org.id}/roles`, {
                method: 'PUT',
                headers: {
                    authorization: `Bearer ${alice}`,
                    'x-clowdy-backend-protocol': '1',
                    'content-type': 'application/json',
                },
                body: JSON.stringify({ roles: [...builtinRoles(), ...list], revision }),
            });
            expect(response.status).toBe(200);
            revision++;
        };
        const create = async (input: object = {}) =>
            c.ok(await c.ask<BackendTask>(alice, 'POST', 'tasks', { title: 'Release notes', ...input }));
        const update = (task: BackendTask, input: object, token = alice) =>
            c.ask<BackendTask>(token, 'PATCH', `tasks/${task.key}`, input);
        const detail = async (task: BackendTask) =>
            c.ok(await c.ask<BackendTaskDetail>(alice, 'GET', `tasks/${task.key}`));
        const ids = { ada: c.user.id, bob: c.people.bob.user.id, dan: c.people.dan.user.id };
        return { ...c, tokens: { alice, bob }, roles, create, update, detail, ids };
    }

    test('offers the people of the Space and the roles that are switched on, never Default', async () => {
        const c = await cloud();
        const offered = async () =>
            c
                .ok(await c.ask<TaskAssignee[]>(c.tokens.bob, 'GET', 'assignees?include=roles'))
                .map(({ kind, name }) => [kind, name]);
        expect((await offered()).filter(([kind]) => kind === 'role')).toEqual([]);
        await c.roles(writer(), writer({ id: 'quiet', label: 'Quiet', assignable: undefined }));
        const list = await offered();
        expect(list.filter(([kind]) => kind === 'role')).toEqual([['role', 'Writer']]);
        expect(list.filter(([kind]) => kind === 'user').map(([, name]) => name)).toContain('Bob Member');
        expect(list.map(([, name]) => name)).not.toContain('Carol Outsider');
        // An app or agent older than roles on tasks does not ask for them, and would take one for a person.
        const older = c.ok(await c.ask<TaskAssignee[]>(c.tokens.bob, 'GET', 'assignees'));
        expect(older.map(({ kind, name }) => [kind, name])).toEqual(list.filter(([kind]) => kind === 'user'));
    });

    test('keeps people and roles in one ordered list, each once, on the board, in the task and in its history', async () => {
        const c = await cloud();
        await c.roles(writer());
        const task = await c.create({ assignees: [role('writer'), user(c.ids.bob), role('writer')] });
        expect(task.assignees).toEqual([
            { ...role('writer'), name: 'Writer' },
            { ...user(c.ids.bob), name: 'Bob Member' },
        ]);
        const { tasks } = c.ok(await c.ask<BackendTaskBoard>(c.tokens.bob, 'GET', 'tasks'));
        expect(names(tasks.find(({ id }) => id === task.id)!)).toEqual(['Writer', 'Bob Member']);

        c.ok(await c.update(task, { assignees: [user(c.ids.bob), role('writer')] }));
        c.ok(await c.update(task, { assignees: [user(c.ids.bob)] }));
        const seen = await c.detail(task);
        expect(names(seen.task)).toEqual(['Bob Member']);
        // An order that changed is not worth a line of the history.
        expect(seen.events!.filter(({ field }) => field === 'assignee')).toMatchObject([
            { from: 'Bob Member, Writer', to: 'Bob Member' },
        ]);
    });

    test('refuses who cannot be assigned, two ways at once and a list that is too long, and then changes nothing', async () => {
        const c = await cloud();
        await c.roles(writer(), writer({ id: 'quiet', label: 'Quiet', assignable: undefined }));
        const task = await c.create({ assignees: [user(c.ids.bob)] });
        for (const input of [
            { addAssignees: [role('quiet')] },
            { addAssignees: [role('default')] },
            { addAssignees: [role(c.ids.bob)] },
            { addAssignees: [user(c.people.carol.user.id)] },
            { assignees: [], addAssignees: [role('writer')] },
            { assignees: [], assigneeUserId: c.ids.dan },
            { assignees: Array.from({ length: MAX_TASK_ASSIGNEES + 1 }, (_, n) => role(`r${n}`)) },
        ])
            expect((await c.update(task, { title: 'Lost', ...input })).status).toBe(400);
        expect((await c.detail(task)).task).toMatchObject({ title: 'Release notes', revision: 1 });
        expect(names((await c.detail(task)).task)).toEqual(['Bob Member']);
    });

    test('two people who edit the list at once both keep their change', async () => {
        const c = await cloud();
        await c.roles(writer());
        const task = await c.create({ assignees: [user(c.ids.dan)] });
        const answers = await Promise.all([
            c.update(task, { addAssignees: [role('writer')], removeAssignees: [user(c.ids.dan)] }),
            c.update(task, { addAssignees: [user(c.ids.bob)] }, c.tokens.bob),
        ]);
        expect(answers.map(({ status }) => status)).toEqual([200, 200]);
        expect(names((await c.detail(task)).task).sort()).toEqual(['Bob Member', 'Writer']);
    });

    test('an app that knows one person changes only the first one and wipes nobody', async () => {
        const c = await cloud();
        await c.roles(writer());
        const task = await c.create({ assignees: [role('writer'), user(c.ids.bob), user(c.ids.ada)] });
        expect(task.assigneeUserId).toBe(c.ids.bob);
        const after = async (input: object) => c.ok(await c.update(task, input)).assignees.map(({ id }) => id);

        expect(await after({ title: 'Renamed' })).toEqual(['writer', c.ids.bob, c.ids.ada]);
        expect(await after({ assigneeUserId: c.ids.bob })).toEqual(['writer', c.ids.bob, c.ids.ada]);
        expect(await after({ assigneeUserId: c.ids.dan })).toEqual(['writer', c.ids.dan, c.ids.ada]);
        expect(await after({ assigneeUserId: null })).toEqual(['writer', c.ids.ada]);
        expect(await after({ assigneeUserId: null })).toEqual(['writer']);
        expect(await after({ assigneeUserId: c.ids.bob })).toEqual(['writer', c.ids.bob]);
    });

    test('who left and a role that is gone stay by their last name, and can be taken off but not added', async () => {
        const c = await cloud();
        await c.roles(writer());
        const list = [role('writer'), user(c.ids.bob)];
        const [task, other] = [await c.create({ assignees: list }), await c.create({ title: 'Empty' })];
        await c.roles(writer({ label: 'Copywriter' }));
        expect(names((await c.detail(task)).task)).toEqual(['Copywriter', 'Bob Member']);

        await c.roles();
        await c.store.db.write(tx => c.store.setMembership(tx, c.people.admin.principal, c.org.id, c.ids.bob, null));
        expect(names((await c.detail(task)).task)).toEqual(['Copywriter', 'Bob Member']);
        // Who is there already may stay when somebody else joins.
        expect(names(c.ok(await c.update(task, { assignees: [...list, user(c.ids.dan)] })))).toEqual([
            'Copywriter',
            'Bob Member',
            'Dan Admin',
        ]);
        for (const gone of list) {
            expect((await c.update(other, { addAssignees: [gone] })).status).toBe(400);
            c.ok(await c.update(task, { removeAssignees: [gone] }));
            expect((await c.update(task, { addAssignees: [gone] })).status).toBe(400);
        }
        expect(names((await c.detail(task)).task)).toEqual(['Dan Admin']);
    });

    test('a new name of a role moves the revision, so open boards read it', async () => {
        const c = await cloud();
        await c.roles(writer());
        await c.create({ assignees: [role('writer')] });
        const revision = async () =>
            c.ok(await c.ask<{ revision: number }>(c.tokens.alice, 'GET', 'revision')).revision;
        const before = await revision();
        await c.roles(writer({ label: 'Copywriter' }));
        expect(await revision()).toBeGreaterThan(before);
    });

    test('imports the list, and keeps who this Space does not have by name', async () => {
        const c = await cloud();
        await c.roles(writer());
        const item = (id: string, number: number, assignees: TaskAssignee[]) => ({
            id,
            number,
            title: id,
            description: '',
            statusId: 'todo',
            createdAt: 1,
            updatedAt: 1,
            labelIds: [],
            dependsOn: [],
            assignees,
        });
        const gone = { ...role('from-elsewhere'), name: 'Translator' };
        const payload = {
            prefix: 'IMP',
            statuses: [{ id: 'todo', name: 'To do', category: 'todo', position: 0 }],
            labels: [],
            tasks: [
                item('one', 1, [{ ...user(c.ids.bob), name: 'Robert' }, gone, { ...role('writer'), name: 'Old' }]),
                item('two', 2, [gone]),
            ],
            comments: [],
            locations: [],
            localChats: [],
        };
        expect((await c.ask(c.tokens.alice, 'POST', 'import', payload)).body).toMatchObject({ imported: 2 });
        const { tasks } = c.ok(await c.ask<BackendTaskBoard>(c.tokens.alice, 'GET', 'tasks'));
        const [one, two] = ['one', 'two'].map(title => tasks.find(task => task.title === title)!);
        expect(names(one)).toEqual(['Bob Member', 'Translator', 'Writer']);
        expect(names(two)).toEqual(['Translator']);
        expect(two.assignees[0].id).toBe(one.assignees[1].id);
    });

    test('agents assign, filter and take off by name, and say so when a name is not clear', async () => {
        const c = await cloud();
        await c.roles(writer(), writer({ id: 'twin', label: 'Bob Member' }));
        const url = `http://127.0.0.1:${c.server.port}`;
        const tools = backendTaskTools(
            new BackendTaskClient(
                { projectId: 'prj', url, token: c.laptop.token, spaceId: c.space.id },
                { chatId: 'cht_1', runId: 'run_1' }
            ),
            { id: 'run_1', chatId: 'cht_1', projectId: 'prj' } as Run
        );
        const tool = async <T = any>(name: string, input: object) =>
            (await tools.find(item => item.name === name)!.execute(input, new AbortController().signal)) as T;
        const said = async (input: object) =>
            (await tool('task_update', { taskId: key, ...input })).task.assignees.map(({ name }: TaskAssignee) => name);

        expect((await tool('task_assignees', {})).assignees).toContainEqual({ ...role('writer'), name: 'Writer' });
        const { key } = (await tool('task_create', { title: 'Docs', assignees: ['writer', 'Dan Admin'] })).task;
        await expect(tool('task_update', { taskId: key, addAssignees: ['Bob Member'] })).rejects.toThrow('twin');
        await expect(tool('task_update', { taskId: key, addAssignees: ['Nobody'] })).rejects.toThrow('Nobody');
        expect(await said({ addAssignees: [c.ids.bob], removeAssignees: ['Dan Admin'] })).toEqual([
            'Writer',
            'Bob Member',
        ]);

        expect((await tool('task_list', {})).tasks[0].assignees).toEqual([
            { kind: 'role', name: 'Writer' },
            'Bob Member',
        ]);

        await c.roles();
        const listed = async (assignees: string[]) => (await tool('task_list', { assignees })).tasks.length;
        expect(await listed(['Dan Admin', 'Writer'])).toBe(1);
        expect(await listed(['Dan Admin'])).toBe(0);
        expect(await said({ removeAssignees: ['Writer'] })).toEqual(['Bob Member']);
        expect(await said({ unassign: true })).toEqual([]);
    });
});

describe('agents on a server that knows one person for a task', () => {
    const ada = { id: 'ada', name: 'Ada' };
    const bob = { id: 'bob', name: 'Bob' };

    function older(assigneeUserId: string | null = null) {
        const sent: Record<string, unknown>[] = [];
        let task = {
            id: 't1',
            key: 'WEB-1',
            title: 'Docs',
            statusId: 'todo',
            dependsOn: [],
            labelIds: [],
            references: [],
            locations: [],
            archivedAt: null,
            assigneeUserId,
        };
        const client = {
            request: async (method: string, path: string, body?: Record<string, unknown>) => {
                if (path.startsWith('/assignees')) return [ada, bob];
                if (path === '/tasks' && method === 'GET')
                    return { space: { id: 's' }, revision: 1, statuses: [], labels: [], tasks: [task] };
                if (method === 'GET') return { task, comments: [], children: [], dependents: [] };
                if (path.endsWith('/local-chats')) return { taskId: 't1' };
                // Such a server drops the fields it does not know, or refuses them: either way nobody is assigned by them.
                const named = Object.fromEntries(
                    Object.entries(body!).filter(([key, value]) => /ssignee/.test(key) && value !== undefined)
                );
                sent.push(named);
                task = { ...task, ...named };
                return task;
            },
        } as unknown as BackendTaskClient;
        const tools = backendTaskTools(client, { id: 'run_1', chatId: 'cht_1', projectId: 'prj' } as Run);
        const tool = async (name: string, input: object) =>
            (await tools.find(item => item.name === name)!.execute(input, new AbortController().signal)) as any;
        return { sent, tool, update: (input: object) => tool('task_update', { taskId: 'WEB-1', ...input }) };
    }

    test('a single person goes in the field it has', async () => {
        const c = older();
        expect((await c.tool('task_create', { title: 'Docs', assignees: ['Ada'] })).task.assignees).toMatchObject([
            ada,
        ]);
        await c.update({ assignees: ['Bob'] });
        await c.update({ addAssignees: ['ada'], removeAssignees: ['bob'] });
        await c.update({ removeAssignees: ['ada'] });
        await c.update({ addAssignees: ['bob'] });
        await c.update({ unassign: true });
        await c.update({ title: 'Renamed' });
        expect(c.sent).toEqual([
            { assigneeUserId: 'ada' },
            { assigneeUserId: 'bob' },
            { assigneeUserId: 'ada' },
            { assigneeUserId: null },
            { assigneeUserId: 'bob' },
            { assigneeUserId: null },
            {},
        ]);
    });

    test('several people or a role are refused with the reason, and nobody is replaced', async () => {
        const c = older('ada');
        for (const input of [{ assignees: ['Ada', 'Bob'] }, { addAssignees: ['Bob'] }, { addAssignees: ['Writer'] }])
            await expect(c.update(input)).rejects.toThrow('has to be updated');
        await expect(c.tool('task_create', { title: 'Two', assignees: ['Ada', 'Bob'] })).rejects.toThrow(
            'has to be updated'
        );
        expect(c.sent).toEqual([]);
    });
});
