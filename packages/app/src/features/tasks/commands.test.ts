import { docMentions } from '@clowdy/components/RichInput';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RootStore } from '../../stores/RootStore';
import { messageOf } from '../chats/composerDrafts';
import { copyWithToast, sendCommand, sendEach, startTask, taskDraftDoc } from './commands';

import type { CommandResult, Task } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';
import type { ProjectState, ProjectUi } from '../../stores';

const toasts = vi.hoisted(() => ({
    error: vi.fn<(options: { message: string }) => void>(),
    success: vi.fn<(options: { message: string }) => void>(),
}));

vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const accepted: CommandResult = { ok: true, requestId: 'r', data: {} };
const refused = (message: string): CommandResult => ({
    ok: false,
    requestId: 'r',
    error: { code: 'invalid', message },
});

const update = (taskId: string): CommandInput => ({ type: 'task.update', taskId, statusId: 'done' });

/** A store whose daemon answers each command with the next result of the list, and remembers what it was asked. */
function store(...results: CommandResult[]) {
    const asked: CommandInput[] = [];
    const queue = [...results];
    const command = vi.fn(async (input: CommandInput) => {
        asked.push(input);

        return queue.shift() ?? accepted;
    });

    return { root: { command } as unknown as RootStore, asked, command };
}

beforeEach(() => {
    toasts.error.mockClear();
    toasts.success.mockClear();
});

describe('sendCommand', () => {
    it('shows a refusal and returns it', async () => {
        const { root } = store(refused('No such task'));
        const result = await sendCommand(root, update('t-1'));

        expect(result.ok).toBe(false);
        expect(toasts.error).toHaveBeenCalledWith({ message: 'No such task' });
    });
});

describe('sendEach', () => {
    it('sends one command per input, one after the other and in order, and returns the results in that order', async () => {
        const order: string[] = [];
        const command = vi.fn(async (input: CommandInput) => {
            order.push(`start ${'taskId' in input ? input.taskId : ''}`);
            await Promise.resolve();
            order.push(`end ${'taskId' in input ? input.taskId : ''}`);

            return 'taskId' in input && input.taskId === 't-2' ? refused('No') : accepted;
        });
        const results = await sendEach({ command } as unknown as RootStore, [
            update('t-1'),
            update('t-2'),
            update('t-3'),
        ]);

        expect(order).toEqual(['start t-1', 'end t-1', 'start t-2', 'end t-2', 'start t-3', 'end t-3']);
        expect(results.map(result => result.ok)).toEqual([true, false, true]);
    });

    it('says nothing when every command is accepted', async () => {
        const { root } = store();

        await sendEach(root, [update('t-1'), update('t-2')]);

        expect(toasts.error).not.toHaveBeenCalled();
    });

    it("shows the daemon's message for the only command when it is refused", async () => {
        const { root } = store(refused('No such task'));

        await sendEach(root, [update('t-1')]);

        expect(toasts.error).toHaveBeenCalledTimes(1);
        expect(toasts.error).toHaveBeenCalledWith({ message: 'No such task' });
    });

    it('shows one toast for any number of refusals, with how many failed and the first message, and keeps going after one', async () => {
        const { root, asked } = store(
            accepted,
            refused('First reason'),
            refused('Second reason'),
            accepted,
            refused('Third reason')
        );
        const results = await sendEach(root, ['t-1', 't-2', 't-3', 't-4', 't-5'].map(update));

        expect(asked).toHaveLength(5);
        expect(results.filter(result => !result.ok)).toHaveLength(3);
        expect(toasts.error).toHaveBeenCalledTimes(1);
        expect(toasts.error).toHaveBeenCalledWith({ message: '3 of 5 changes failed: First reason' });
    });

    it('does nothing for nothing', async () => {
        const { root, command } = store();

        expect(await sendEach(root, [])).toEqual([]);
        expect(command).not.toHaveBeenCalled();
        expect(toasts.error).not.toHaveBeenCalled();
    });
});

