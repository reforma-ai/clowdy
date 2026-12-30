import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isTerminalRunStatus } from '@clowdy/protocol';

import { actorChatOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { backendLinkOf, workerStoreFor } from '../backend/client';
import { assertTaskCanStart, readTaskForChat, sameTaskSource, taskCacheScope } from '../backend/taskStart';
import { cachedSpaceBranchPrefix, spaceBranchPrefix } from '../backend/worker/settings';
import { readBranchPrefix } from '../db/appSettings';
import { getChat, listChatDescendants, listChats, runsOfChat } from '../db/chats';
import { getRun, listActiveRuns, setRunWork } from '../db/runs';
import { recordUsage } from '../db/usage';
import { listWorkflowRuns } from '../db/workflowRuns';
import { chatsOfWorkspace } from '../db/workspaces';
import {
    chatFolder,
    createChat,
    deleteChat,
    promoteChat,
    renameChat,
    requireChat,
    setChatArchived,
    setChatAutopilot,
    setChatMode,
    setChatModel,
    titleFrom,
} from '../domain/chats';
import { gitRead } from '../domain/git';
import { resolvePlace } from '../domain/places';
import { requireProject } from '../domain/projects';
import { removeChatWorkspace } from '../domain/workspaceRemoval';
import {
    assertChatAvailable,
    assertManagedWorkspacePath,
    assertNoPendingChatChange,
    placeOf,
    readRepository,
} from '../domain/workspaces';
import { conflict, errorMessage, invalid, notFound, unauthorized, unavailable } from '../errors';
import { prepareEdit } from '../runs/edit';
import { prepareFork } from '../runs/fork';
import { canHandOff, requireEnabled, sendMessage } from '../runs/messages';
import { boundNote } from '../runs/prompts';
import { isAtRest } from '../runs/queue';
import { PROMOTED_SESSION_PREFIX, sessionReconstructionPrefix } from '../runs/sessionReconstruction';

import type { Chat, ChatWorkspaceChoice, ChatWorktreeChoice } from '@clowdy/protocol';
import type { CachedTask, WorkerStore } from '../backend/worker/store';
import type { RemovedChatWorkspace } from '../domain/workspaceRemoval';
import type { RepositoryFacts } from '../domain/workspaces';
import type { Store } from '../store';
import type { AsyncHandlers, CommandOf, Handlers, Services } from './context';

/** `origin` is asked over the network. */
const LS_REMOTE_TIMEOUT_MS = 20_000;

type ChatCommand =
    | 'chat.create'
    | 'chat.promote'
    | 'chat.rename'
    | 'chat.setMode'
    | 'chat.setAutopilot'
    | 'chat.setModel'
    | 'chat.compact'
    | 'chat.setArchived'
    | 'chat.delete'
    | 'chat.send'
    | 'chat.removeQueued'
    | 'chat.moveQueued'
    | 'chat.sendQueued';

interface WorkflowTree {
    chatId: string;
    tree: Chat[];
    live: Set<string>;
}

/**
 * A chat that is archived or deleted takes the workflows its tree started with it (spec section 7): their runs are cancelled, and the workers that are working for them are stopped
 * now, because the archive and the delete refuse a tree with an agent still working ("Stop it first"), and the host would stop the workers only a moment after the runs are cancelled.
 * Nothing is cancelled unless every tree can then go on: a chat whose own agents, or a thread that is not a worker of one of these runs, are still working is refused as it always
 * was, with its workflows still running, and the person stops that work first. Several trees are judged before any of them is cancelled, so one refusal leaves the others running.
 */
export function cancelWorkflowsOfTrees(services: Services, chatIds: readonly string[], reason: string): void {
    const plans = chatIds.map(chatId => workflowTree(services.store, chatId));

    for (const plan of plans) {
        if (plan.live.size > 0) refuseBusyTree(services, plan);
    }

    for (const plan of plans) {
        if (plan.live.size > 0) stopWorkflowTree(services, plan, reason);
    }
}

function cancelWorkflowsOfTree(services: Services, chatId: string, reason: string): void {
    cancelWorkflowsOfTrees(services, [chatId], reason);
}

function workflowTree(store: Store, chatId: string): WorkflowTree {
    const tree = [requireChat(store, chatId), ...listChatDescendants(store.db, chatId).map(each => each.chat)];

    return {
        chatId,
        tree,
        live: new Set(
            tree.flatMap(chat =>
                listWorkflowRuns(store.db, { originChatId: chat.id, states: ['queued', 'running'] }).map(run => run.id)
            )
        ),
    };
}

/** An agent run that is not a worker of a workflow still queued or running in this space. Deleting the space must refuse it and cancel nothing. */
export function activeWorkOutsideLiveWorkflows(store: Store, projectId: string): boolean {
    const live = new Set(listWorkflowRuns(store.db, { projectId, states: ['queued', 'running'] }).map(run => run.id));

    return listActiveRuns(store.db).some(run => {
        if (run.projectId !== projectId) return false;

        const chatId = run.chatId ?? getRun(store.db, run.rootRunId)?.chatId;
        const chat = chatId ? getChat(store.db, chatId) : undefined;

        return !(chat?.workflowRunId !== undefined && live.has(chat.workflowRunId));
    });
}

function refuseBusyTree({ store }: Services, plan: WorkflowTree): void {
    const isWorker = (chat: Chat) => chat.workflowRunId !== undefined && plan.live.has(chat.workflowRunId);
    const busy = (chat: Chat) => runsOfChat(store.db, chat.id).some(run => !isTerminalRunStatus(run.status));

    for (const chat of plan.tree) {
        assertChatAvailable(store, chat.id);

        // Refused as the command would refuse it (`stoppedSubtree`), but naming the chat that is in the way: it is no worker, so nothing here stops it.
        if (!isWorker(chat) && busy(chat)) {
            throw conflict(
                chat.id === plan.chatId
                    ? 'The agents of this chat are still working. Stop the chat first.'
                    : `The thread "${chat.title}" below this chat is still working. Stop it first.`
            );
        }
    }
}

function stopWorkflowTree({ store, runs, workflows }: Services, plan: WorkflowTree, reason: string): void {
    const isWorker = (chat: Chat) => chat.workflowRunId !== undefined && plan.live.has(chat.workflowRunId);

    for (const chat of plan.tree) {
        workflows.cancelForChat(chat.id, reason);
    }

    for (const chat of plan.tree.filter(isWorker)) {
        for (const listed of runsOfChat(store.db, chat.id)) {
            const run = runs.require(listed.id);

            // A sub-agent is ended by cancelling the run it is inside, including one whose own turn has already finished. Cancelling the sub-agent
            // itself is refused while that run is the one that owns it.
            if (run.origin === 'native') continue;

            runs.cancel(run.id, reason);
        }
    }
}

/** Roots of the space: a workflow a thread started is reached from the thread's root, and judged with it. */
export function projectChatRoots(store: Store, projectId: string): string[] {
    return listChats(store.db, projectId)
        .filter(chat => chat.parentChatId === undefined)
        .map(chat => chat.id);
}

/** The worktree a `chat.create` asks for: `main` is the folder's own checkout, which has no worktree row. */
const worktreeOf = (choice: ChatWorkspaceChoice | undefined): ChatWorktreeChoice | undefined =>
    choice?.mode === 'main' ? undefined : choice;

interface BackendChatTask {
    worker: WorkerStore;
    link: NonNullable<ReturnType<WorkerStore['linkOf']>>;
    task: CachedTask;
}

function backendTaskNotes(services: Services, chatId: string): string[] | undefined {
    const chat = getChat(services.store.db, chatId);
    if (!chat || chat.orchestratorRunId) return undefined;
    const worker = workerStoreFor(services.config.dataDir);
    const link = worker.linkOf(chat.projectId);
    const taskIds = link ? worker.localTasks(link.membership.backendId, chatId, link.spaceId) : [];
    if (!link || taskIds.length === 0) {
        if (worker.localTaskBackends(chatId).length)
            throw unavailable('The backend Space changed before this chat started. Start the task from its Space');
        return undefined;
    }
    const scope = taskCacheScope(link, services.actor);
    return taskIds.flatMap(id => {
        const cached = worker.cachedTask(scope, id);
        void readTaskForChat(worker, link, id, services.actor).catch(() => undefined);
        if (!cached) return [];
        assertTaskCanStart(cached);
        return [boundNote(cached), ...(cached.description ? [`Cached task description:\n${cached.description}`] : [])];
    });
}

/**
 * Makes the chat of a `chat.create`: the project and the agent are judged, the worktree row is made from what the async handler read of the repository (a `main` choice has none: the
 * chat works in the folder as it is, and what the choice asks of git is done before this runs). In a transaction, as every handler is.
 */
function makeChat(
    services: Services,
    command: CommandOf<'chat.create'>,
    repository?: RepositoryFacts,
    backend?: BackendChatTask
) {
    const { store, runs, config } = services;
    const project = requireProject(store, command.projectId);

    // An unknown agent is refused here; one that is switched off waits for the first message, which says so.
    if (command.engine) {
        runs.resolveEngine(project, command.engine);
    }

    // A chat made for a task is linked to it: its first message assigns the orchestrator (`sendMessage`).
    let task: CachedTask | undefined;
    if (backend) {
        if (!sameTaskSource(backend.link, backend.worker.linkOf(project.id)))
            throw unavailable('The backend Space changed while creating the chat. Try again');
        const latest = backend.worker.cachedTask(taskCacheScope(backend.link, services.actor), backend.task.id);
        if (!latest) throw notFound('Task', backend.task.id);
        assertTaskCanStart(latest);
        task = latest;
    } else {
        if (command.taskId) throw unavailable('Link this project to a backend Space before starting a task');
    }
    const { workspace, taskId: _, ...rest } = command;
    const worktree = worktreeOf(workspace);
    const owner = actorChatOwner(services.actor ?? LOCAL_OWNER_ACTOR);

    const chat = createChat(
        store,
        {
            ...rest,
            owner,
            ...(task && !command.title?.trim() && { title: titleFrom(task.title) }),
            ...(worktree && { workspace: worktree }),
            ...(repository && { repository }),
        },
        config
    );

    if (command.annotationDraft) {
        services.attachments.bindAnnotationDraft(
            project.id,
            chat.id,
            command.annotationDraft.draftId,
            command.annotationDraft.screenshotIds,
            services.actor ?? LOCAL_OWNER_ACTOR
        );
    }

    if (backend) {
        const { worker, link, task } = backend;
        const { backendId } = link.membership;
        if (worker.recordLocalTask(backendId, link.spaceId, chat.id, task.id)) {
            store.afterRollback(() => worker.removeLocalTask(backendId, link.spaceId, chat.id, task.id));
            store.emit(project.id, {
                type: 'link.chatTask',
                link: { chatId: chat.id, taskId: task.id },
                present: true,
            });
        }
    }

    return chat;
}

export const chatHandlers: Pick<Handlers, ChatCommand> = {
    /** A chat with no `workspace`, which works in the folder as it is. Any `workspace` waits for git and is the async handler's: `executeCommand` never gives it to this one. */
    'chat.create': (services, command) => {
        if (command.workspace !== undefined) {
            throw new Error('chat.create with a workspace waits for git: run it with executeCommandAsync');
        }
        if (command.taskId) {
            throw new Error('chat.create with a backend task must run with executeCommandAsync');
        }

        return { chat: makeChat(services, command) };
    },

    'chat.promote': ({ store, runs, threads }, command) => {
        const before = requireChat(store, command.chatId);
        const chat = promoteChat(store, command.chatId);
        if (before.parentChatId) {
            const run = chat.orchestratorRunId ? runs.require(chat.orchestratorRunId) : undefined;
            if (run?.sessionId) runs.setSessionId(run.id, `${PROMOTED_SESSION_PREFIX}${run.sessionId}`);
            threads.forgetNotice(before.parentChatId, chat.id);
        }
        return { chat };
    },

    'chat.rename': ({ store }, command) => ({ chat: renameChat(store, command.chatId, command.title) }),

    'chat.setMode': ({ store }, command) => ({ chat: setChatMode(store, command.chatId, command.mode) }),

    'chat.setAutopilot': ({ store }, command) => ({ chat: setChatAutopilot(store, command.chatId, command.policy) }),

    'chat.setModel': ({ store, runs }, command) => {
        if (command.engine) {
            runs.resolveEngine(requireProject(store, requireChat(store, command.chatId).projectId), command.engine);
        }

        const before = requireChat(store, command.chatId);
        const chat = setChatModel(store, command.chatId, command);

        // The orchestrator's next turn reads its own row.
        if (chat.orchestratorRunId) {
            runs.setChoice(chat.orchestratorRunId, { model: chat.model, effort: chat.effort, fast: chat.fast });
            if (chat.model !== before.model || chat.engine !== before.engine) {
                setRunWork(store.db, chat.orchestratorRunId, { strictModel: null });
            }
        }

        return { chat };
    },

    /**
     * Compacts the chat's conversation: runs the agent's own compact command as a turn of the orchestrator when it has one, or resets the session into a
     * fresh `session-handoff` when it does not. An orchestrator that works or waits for background work gets it once finished through the chat's queue
     * (`ChatQueue.compact`). Like `chat.setModel` it is not activity, so the chat's `updatedAt` stays.
     */
    'chat.compact': ({ store, runs, agents, driver, queue }, command) => {
        const chat = requireChat(store, command.chatId);
        const run = chat.orchestratorRunId ? runs.require(chat.orchestratorRunId) : undefined;

        if (sessionReconstructionPrefix(run?.sessionId)) {
            throw invalid('Send a message before compacting this moved chat');
        }

        if (!run?.sessionId) {
            throw invalid('This chat has no conversation to compact yet');
        }

        const message = agents.compactCommand(run.engine);

        requireEnabled(agents, run.engine);

        if (message === undefined && isTerminalRunStatus(run.status)) {
            assertNoPendingChatChange(store, chat.id);
            if (!canHandOff(run) || !driver.canHandOffSession(run.id)) {
                throw conflict('Wait for the current turn to finish or stop it before compacting');
            }
        }

        queue.compact(chat, run, message);

        return { chatId: chat.id, runId: run.id };
    },

    /** Archiving takes the chat's threads along; bringing it back brings only the chat (`setChatArchived`). */
    'chat.setArchived': (services, command) => {
        if (command.archived) {
            cancelWorkflowsOfTree(services, command.chatId, 'The chat that started the workflow was archived');
        }

        return { chat: setChatArchived(services.store, command.chatId, command.archived) };
    },

    /** The chat goes with every thread below it, each announced on its own (`deleteChat`). The worktree and its branch stay; one that is to go is `chatAsyncHandlers`'s. */
    'chat.delete': (services, command) => {
        cancelWorkflowsOfTree(services, command.chatId, 'The chat that started the workflow was deleted');
        deleteChat(services.store, command.chatId, services.attachments);

        return { chatId: command.chatId };
    },

    /** The person's message: see `sendMessage`. */
    'chat.send': (services, command) => {
        const { chatId, runId, projectId } = sendMessage(services, command.chatId, {
            text: command.text,
            attachmentIds: command.attachmentIds,
            mode: command.mode === 'handoff' ? undefined : command.mode,
            queueAfter: command.queueAfter,
            editorContext: command.editorContext,
            browserContext: command.browserContext,
            annotations: command.annotations,
            annotationRevision: command.annotationRevision,
            quotes: command.quotes,
            reply: command.reply,
            sessionHandoff: command.sessionHandoff,
            idleContextThreshold: command.idleContextThreshold,
            handoffs: command.handoffs,
            handoffDoc: command.handoffDoc,
            backendTaskNotes: backendTaskNotes(services, command.chatId),
        });

        recordUsage(services.store.db, { projectId, at: Date.now(), messages: 1 });

        return { chatId, runId };
    },

    'chat.removeQueued': ({ queue }, command) => ({
        chat: queue.remove(command.chatId, command.itemId, command.keepFiles),
    }),

    'chat.moveQueued': ({ queue }, command) => ({ chat: queue.move(command.chatId, command.itemId, command.index) }),

    /** A message that goes out at once is refused like `chat.send` for an agent that is switched off; a steer of a running turn needs nothing new of it. */
    'chat.sendQueued': ({ store, runs, agents, queue, hostedExecutions, actor, stageDirectBrowserTurn }, command) => {
        const chat = requireChat(store, command.chatId);
        const run = chat.orchestratorRunId ? runs.require(chat.orchestratorRunId) : undefined;

        if (run && isAtRest(run)) {
            requireEnabled(agents, run.engine);
        }

        return queue.sendNow(
            command.chatId,
            command.itemId,
            stageDirectBrowserTurn ?? (runId => hostedExecutions?.stage(runId, actor))
        );
    },
};

/**
 * `chat.fork` and `chat.edit` ask the agent to copy its session first: see `prepareFork` and `prepareEdit`. `chat.delete` waits for retained agent sessions
 * to close. With `removeWorkspace` it and `chat.setArchived` also wait for git to remove the worktree and its branch before the chat goes (`removeWithChat`).
 */
export const chatAsyncHandlers: Pick<
    AsyncHandlers,
    'chat.create' | 'chat.fork' | 'chat.edit' | 'chat.setArchived' | 'chat.delete'
> = {
    /**
     * A task can require a backend read. A `workspace` waits for git after the task, agent, folder and project have been checked.
     *
     * A worktree, new or existing: the repository is read first (`readRepository`), and the transaction checks the choice against what was read and makes the row, with no git inside
     * it. The worktree itself is made by the chat's first turn (`prepareWorkspace`).
     *
     * The folder's own checkout **on a branch** (`{ mode: 'main', branch }`): the checkout is switched first, by the Changes sidebar's own switch (`GitSwitch`, with all of its
     * refusals, on the folder's line of writes), and the chat is made only once git is done, in the transaction, so a refusal leaves no chat and the repository as it was, and the first
     * turn can only start on the branch the person chose. What is left to go wrong after the switch is the store itself. A switch that was made with something to tell (a failing
     * `post-checkout` hook, commits a detached HEAD left on no branch) gives it back as `warning`. A branch the checkout is on is the answer it already is, and no git changes anything.
     */
    'chat.create': async (services, command) => {
        const { config, store, runs, gitSwitch } = services;
        const choice = command.workspace;

        const project = requireProject(store, command.projectId);

        if (command.engine) {
            runs.resolveEngine(project, command.engine);
        }

        const worker = command.taskId ? workerStoreFor(config.dataDir) : undefined;
        const link = worker?.linkOf(project.id);
        const backend =
            worker && link && command.taskId
                ? { worker, link, task: await readTaskForChat(worker, link, command.taskId, services.actor) }
                : undefined;

        if (!choice) return () => ({ chat: makeChat(services, command, undefined, backend) });

        const folder = chatFolder(project, command.folderId);
        if (command.taskId && !backend)
            throw unavailable('Link this project to a backend Space before starting a task');

        if (choice.mode !== 'main') {
            const actor = services.actor ?? LOCAL_OWNER_ACTOR;
            if (!actor.owner && choice.mode === 'existing') {
                assertManagedWorkspacePath(services.config, project, choice.path);
            }
            if (!existsSync(folder.path)) {
                throw invalid(`The folder ${folder.path} is missing`);
            }

            const resolvedPrefix =
                choice.mode === 'new' && choice.branchPrefix === undefined && choice.branchName === undefined
                    ? ((backend
                          ? cachedSpaceBranchPrefix(config.dataDir, project.id)
                          : await spaceBranchPrefix(config.dataDir, project.id)) ?? readBranchPrefix(store.db))
                    : undefined;
            const resolvedCommand =
                resolvedPrefix !== undefined && choice.mode === 'new'
                    ? { ...command, workspace: { ...choice, branchPrefix: resolvedPrefix } }
                    : command;
            const repository = await readRepository(folder, choice.mode === 'new' ? choice.base : undefined);

            return () => {
                const chat = makeChat(services, resolvedCommand, repository, backend);
                return {
                    chat,
                    ...(choice.mode === 'new' &&
                        chat.workspace && { workspaceOrderPath: placeOf(chat.workspace.path) }),
                };
            };
        }

        const { warning } = await gitSwitch.switch(project, resolvePlace(store, project, folder.id), {
            branch: choice.branch,
        });

        return () => ({
            chat: makeChat(services, command, undefined, backend),
            ...(warning !== undefined && { warning }),
        });
    },

    'chat.fork': async (services, command) => (await prepareFork(services, command.chatId, command.itemId)).apply,

    'chat.edit': (services, command) =>
        prepareEdit(services, command.chatId, command.itemId, {
            text: command.text,
            attachmentIds: command.attachmentIds,
            quotes: command.quotes,
            reply: command.reply,
            handoffs: command.handoffs,
            handoffDoc: command.handoffDoc,
        }),

    'chat.setArchived': async (services, command) => {
        assertRemovalAsked(command);
        if (!command.archived) throw invalid('A chat that is brought back keeps its worktree');

        return removeWithChat(services, command, 'archived', () => ({
            chat: setChatArchived(services.store, command.chatId, true),
        }));
    },

    'chat.delete': async (services, command) => {
        assertRemovalAsked(command);

        if (!command.removeWorkspace) {
            const closing = closeIdleSessions(services, workflowTree(services.store, command.chatId));
            if (closing) await closing;

            return () => chatHandlers['chat.delete'](services, command);
        }

        return removeWithChat(services, command, 'deleted', workspaceId => {
            deleteChat(services.store, command.chatId, services.attachments, workspaceId);

            return { chatId: command.chatId };
        });
    },
};

type RemovalCommand = CommandOf<'chat.delete'> | CommandOf<'chat.setArchived'>;

/** The choices alone do not remove anything: a client that forgot to ask is told, instead of a worktree that goes or stays unexpectedly. */
function assertRemovalAsked(command: RemovalCommand): void {
    if (command.workspaceRemoval !== undefined && command.removeWorkspace !== true) {
        throw invalid('The choices of a worktree removal need removeWorkspace');
    }
}

/**
 * Refuses a tree at work, and closes the agent sessions it keeps open: those of the chats in `linked` too, which are at rest. Nothing when there is none to wait for, so a removal
 * then takes its place on the line of the worktree before a turn can start.
 */
function closeIdleSessions(
    services: Services,
    plan: WorkflowTree,
    linked: readonly string[] = []
): Promise<unknown> | undefined {
    refuseBusyTree(services, plan);

    const chatIds = new Set([...plan.tree.map(chat => chat.id), ...linked]);
    const closing = [...chatIds]
        .flatMap(id => runsOfChat(services.store.db, id))
        .map(run => services.driver.closeIdleSession(run.id))
        .filter(each => each !== undefined);

    return closing.length > 0 ? Promise.all(closing) : undefined;
}

/**
 * Deletes or archives a chat together with its worktree: git first, then the chat (`settleChat`), and the branch on `origin` last, once the chat is settled for good. So a network
 * or a sign-in that fails costs nothing but a `warning` in the answer.
 */
async function removeWithChat(
    services: Services,
    command: RemovalCommand,
    done: 'archived' | 'deleted',
    settleChat: (workspaceId: string) => Record<string, unknown>
): Promise<() => unknown> {
    const { store, config } = services;
    const chat = requireChat(store, command.chatId);
    // An archived chat of the same worktree may still hold a session open in it.
    const archived = (chat.workspace ? chatsOfWorkspace(store.db, chat.workspace.id) : []).filter(
        id => getChat(store.db, id)?.archivedAt !== undefined
    );

    const closing = closeIdleSessions(services, workflowTree(store, chat.id), archived);
    if (closing) await closing;
    cancelWorkflowsOfTree(services, chat.id, `The chat that started the workflow was ${done}`);

    const { workspaceId, origin } = await removeChatWorkspace(
        store,
        config,
        chat.id,
        services,
        command.workspaceRemoval
    );

    if (!origin) return () => settleChat(workspaceId);

    const settled = store.tx(() => settleChat(workspaceId));
    const warning = await deleteOriginBranch(services, chat.projectId, origin);

    return () => ({ ...settled, ...(warning !== undefined && { warning }) });
}

/**
 * Deletes the branch of a removed worktree on `origin`, with the permission `workspace.remove` asks for: Team GitHub in a linked space when it is granted, else the machine
 * owner's own access. Never throws: what went wrong is the warning. A branch that `origin` no longer has (the forge deleted it with the merge) is what was asked for.
 */
async function deleteOriginBranch(
    services: Services,
    projectId: string,
    { folder, branch, pin }: NonNullable<RemovedChatWorkspace['origin']>
): Promise<string | undefined> {
    const { store, config, gitSwitch, deleteLinkedOrigin, actor = LOCAL_OWNER_ACTOR } = services;
    const cwd = folder.path;
    const forget = () =>
        gitRead(cwd, ['update-ref', '-d', `refs/remotes/origin/${branch}`, ...(pin ? [pin.commit] : [])]);

    try {
        if (!pin) throw conflict('Its address or its last fetched commit could not be confirmed');

        const project = requireProject(store, projectId);
        const linked = backendLinkOf(config.dataDir, projectId) !== undefined;
        const beforeEffect = () => undefined;

        if (linked && deleteLinkedOrigin) {
            const status = await deleteLinkedOrigin({
                actor,
                project,
                folderId: folder.id,
                record: {
                    operationId: `chat-worktree:${randomUUID()}`,
                    journalId: randomUUID(),
                    fingerprint: createHash('sha256')
                        .update(JSON.stringify([projectId, folder.id, pin]))
                        .digest('hex'),
                    path: cwd,
                },
                origin: pin,
                beforeEffect,
            });

            if (status === 'deleted') {
                await forget();

                return undefined;
            }
        }

        if (!actor.owner) {
            throw unauthorized(
                linked
                    ? 'Team GitHub permission is required to delete remote branches on a shared machine'
                    : 'Only the machine owner can delete remote branches'
            );
        }

        await gitSwitch.deleteConfirmedOriginBranch(project, { folder, path: cwd }, pin, beforeEffect);

        return undefined;
    } catch (error) {
        if (await isGoneOnOrigin(services, cwd, branch)) {
            await forget();

            return undefined;
        }

        // One sentence: advice such as "Preview the removal again" has nothing left to act on.
        const [reason = ''] = errorMessage(error).split(/\.(?:\s|$)/);

        return `Couldn't delete ${branch} on origin: ${reason}`;
    }
}

/** Whether `origin` answers that it has no such branch. One that does not answer is a no. */
async function isGoneOnOrigin({ gitSwitch }: Services, cwd: string, branch: string): Promise<boolean> {
    try {
        const env = await gitSwitch.environment.of(cwd);
        const listed = await gitRead(cwd, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], {
            env,
            timeoutMs: LS_REMOTE_TIMEOUT_MS,
        });

        return listed.ok && listed.stdout.trim() === '';
    } catch {
        return false;
    }
}
