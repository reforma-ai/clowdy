import { homedir } from 'node:os';

import {
    type ActorContext,
    assertProjectAccess,
    canAccessProject,
    getRunOwner,
    isOwnerVisible,
    LOCAL_OWNER_ACTOR,
    sqlChatOwnerCondition,
} from '../actor';
import { toTaskAttachment } from '../attachments/service';
import {
    readAutopilotProfiles,
    readBranchPrefix,
    readDelegation,
    readMemorySettings,
    readWorktreeStart,
} from '../db/appSettings';
import { listArtifactsOfTask } from '../db/artifacts';
import { listTaskAttachments } from '../db/attachments';
import { chatIdsOfTask, listChats, listChatTaskLinks } from '../db/chats';
import {
    getProjectUiOrder,
    listActorActivityComposerDrafts,
    listActorActivityNewChatDrafts,
    listActorChatReadStates,
    listProjectComposerDrafts,
    listProjectNewChatDrafts,
} from '../db/clientState';
import { clean, parseJson } from '../db/json';
import { listProjects, listStatuses } from '../db/projects';
import { listRuns, listRunTaskLinks, runIdsOfTask } from '../db/runs';
import { listTaskEvents } from '../db/taskEvents';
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
import type { WorkerStore } from '../backend/worker/store';
import type { Store } from '../store';

/** The cursor and the state are read in one transaction, so a client resuming at `cursor` misses and repeats nothing. */
export function rootSnapshot(store: Store, actor: ActorContext = LOCAL_OWNER_ACTOR): RootSnapshot {
    return store.read(() => ({
        cursor: store.headCursor(),
        projects: listProjects(store.db).filter(project => canAccessProject(actor, project.id)),
        activity: activitySnapshot(store, actor),
        ...(actor.owner && { home: homedir() }),
        branchPrefix: readBranchPrefix(store.db),
        worktreeStart: readWorktreeStart(store.db),
        autopilotProfiles: readAutopilotProfiles(store.db),
        delegation: readDelegation(store.db),
        memory: readMemorySettings(store.db),
    }));
}

/** Only the chat and run fields needed for the cross-space activity view. */
function activitySnapshot(store: Store, actor: ActorContext): ActivitySnapshot {
    const chatOwner = sqlChatOwnerCondition(actor, 'chats');
    const visibleProjectFilter = actor.owner
        ? ''
        : (() => {
              const ids = [...(actor.visibleProjectIds ?? [])];
              return ids.length > 0 ? ` AND chats.project_id IN (${ids.map(() => '?').join(', ')})` : ' AND 0';
          })();
    const visibleProjectParams = actor.owner ? [] : [...(actor.visibleProjectIds ?? [])];
    const chats = store.db
        .query(`
        WITH RECURSIVE visible(id) AS (
            SELECT id FROM chats WHERE archived_at IS NULL AND ${chatOwner.sql}${visibleProjectFilter}
            UNION
            SELECT c.parent_chat_id FROM chats c JOIN visible v ON v.id = c.id
            WHERE c.parent_chat_id IS NOT NULL
        )
        SELECT chats.id, chats.project_id AS projectId, chats.title, chats.engine, chats.orchestrator_run_id AS orchestratorRunId,
               chats.parent_chat_id AS parentChatId, chats.side_chat AS sideChat, chats.archived_at AS archivedAt,
               chats.completion, chats.intermediate_reply AS intermediateReply
        FROM chats WHERE chats.id IN (SELECT id FROM visible) AND ${chatOwner.sql}${visibleProjectFilter}
    `)
        .all(...chatOwner.params, ...visibleProjectParams, ...chatOwner.params, ...visibleProjectParams) as (Omit<
        ActivityChat,
        'completion' | 'intermediateReply' | 'sideChat'
    > & {
        sideChat: number;
        completion: string | null;
        intermediateReply: string | null;
    })[];
    const runOwner = sqlChatOwnerCondition(actor, 'c');
    const runCond = actor.owner ? `(c.id IS NULL OR ${runOwner.sql})` : runOwner.sql;
    const runProjectFilter = actor.owner
        ? ''
        : (() => {
              const ids = [...(actor.visibleProjectIds ?? [])];
              return ids.length > 0 ? ` AND runs.project_id IN (${ids.map(() => '?').join(', ')})` : ' AND 0';
          })();
    const runs = store.db
        .query(`
        SELECT runs.id, runs.project_id AS projectId, runs.root_run_id AS rootRunId, runs.parent_run_id AS parentRunId,
               runs.chat_id AS chatId, runs.name, runs.summary, runs.engine, runs.status, runs.awaiting_user AS awaitingUser,
               runs.archived_at AS archivedAt, runs.finished_at AS finishedAt
        FROM runs
        LEFT JOIN runs root ON root.id = runs.root_run_id
        LEFT JOIN chats c ON c.id = COALESCE(runs.chat_id, root.chat_id)
        WHERE runs.archived_at IS NULL
          AND (
              runs.id IN (SELECT orchestrator_run_id FROM chats WHERE archived_at IS NULL)
              OR (runs.parent_run_id IS NOT NULL AND runs.status IN ('running', 'waiting_background', 'waiting_user', 'queued', 'blocked'))
          )
          AND ${runCond}${runProjectFilter}
    `)
        .all(...runOwner.params, ...visibleProjectParams) as ActivityRun[];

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
        readStates: listActorChatReadStates(store.db, actor),
        drafts: listActorActivityComposerDrafts(store.db, actor),
        newDrafts: listActorActivityNewChatDrafts(store.db, actor),
    };
}