describe('startTask', () => {
    const task = { id: 't-1', key: 'CAR-1', title: 'Fix the footer' } as Task;
    const project = { tasks: new Map([[task.id, task]]) } as unknown as ProjectState;

    it('opens the new-chat page for the task in a new worktree, and sends nothing', () => {
        const ui = { newChatDrafts: { drafts: [] }, openTaskDraft: vi.fn() } as unknown as ProjectUi;

        expect(startTask(project, ui, 't-1')).toBe(true);
        expect(ui.openTaskDraft).toHaveBeenCalledExactlyOnceWith('t-1', taskDraftDoc(task), { mode: 'new' });
    });

    it('refuses a task of a linked project whose backend is not signed in, and opens no draft', () => {
        const linked = {
            id: 'project_linked',
            backendOnly: false,
            project: { name: 'App' },
            tasks: new Map([[task.id, task]]),
            source: { supports: () => true, whyNot: () => undefined },
        } as unknown as ProjectState;
        const ui = { newChatDrafts: { drafts: [] }, openTaskDraft: vi.fn() } as unknown as ProjectUi;

        expect(startTask(linked, ui, 't-1')).toBe(false);
        expect(ui.openTaskDraft).not.toHaveBeenCalled();
        expect(toasts.error).toHaveBeenCalledWith({
            message: 'Sign in to the backend of this Space to start its chats',
        });
    });

    it('starts a task of a backend-only Space on an online granted remote machine', () => {
        const remoteOnly = {
            id: '["team","space_site"]',
            backendOnly: true,
            project: { name: 'Website' },
            tasks: new Map([[task.id, task]]),
            source: { target: { backendId: 'backend_team', spaceId: 'space_site' }, supports: () => true },
        } as unknown as ProjectState;
        const ui = { newChatDrafts: { drafts: [] }, openTaskDraft: vi.fn() } as unknown as ProjectUi;
        const ensureSpaceMachine = vi.fn().mockResolvedValue(undefined);
        const mockRoot = {
            backends: { connections: [{ backendId: 'backend_team', user: { id: 'u1', name: 'Max' } }] },
            spaceForUiProject: () => undefined,
            preferredSpaceMachine: RootStore.prototype.preferredSpaceMachine,
            spaceMachineChoices: () => [
                { daemonId: 'local', isLocal: true, online: true, status: 'connected', linked: false },
                {
                    daemonId: 'enrolled:team:m1',
                    isLocal: false,
                    online: true,
                    status: 'connected',
                    connectionId: 'team',
                    machineId: 'm1',
                    backendId: 'backend_team',
                    spaceId: 'space_site',
                },
            ],
            ensureSpaceMachine,
        } as unknown as Parameters<typeof startTask>[3];

        expect(startTask(remoteOnly, ui, 't-1', mockRoot)).toBe(true);
        expect(ui.openTaskDraft).toHaveBeenCalledExactlyOnceWith(
            't-1',
            taskDraftDoc(task),
            { mode: 'new' },
            'enrolled:team:m1'
        );
        expect(ensureSpaceMachine).toHaveBeenCalledWith('["team","space_site"]', 'enrolled:team:m1', undefined);
    });

    it('passes the resolved git folder ID when starting a task on an unprovisioned remote machine', () => {
        const ensureSpaceMachine = vi.fn().mockResolvedValue(undefined);
        const foldersMap = new Map([
            ['bf_docs', { id: 'bf_docs', name: 'docs', git: null }],
            ['bf_api', { id: 'bf_api', name: 'api', git: { url: 'git@github.com:acme/api.git' } }],
        ]);
        const multiFolderProject = {
            id: 'p1',
            backendOnly: true,
            project: {
                name: 'Platform',
                folders: [
                    { id: 'fld_docs', path: '/work/docs' },
                    { id: 'fld_api', path: '/work/api' },
                ],
            },
            tasks: new Map([[task.id, task]]),
            source: {
                target: { backendId: 'backend_team', spaceId: 'space_site' },
                folders: foldersMap,
                supports: () => true,
            },
        } as unknown as ProjectState;
        const ui = { newChatDrafts: { drafts: [] }, openTaskDraft: vi.fn() } as unknown as ProjectUi;
        const mockRoot = {
            backends: { connections: [{ backendId: 'backend_team', user: { id: 'u1', name: 'Max' } }] },
            spaceForUiProject: () => undefined,
            preferredSpaceMachine: RootStore.prototype.preferredSpaceMachine,
            spaceMachineChoices: () => [
                {
                    daemonId: 'enrolled:team:m1',
                    isLocal: false,
                    online: true,
                    status: 'connected',
                    connectionId: 'team',
                    machineId: 'm1',
                    backendId: 'backend_team',
                    spaceId: 'space_site',
                },
            ],
            ensureSpaceMachine,
        } as unknown as Parameters<typeof startTask>[3];

        expect(startTask(multiFolderProject, ui, 't-1', mockRoot)).toBe(true);
        expect(ensureSpaceMachine).toHaveBeenCalledWith('p1', 'enrolled:team:m1', ['bf_api']);
    });

    it('skips an offline bound proxy machine and picks a connected machine for backend-only Spaces', () => {
        const remoteOnly = {
            id: '["team","space_site"]',
            backendOnly: true,
            project: { name: 'Website' },
            tasks: new Map([[task.id, task]]),
            source: { target: { backendId: 'backend_team', spaceId: 'space_site' }, supports: () => true },
        } as unknown as ProjectState;
        const ui = { newChatDrafts: { drafts: [] }, openTaskDraft: vi.fn() } as unknown as ProjectUi;
        const mockRoot = {
            backends: { connections: [{ backendId: 'backend_team', user: { id: 'u1', name: 'Max' } }] },
            spaceForUiProject: () => undefined,
            preferredSpaceMachine: RootStore.prototype.preferredSpaceMachine,
            spaceMachineChoices: () => [
                {
                    daemonId: 'enrolled:team:m_offline',
                    isLocal: false,
                    online: true,
                    status: 'offline',
                    binding: { state: {} },
                    connectionId: 'team',
                    machineId: 'm_offline',
                    backendId: 'backend_team',
                    spaceId: 'space_site',
                },
                {
                    daemonId: 'enrolled:team:m_live',
                    isLocal: false,
                    online: true,
                    status: 'connected',
                    connectionId: 'team',
                    machineId: 'm_live',
                    backendId: 'backend_team',
                    spaceId: 'space_site',
                },
            ],
            ensureSpaceMachine: vi.fn().mockResolvedValue(undefined),
        } as unknown as Parameters<typeof startTask>[3];

        expect(startTask(remoteOnly, ui, 't-1', mockRoot)).toBe(true);
        expect(ui.openTaskDraft).toHaveBeenCalledExactlyOnceWith(
            't-1',
            taskDraftDoc(task),
            { mode: 'new' },
            'enrolled:team:m_live'
        );
    });

    it('opens nothing for a task the project does not have', () => {
        const ui = { newChatDrafts: { drafts: [] }, openTaskDraft: vi.fn() } as unknown as ProjectUi;

        expect(startTask(project, ui, 't-404')).toBe(false);
        expect(ui.openTaskDraft).not.toHaveBeenCalled();
    });

    it('starts the chat with the task as a chip, which the agent reads as its key', () => {
        const doc = taskDraftDoc(task);

        expect(messageOf(doc)).toBe('Complete task CAR-1');
        expect(docMentions(doc)).toEqual([
            {
                id: 'task:CAR-1',
                label: 'CAR-1',
                kind: 'task',
                trigger: '@',
                data: { key: 'CAR-1', title: 'Fix the footer' },
            },
        ]);
    });
});

describe('copyWithToast', () => {
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('writes the text to the clipboard and says what was copied', async () => {
        const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);

        vi.stubGlobal('navigator', { clipboard: { writeText } });
        copyWithToast('CAR-12\nCAR-14', 'Copied 2 task keys');
        await vi.waitFor(() => expect(toasts.success).toHaveBeenCalledWith({ message: 'Copied 2 task keys' }));

        expect(writeText).toHaveBeenCalledWith('CAR-12\nCAR-14');
        expect(toasts.error).not.toHaveBeenCalled();
    });

    it('shows an error and no confirmation when the write is refused', async () => {
        vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('Denied')) } });
        copyWithToast('CAR-12', 'Copied CAR-12');
        await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));

        expect(toasts.success).not.toHaveBeenCalled();
    });

    it('shows an error when there is no clipboard at all', async () => {
        vi.stubGlobal('navigator', {});
        copyWithToast('CAR-12', 'Copied CAR-12');
        await vi.waitFor(() => expect(toasts.error).toHaveBeenCalledTimes(1));

        expect(toasts.success).not.toHaveBeenCalled();
    });
});
