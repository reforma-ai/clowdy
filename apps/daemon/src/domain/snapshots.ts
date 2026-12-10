import { homedir } from 'node:os';

import { toTaskAttachment } from '../attachments/service';
import { readBranchPrefix, readDelegation, readWorktreeStart } from '../db/appSettings';
import { listArtifactsOfTask } from '../db/artifacts';
import { listTaskAttachments } from '../db/attachments';
import { chatIdsOfTask, listChats, listChatTaskLinks } from '../db/chats';
import { clean, parseJson } from '../db/json';
import { listProjects, listStatuses } from '../db/projects';
import { listRuns, listRunTaskLinks, runIdsOfTask } from '../db/runs';
import { listLabels } from '../db/taskLabels';
import { listTasks } from '../db/tasks';
import { notFound } from '../errors';
import { requireProject } from './projects';
import { findTaskByKey, requireTask } from './tasks';

import type {
    ActivityChat,
    ActivityRun,
    ActivitySnapshot,
    ProjectSnapshot,
    RootSnapshot,
    Task,
    TaskDetail,
} from '@clowdy/protocol';
import type { Store } from '../store';

/** The cursor and the state are read in one transaction, so a client resuming at `cursor` misses and repeats nothing. */
export function rootSnapshot(store: Store): RootSnapshot {
    return store.read(() => ({
        cursor: store.headCursor(),
        projects: listProjects(store.db),
        activity: activitySnapshot(store),
        home: homedir(),
        branchPrefix: readBranchPrefix(store.db),
        worktreeStart: readWorktreeStart(store.db),
        delegation: readDelegation(store.db),
    }));
}

/** Only the chat and run fields needed for the cross-space activity view. */
function activitySnapshot(store: Store): ActivitySnapshot {
    const chats = store.db
        .query(`
        WITH RECURSIVE visible(id) AS (
            SELECT id FROM chats WHERE archived_at IS NULL
            UNION
            SELECT c.parent_chat_id FROM chats c JOIN visible v ON v.id = c.id
            WHERE c.parent_chat_id IS NOT NULL
        )
        SELECT id, project_id AS projectId, title, engine, orchestrator_run_id AS orchestratorRunId,
               parent_chat_id AS parentChatId, side_chat AS sideChat, archived_at AS archivedAt, completion, intermediate_reply AS intermediateReply
        FROM chats WHERE id IN (SELECT id FROM visible)
    `)
        .all() as (Omit<ActivityChat, 'completion' | 'intermediateReply' | 'sideChat'> & {
        sideChat: number;
        completion: string | null;
        intermediateReply: string | null;
    })[];
    const runs = store.db
        .query(`
        SELECT id, project_id AS projectId, root_run_id AS rootRunId, parent_run_id AS parentRunId,
               chat_id AS chatId, name, summary, engine, status, awaiting_user AS awaitingUser,
               archived_at AS archivedAt, finished_at AS finishedAt
        FROM runs WHERE archived_at IS NULL AND (
            id IN (SELECT orchestrator_run_id FROM chats WHERE archived_at IS NULL)
            OR (parent_run_id IS NOT NULL AND status IN ('running', 'waiting_background', 'waiting_user', 'queued', 'blocked'))
        )
    `)
        .all() as ActivityRun[];

    return {
        chatCompletions: true,
        chats: chats.map(chat =>
            clean({
                ...chat,
                sideChat: chat.sideChat ? true : undefined,
                completion: parseJson<ActivityChat['completion']>(chat.completion),
                intermediateReply: parseJson<ActivityChat['intermediateReply']>(chat.intermediateReply),
            })
        ),
        runs: runs.map(run => clean({ ...run, awaitingUser: run.awaitingUser ? true : undefined })),
    };
}

export function projectSnapshot(store: Store, projectId: string): ProjectSnapshot {
    return store.read(() => ({
        cursor: store.headCursor(),
        project: requireProject(store, projectId),
        statuses: listStatuses(store.db, projectId),
        labels: listLabels(store.db, projectId),
        chats: listChats(store.db, projectId),
        tasks: listTasks(store.db, projectId),
        runs: listRuns(store.db, projectId),
        chatTaskLinks: listChatTaskLinks(store.db, projectId),
        runTaskLinks: listRunTaskLinks(store.db, projectId),
    }));
}

/** A task with its chats, runs and artifacts. The task is read whether or not it is archived: the snapshot has no archived tasks, and this is how a client opens one. */
export function taskDetail(store: Store, taskId: string): TaskDetail {
    return store.read(() => detailOf(store, requireTask(store, taskId)));
}

/**
 * `taskDetail` for the task a key such as `CAR-12` names in the project, the archived one too: how a client reads a task it met as a key in a message, with no id to ask
 * for. `not_found` for a project that does not exist and for anything that is not a key of that project (`findTaskByKey`), never `invalid`: a client reads it as "no such task".
 */
export function taskDetailByKey(store: Store, projectId: string, key: string): TaskDetail {
    return store.read(() => {
        const task = findTaskByKey(store, requireProject(store, projectId), key);

        if (!task) {
            throw notFound('Task', key);
        }

        return detailOf(store, task);
    });
}

function detailOf(store: Store, task: Task): TaskDetail {
    return {
        taskId: task.id,
        task,
        chatIds: chatIdsOfTask(store.db, task.id),
        runIds: runIdsOfTask(store.db, task.id),
        artifacts: listArtifactsOfTask(store.db, task.id),
        attachments: listTaskAttachments(store.db, task.id).map(toTaskAttachment),
    };
}