export function projectSnapshot(
    store: Store,
    projectId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    worker?: WorkerStore,
    options?: { omitTasks?: boolean }
): ProjectSnapshot {
    return store.read(() => {
        assertProjectAccess(actor, projectId);

        const omitTasks = options?.omitTasks === true;
        const chats = listChats(store.db, projectId, actor);
        const chatIds = new Set(chats.map(chat => chat.id));
        const backendLinks = worker?.projectTaskLinks(projectId, actor.backendId) ?? [];
        const uiOrder = getProjectUiOrder(store.db, projectId, actor);
        return {
            cursor: store.headCursor(),
            project: requireProject(store, projectId),
            statuses: omitTasks ? [] : listStatuses(store.db, projectId),
            labels: omitTasks ? [] : listLabels(store.db, projectId),
            chats,
            tasks: omitTasks ? [] : listTasks(store.db, projectId),
            runs: listRuns(store.db, projectId, actor),
            chatTaskLinks: [
                ...listChatTaskLinks(store.db, projectId, actor),
                ...backendLinks.filter(link => chatIds.has(link.chatId)),
            ],
            runTaskLinks: listRunTaskLinks(store.db, projectId, actor),
            composerDrafts: listProjectComposerDrafts(store.db, projectId, actor),
            newChatDrafts: listProjectNewChatDrafts(store.db, projectId, actor),
            ...(uiOrder && { uiOrder }),
        };
    });
}

/** A task with its chats, runs and artifacts. The task is read whether or not it is archived: the snapshot has no archived tasks, and this is how a client opens one. */
export function taskDetail(store: Store, taskId: string, actor: ActorContext = LOCAL_OWNER_ACTOR): TaskDetail {
    return store.read(() => {
        const task = requireTask(store, taskId);
        assertProjectAccess(actor, task.projectId);

        return detailOf(store, task, actor);
    });
}

/**
 * `taskDetail` for the task a key such as `CAR-12` names in the project, the archived one too: how a client reads a task it met as a key in a message, with no id to ask
 * for. `not_found` for a project that does not exist and for anything that is not a key of that project (`findTaskByKey`), never `invalid`: a client reads it as "no such task".
 */
export function taskDetailByKey(
    store: Store,
    projectId: string,
    key: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): TaskDetail {
    return store.read(() => {
        assertProjectAccess(actor, projectId);
        const task = findTaskByKey(store, requireProject(store, projectId), key);

        if (!task) {
            throw notFound('Task', key);
        }

        return detailOf(store, task, actor);
    });
}

function detailOf(store: Store, task: Task, actor: ActorContext): TaskDetail {
    return {
        taskId: task.id,
        task,
        events: listTaskEvents(store.db, task.id),
        chatIds: chatIdsOfTask(store.db, task.id, actor),
        runIds: runIdsOfTask(store.db, task.id, actor),
        artifacts: listArtifactsOfTask(store.db, task.id).filter(
            artifact => !artifact.runId || isOwnerVisible(getRunOwner(store.db, artifact.runId), actor)
        ),
        attachments: listTaskAttachments(store.db, task.id).map(toTaskAttachment),
    };
}
