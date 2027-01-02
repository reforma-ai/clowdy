import { homedir } from 'node:os';
import { activeWorkPlanRunIds } from '@clowdy/protocol';

import {
    type ActorContext,
    assertProjectAccess,
    canAccessProject,
    LOCAL_OWNER_ACTOR,
    sqlChatOwnerCondition,
} from '../actor';
import {
    readAutopilotProfiles,
    readBranchPrefix,
    readDelegation,
    readMemorySettings,
    readWorktreeStart,
} from '../db/appSettings';
import { listChats } from '../db/chats';
import {
    getProjectUiOrder,
    getWorktreeNames,
    listActorActivityComposerDrafts,
    listActorActivityNewChatDrafts,
    listActorChatReadStates,
    listProjectComposerDrafts,
    listProjectNewChatDrafts,
} from '../db/clientState';
import { clean, parseJson } from '../db/json';
import { listProjects } from '../db/projects';
import { listRuns, withRunAttentionSeq } from '../db/runs';
import { requireProject } from './projects';

import type {
    ActivityChat,
    ActivityRun,
    ActivitySnapshot,
    Project,
    ProjectSnapshot,
    RootSnapshot,
    Run,
    WorkPlan,
} from '@clowdy/protocol';
import type { WorkerStore } from '../backend/worker/store';
import type { Store } from '../store';

/** The cursor and the state are read in one transaction, so a client resuming at `cursor` misses and repeats nothing. */
export function rootSnapshot(store: Store, actor: ActorContext = LOCAL_OWNER_ACTOR): RootSnapshot {
    return store.read(() => {
        const seen = {
            cursor: store.headCursor(),
            projects: listProjects(store.db)
                .filter(project => canAccessProject(actor, project.id))
                .map(project => projectFor(actor, project)),
            activity: activitySnapshot(store, actor),
        };
        // Somebody who sees only chats gets this and no more: a setting added below stays out of their snapshot.
        if (actor.chatsOnly) return seen;
        return {
            ...seen,
            ...(actor.owner && { home: homedir() }),
            branchPrefix: readBranchPrefix(store.db),
            worktreeStart: readWorktreeStart(store.db),
            autopilotProfiles: readAutopilotProfiles(store.db),
            delegation: readDelegation(store.db),
            memory: readMemorySettings(store.db),
        };
    });
}

/** A project as the actor may see it: somebody who sees only chats gets no settings of it, such as the setup command of its worktrees. */
function projectFor(actor: ActorContext, project: Project): Project {
    if (!actor.chatsOnly) return project;
    const { id, name, taskPrefix, createdAt, position } = project;
    return {
        id,
        name,
        taskPrefix,
        createdAt,
        position,
        settings: {},
        folders: project.folders.map(({ id, path, settings }) => ({
            id,
            path,
            ...(settings?.name && { settings: { name: settings.name } }),
        })),
    };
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
               chats.parent_chat_id AS parentChatId, chats.automation_run_id AS automationRunId, chats.side_chat AS sideChat, chats.archived_at AS archivedAt,
               chats.completion, chats.intermediate_reply AS intermediateReply, chats.work_pending AS workPending
        FROM chats WHERE chats.id IN (SELECT id FROM visible) AND ${chatOwner.sql}${visibleProjectFilter}
    `)
        .all(...chatOwner.params, ...visibleProjectParams, ...chatOwner.params, ...visibleProjectParams) as (Omit<
        ActivityChat,
        'completion' | 'intermediateReply' | 'sideChat' | 'workPending'
    > & {
        sideChat: number;
        workPending: number;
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
               runs.chat_id AS chatId, runs.name, runs.summary, runs.engine, runs.status, runs.awaiting_user AS awaitingUser, runs.auto_answer AS autoAnswer,
               runs.archived_at AS archivedAt, runs.finished_at AS finishedAt,
               runs.work_plan AS workPlan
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
        .all(...runOwner.params, ...visibleProjectParams) as (Omit<
        ActivityRun,
        'awaitingUser' | 'autoAnswer' | 'workPlan'
    > & {
        awaitingUser: number;
        autoAnswer: string | null;
        workPlan: string | null;
    })[];

    const parsedChats = chats.map(chat =>
        clean({
            ...chat,
            sideChat: chat.sideChat ? true : undefined,
            workPending: chat.workPending ? true : undefined,
            completion: parseJson<ActivityChat['completion']>(chat.completion),
            intermediateReply: parseJson<ActivityChat['intermediateReply']>(chat.intermediateReply),
        })
    );
    const readStates = listActorChatReadStates(store.db, actor);
    const keepWorkPlanIds = activeWorkPlanRunIds(parsedChats, runs, readStates);

    return {
        chatCompletions: true,
        failureReads: true,
        questionReads: true,
        chats: parsedChats,
        runs: runs.map(run =>
            withRunAttentionSeq(
                store.db,
                clean({
                    ...run,
                    awaitingUser: run.awaitingUser ? true : undefined,
                    autoAnswer: parseJson<ActivityRun['autoAnswer']>(run.autoAnswer),
                    workPlan: keepWorkPlanIds.has(run.id) ? parseJson<WorkPlan>(run.workPlan) : undefined,
                })
            )
        ),
        readStates,
        drafts: listActorActivityComposerDrafts(store.db, actor),
        newDrafts: listActorActivityNewChatDrafts(store.db, actor),
    };
}

/** Results are most of a long history's weight, and only the card of a sub-agent in an open chat shows one. */
function withoutResult({ result, ...run }: Run): Run {
    return result && run.parentRunId ? { ...run, hasResult: true } : run;
}

export function projectSnapshot(
    store: Store,
    projectId: string,
    actor: ActorContext = LOCAL_OWNER_ACTOR,
    worker?: WorkerStore,
    options?: { omitResults?: boolean }
): ProjectSnapshot {
    return store.read(() => {
        assertProjectAccess(actor, projectId);

        const chats = listChats(store.db, projectId, actor);
        const chatIds = new Set(chats.map(chat => chat.id));
        const backendLinks = worker?.projectTaskLinks(projectId, actor.backendId) ?? [];
        const seen = {
            cursor: store.headCursor(),
            project: projectFor(actor, requireProject(store, projectId)),
            statuses: [],
            labels: [],
            chats,
            tasks: [],
            runs: listRuns(store.db, projectId, actor).map(options?.omitResults ? withoutResult : run => run),
            chatTaskLinks: backendLinks.filter(link => chatIds.has(link.chatId)),
            runTaskLinks: [],
        };
        if (actor.chatsOnly) return seen;
        const uiOrder = getProjectUiOrder(store.db, projectId, actor);
        return {
            ...seen,
            composerDrafts: listProjectComposerDrafts(store.db, projectId, actor),
            newChatDrafts: listProjectNewChatDrafts(store.db, projectId, actor),
            ...(uiOrder && { uiOrder }),
            worktreeNames: getWorktreeNames(store.db, projectId, actor),
        };
    });
}
