import { actorChatOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { backendLinkOf } from '../backend/client';
import { getLabel } from '../db/taskLabels';
import { getTask } from '../db/tasks';
import { choiceOf, createChat, saveChat, titleFrom } from '../domain/chats';
import { appendItem } from '../domain/items';
import { requireProject } from '../domain/projects';
import { archiveTask, unarchiveTask } from '../domain/taskArchive';
import { addTaskAttachment, removeTaskAttachment } from '../domain/taskAttachments';
import { addTaskComment, deleteTaskComment, editTaskComment } from '../domain/taskComments';
import { createLabel, deleteLabel, updateLabel } from '../domain/taskLabels';
import { addLocation, changeLocation, removeLocation } from '../domain/taskLocations';
import { createTask, deleteTask, linkChatTask, requireStartableTask, updateTask } from '../domain/tasks';
import { invalid } from '../errors';
import { requireEnabled } from '../runs/messages';
import { firstMessage, taskMessage } from '../runs/prompts';

import type { Handlers } from './context';

const handlers: Pick<
    Handlers,
    | 'task.location.add'
    | 'task.location.update'
    | 'task.location.remove'
    | 'task.create'
    | 'task.update'
    | 'task.delete'
    | 'task.archive'
    | 'task.unarchive'
    | 'task.start'
    | 'task.comment.add'
    | 'task.comment.edit'
    | 'task.comment.delete'
    | 'task.attachment.add'
    | 'task.attachment.remove'
    | 'task.label.create'
    | 'task.label.update'
    | 'task.label.delete'
> = {
    'task.location.add': ({ store }, command) =>
        addLocation(store, command.taskId, { chatId: command.chatId, path: command.path, prUrl: command.prUrl }),
    'task.location.update': ({ store }, command) => changeLocation(store, command.taskId, command.locationId, command),
    'task.location.remove': ({ store }, command) => removeLocation(store, command.taskId, command.locationId),

    'task.create': ({ store }, command) => ({ task: createTask(store, { ...command, createdBy: { kind: 'user' } }) }),

    'task.update': ({ store }, command) => ({ task: updateTask(store, command.taskId, command, { kind: 'user' }) }),

    'task.delete': ({ store, attachments }, command) => {
        deleteTask(store, command.taskId, attachments, { kind: 'user' });

        return { taskId: command.taskId };
    },

    'task.archive': ({ store, runs }, command) => {
        const { task, archived, canceled } = archiveTask(store, runs, command.taskId, {
            cancel: command.cancel,
            actor: { kind: 'user' },
        });

        return { task, archived: archived.map(entry => entry.id), canceled: canceled.map(entry => entry.id) };
    },

    'task.unarchive': ({ store }, command) => {
        const { task, restored } = unarchiveTask(store, command.taskId, { kind: 'user' });

        return { task, restored: restored.map(entry => entry.id) };
    },

    /**
     * Opens a new chat named after the task, linked to it, with an orchestrator assigned to the task (its dependencies do not delay startup)
     * whose first message is the task itself. One active run per task unless `force`: the run of a chat already started from it. An archived task is
     * refused: it comes back first.
     */
    'task.start': ({ store, runs, driver, agents, actor = LOCAL_OWNER_ACTOR }, command) => {
        const task = requireStartableTask(store, runs, command.taskId, { force: command.force });
        const project = requireProject(store, task.projectId);

        requireEnabled(agents, runs.resolveEngine(project, command.engine));

        const title = titleFrom(task.title);
        const chat = createChat(store, {
            projectId: project.id,
            title,
            mode: 'autopilot',
            owner: actorChatOwner(actor),
        });
        const text = taskMessage(task, project.folders);
        const run = runs.createRun({
            project,
            role: 'orchestrator',
            chatId: chat.id,
            summary: title,
            engine: command.engine,
            assigned: [task],
            nextPrompt: firstMessage(text),
        });

        linkChatTask(store, project.id, { chatId: chat.id, taskId: task.id });
        appendItem(store, run.id, { kind: 'user', text });
        saveChat(store, { ...chat, ...choiceOf(run), orchestratorRunId: run.id });
        driver.launch(run.id);

        return { runId: run.id, chatId: chat.id };
    },

    // A command comes from the person's app, so the comment is the person's; an agent leaves its own through the `task_comment` tool.
    'task.comment.add': ({ store }, command) => ({
        comment: addTaskComment(store, { taskId: command.taskId, author: { kind: 'user' }, body: command.body }),
    }),

    'task.comment.edit': ({ store }, command) => ({
        comment: editTaskComment(store, command.taskId, command.commentId, command.body),
    }),

    'task.comment.delete': ({ store }, command) => {
        deleteTaskComment(store, command.taskId, command.commentId);

        return { taskId: command.taskId, commentId: command.commentId };
    },

    // A command comes from the person's app, so the file is put there by the person; an agent attaches through the `task_attach` tool.
    'task.attachment.add': ({ store, attachments }, command) => ({
        attachment: addTaskAttachment(store, attachments, command.taskId, command.attachmentId, { kind: 'user' }),
    }),

    'task.attachment.remove': ({ store, attachments }, command) => {
        removeTaskAttachment(store, attachments, command.taskId, command.attachmentId);

        return { taskId: command.taskId, attachmentId: command.attachmentId };
    },

    'task.label.create': ({ store }, command) => ({
        label: createLabel(store, { projectId: command.projectId, name: command.name, color: command.color }),
    }),

    'task.label.update': ({ store }, command) => ({
        label: updateLabel(store, command.labelId, { name: command.name, color: command.color }),
    }),

    'task.label.delete': ({ store }, command) => {
        deleteLabel(store, command.labelId, { kind: 'user' });

        return { labelId: command.labelId };
    },
};

type TaskHandlerName = keyof typeof handlers;

/**
 * A project linked to a collaboration backend keeps its canonical tasks there, so the local task store takes no command for it:
 * two writable stores would diverge. Members change those tasks through the backend's task routes (desktop wiring is Stage 7).
 */
function guarded<Name extends TaskHandlerName>(name: Name): Handlers[Name] {
    const handler = handlers[name] as (...args: unknown[]) => unknown;
    return ((services: Parameters<Handlers[Name]>[0], command: Record<string, unknown>) => {
        const { store, config } = services;
        const projectId =
            (typeof command.projectId === 'string' && command.projectId) ||
            (typeof command.taskId === 'string' && getTask(store.db, command.taskId)?.projectId) ||
            (typeof command.labelId === 'string' && getLabel(store.db, command.labelId)?.projectId) ||
            undefined;
        if (projectId && backendLinkOf(config.dataDir, projectId))
            throw invalid("This space's tasks live on its collaboration backend");
        return handler(services, command);
    }) as unknown as Handlers[Name];
}

export const taskHandlers = Object.fromEntries(
    (Object.keys(handlers) as TaskHandlerName[]).map(name => [name, guarded(name)])
) as typeof handlers;
