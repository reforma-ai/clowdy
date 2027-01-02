import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import {
    delegationProfiles,
    isTerminalRunStatus,
    mainFolder,
    mergeContext,
    mergeContextPolicy,
    mergeToolDeny,
    shownRunReason,
    shownRunStatus,
} from '@clowdy/protocol';

import { getChatOwner, LOCAL_OWNER_ACTOR, memberActor, sameChatOwner } from '../actor';
import { BackendTaskClient, backendLinkOf, workerStoreFor } from '../backend/client';
import { cachedSpaceBranchPrefix } from '../backend/worker/settings';
import {
    type DelegationSnapshot,
    delegatedSnapshot,
    readBranchPrefix,
    readDelegation,
    readRoleCatalog,
    readThreadLimits,
    setDelegationSnapshot,
} from '../db/appSettings';
import { getStoredAutomationRun } from '../db/automationRuns';
import { getChat, listChatDescendants, listChats, listChildChats, setChatAutomation } from '../db/chats';
import { lastUserItem, lastUserSeq, listItems, nextSeq } from '../db/items';
import { getProject } from '../db/projects';
import { getRun, getRunWork, setRunWork } from '../db/runs';
import { listWorkflowRuns } from '../db/workflowRuns';
import { getWorkspace } from '../db/workspaces';
import {
    archiveStoppedChats,
    chatDepth,
    chatFolder,
    createChat,
    firstWords,
    inSameTree,
    isBelow,
    requireChat,
    stoppedSubtree,
} from '../domain/chats';
import {
    assertChatAvailable,
    assertWorkspaceAvailable,
    branchNameFor,
    pathKey,
    readRepository,
    runPlace,
} from '../domain/workspaces';
import { CommandError, conflict, errorMessage, invalid, notFound, unavailable } from '../errors';
import { newId } from '../ids';
import { isFolder } from './driver';
import { prepareFork } from './fork';
import { sendMessage } from './messages';
import { FORKED_THREAD_ASSIGNMENT } from './prompts';
import { isAtRest } from './queue';
import { clip } from './tool-kit';
import { STOPPED_TO_SEND_REASON } from './transitions';

import type { Database } from 'bun:sqlite';
import type {
    AgentModels,
    AgentUsage,
    BackendTaskDetail,
    Chat,
    MessageSource,
    Project,
    QueuedMessageMode,
    Run,
    StreamItem,
} from '@clowdy/protocol';
import type { AttachmentsService } from '../attachments/service';
import type { Config } from '../config';
import type { NewChat } from '../domain/chats';
import type { RepositoryFacts } from '../domain/workspaces';
import type { AgentRegistry } from '../engine/acp/registry';
import type { Store } from '../store';
import type { RunDriver } from './driver';
import type { Delivery } from './messages';
import type { ThreadNotices } from './notices';
import type { ChatQueue } from './queue';
import type { RunService } from './service';

/**
 * How a thread stands, in one word, as its parent reads it: `working` (its turn runs, or waits for a slot or a task it depends on), `asking` (it waits for
 * the person's answer), `idle` (its turn is over; it may still have background work open), `failed`, `stopped` (a Stop ended it), `interrupted` (a
 * restart cut it off), `new` (no message has started it yet).
 */
export type ThreadState = 'working' | 'asking' | 'idle' | 'failed' | 'stopped' | 'interrupted' | 'new';

/** The state of a thread from its orchestrator run (`undefined` for a thread whose first message has not made one). */
export function threadState(run: Run | undefined): ThreadState {
    if (!run) {
        return 'new';
    }

    // A run that rests for its background work while its agent asks reads as asking (`shownRunStatus`).
    switch (shownRunStatus(run)) {
        case 'queued':
        case 'running':
        case 'blocked':
            return 'working';
        case 'waiting_user':
            return 'asking';
        case 'succeeded':
        case 'waiting_background':
            return 'idle';
        case 'failed':
            return 'failed';
        case 'cancelled':
            // Stop and send rests the run only until the message it made room for starts the next turn.
            return run.statusReason === STOPPED_TO_SEND_REASON ? 'working' : 'stopped';
        case 'interrupted':
            return 'interrupted';
    }
}

/**
 * The final answer of the thread's latest turn: the last message its orchestrator said after the last `user` item (the message that turn answers), which
 * is what the engines report as a turn's result. What it said on the way (between its tool calls) is not part of it. `undefined` when it said nothing yet;
 * mid-turn it is the latest message so far. `after` leaves out what came before it too: a turn the agent started by itself answers no `user` item.
 */
export function lastTurnText(db: Database, runId: string, after = 0): string | undefined {
    return listItems(db, runId, Math.max(lastUserSeq(db, runId), after))
        .flatMap(({ body }) =>
            body.kind === 'assistant' && body.presentation !== 'progress' && body.text.trim() ? [body.text.trim()] : []
        )
        .at(-1);
}

/** What the agent of a chat is told before a message another thread of its tree sent it; the stream shows the message alone, with who sent it. */
export function threadMessage(sender: Chat, text: string): string {
    return `[Message from thread "${sender.title}" (${sender.id})]\n\n${text}`;
}

/** Whether a peer run is actively executing a turn right now, excluding idle, queued, waiting-user, and terminal runs. */
function isBroadcastRecipientRun(run: Run): boolean {
    return !isAtRest(run) && shownRunStatus(run) === 'running';
}

function worktreeBroadcastMessage(sender: Chat, worktree: string, text: string): string {
    return `[Worktree broadcast from "${sender.title}" (${sender.id}) in ${worktree}]\n\n${text}\n\n(Informational coordination notice for active chats in this worktree. Adjust your work if affected; do not reply or broadcast an acknowledgement.)`;
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** A stream item as one short line, for `thread_log`. */
export function describeItem({ body }: StreamItem): string {
    switch (body.kind) {
        case 'user': {
            const { from } = body;

            // A notice of threads that stopped has no words of its own: the line says how each thread stopped.
            if (from?.kind === 'threadNotice') {
                return `notice: ${from.threads.map(thread => `"${thread.title}" ${thread.outcome}`).join(', ')}`;
            }

            const writer = !from
                ? 'person'
                : from.kind === 'autopilot'
                  ? 'autopilot'
                  : from.kind === 'workflow'
                    ? `workflow "${from.name}" (${from.runId}) ${from.state}`
                    : from.kind === 'automation'
                      ? `automation "${from.automationName}" (${from.runId}, step ${from.stepId})`
                      : from.kind === 'ci'
                        ? `CI "${from.title}" ${from.merged ? 'merged, ' : ''}${from.state}`
                        : `${from.kind} "${from.title}" (${from.chatId})`;
            const files = body.attachments?.length
                ? ` [files: ${body.attachments.map(file => file.name).join(', ')}]`
                : '';

            return `${writer}: ${clip(oneLine(body.text), 300)}${files}`;
        }
        case 'tool':
            return `tool ${body.name} (${body.state})${body.error ? `: ${clip(oneLine(body.error), 200)}` : ''}`;
        case 'question': {
            const subNotes = Object.values(body.answers ?? {})
                .flatMap(entry =>
                    entry.note
                        ? [
                              [
                                  clip(oneLine(entry.note.text), 100),
                                  entry.note.attachments?.length &&
                                      `[files: ${entry.note.attachments.map(file => file.name).join(', ')}]`,
                              ]
                                  .filter(Boolean)
                                  .join(' '),
                          ]
                        : []
                )
                .join('; ');
            const subNote = subNotes ? ` (note: ${subNotes})` : '';
            const note = body.note
                ? ` (additional comment: ${[clip(oneLine(body.note.text), 100), body.note.attachments?.length && `[files: ${body.note.attachments.map(file => file.name).join(', ')}]`].filter(Boolean).join(' ')})`
                : '';
            return `question: ${clip(oneLine([body.title, body.description].filter(Boolean).join(' ')), 200)}${body.answer === undefined ? '' : ` (answered: ${[clip(oneLine(body.answer), 100), body.attachments?.length && `[files: ${body.attachments.map(file => file.name).join(', ')}]`].filter(Boolean).join(' ')})`}${subNote}${note}`;
        }
        case 'approval':
            return `approval: ${clip(oneLine(body.title), 200)} (${body.state === 'decided' ? `decided: ${body.decision}` : body.state})`;
        case 'session-handoff':
            return body.reason === 'provider'
                ? `Chat handed off to ${body.providerName}`
                : body.reason === 'compact'
                  ? 'Context compacted into a fresh session'
                  : 'Context refreshed after inactivity';
        default:
            return `${body.kind}: ${clip(oneLine(body.text), 300)}`;
    }
}

export interface ThreadDeps {
    store: Store;
    config: Config;
    runs: RunService;
    driver: RunDriver;
    queue: ChatQueue;
    attachments: AttachmentsService;
    agents: AgentRegistry;
    notices: ThreadNotices;
    usageOf?: (id: string) => AgentUsage | undefined;
    modelsOf?: (id: string) => AgentModels | undefined;
}

/** `thread_wait` waits this long unless asked for another time, and never longer than `MAX_WAIT_SECONDS`. */
export const WAIT_SECONDS = 90;
export const MAX_WAIT_SECONDS = 600;

export interface SpawnInput {
    prompt: string;
    /** Fork the caller's own conversation at an assistant item ID, or at its latest available point. */
    forkFrom?: string;
    role?: string;
    title?: string;
    engine?: string;
    model?: string;
    effort?: string;
    /** Task keys or ids the thread's run is assigned to. */
    tasks?: readonly string[];
    cwd?: string;
    /** A worktree of its own, made for the thread on a branch of its own (see `spawn`); not together with `cwd`. */
    worktree?: boolean;
    /** With `worktree`: the branch the thread's own worktree starts from; the configured worktree start policy when omitted. */
    base?: string;
    /** With `worktree`: what the thread's branch is called after the daemon's prefix (`<prefix>/<branch>`); made of `title` when it has one in ASCII words, else the thread's id. */
    branch?: string;
}

/** What a thread's own worktree is checked against, read before `spawn`'s transaction (`ThreadService.readStartOf`). */
export interface ThreadStart {
    repository: RepositoryFacts;
}

/** Shared quota windows apply to every model; scoped windows only to the model named by the provider. */
export function delegationWeight(
    usage: AgentUsage | undefined,
    model: string,
    reduce: number,
    stop: number,
    now = Date.now()
): number {
    const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const name = normalize(model);
    const windows = (usage?.state === 'ok' ? usage.windows : []).filter(window => {
        if (window.resetsAt !== undefined && window.resetsAt <= now) return false;
        if (window.kind === 'spend') return false;
        if (window.kind !== 'scoped') return true;
        const scopes = [...window.id.split(':'), window.label]
            .map(scope => normalize(scope).replace(/-models$/, ''))
            .filter(scope => scope && !['weekly', 'week', 'session', 'primary', 'secondary'].includes(scope));
        return scopes.some(scope => `-${name}-`.includes(`-${scope}-`));
    });
    return Math.min(
        1,
        ...windows.map(window => {
            const used = Math.max(0, window.usedPercent);
            if (used >= stop) return 0;
            // Known fixed-length windows also cover older provider snapshots.
            const period = window.id.split(':')[0];
            const duration =
                window.durationMinutes ??
                (period === 'session' || period === '5-hour'
                    ? 300
                    : period === 'daily'
                      ? 1440
                      : period === 'weekly'
                        ? 10080
                        : undefined);
            const remaining =
                duration && duration > 0 && window.resetsAt !== undefined
                    ? Math.max(0, Math.min(1, (window.resetsAt - now) / (duration * 60_000)))
                    : 1;
            // Keep a usage penalty even just before reset, and accelerate it above the reduction threshold.
            const base = 1 - 0.5 * (used / stop) * (0.25 + 0.75 * remaining);
            return used <= reduce ? base : base * ((stop - used) / (stop - reduce)) ** 3;
        })
    );
}

/** What a thread or a workflow worker runs on, as `ThreadService.resolveSelection` resolved it. */
export interface Selection {
    engine: string;
    model?: string;
    effort?: string;
    /** The agent was picked by the configured role alone: a model it names is not swapped for another when the agent lacks it (`RunWork.strictModel`). */
    strictModel: boolean;
    delegationRole: NonNullable<Chat['delegationRole']>;
    profile?: DelegationSnapshot;
}

/** What `spawn` gives back: the thread, and for one with a worktree of its own where it is and the branch to merge when it is done. */
export interface Spawned {
    threadId: string;
    runId?: string;
    title: string;
    state: ThreadState;
    worktree?: { path: string; branch?: string; base?: string };
}

/** A thread as `thread_list` shows it. */
export interface ThreadSummary {
    threadId: string;
    title: string;
    parent?: string;
    /** How deep below the caller, with `all`: 1 is the caller's own thread. */
    depth?: number;
    state: ThreadState;
    engine?: string;
    model?: string;
    /** Titles of what it has open in the background. */
    open: string[];
    archived?: true;
    /** Set on a worker of a workflow run: the run and the call it carries out. */
    workflow?: { runId: string; call: number };
    updatedAt: string;
}

/** What `list` gives back: the threads, and how many workers of workflow runs it left out. */
export interface ThreadList {
    threads: ThreadSummary[];
    /** How many workers of workflow runs the answer leaves out (they are not listed unless asked for); absent when none were left out. */
    workflowWorkers?: number;
    note?: string;
}

/**
 * Threads: chats that an agent of another chat started (`Chat.parentChatId`), each with its own orchestrator run, which is a root run of its own and not a
 * child of the caller's. Every operation acts as the caller, the orchestrator run whose tool was called, so its chat (`run.chatId`) is where the thread
 * tree is read from. A thread's messages go the way the person's do (`sendMessage`), so its queue, steers, archive and model work as in any chat.
 */
export class ThreadService {
    constructor(private deps: ThreadDeps) {}

    /** Remove undelivered reports when a thread leaves its parent. */
    forgetNotice(parentId: string, threadId: string): void {
        this.deps.notices.detach(parentId, threadId);
    }

    /** Closes idle provider sessions of threads about to move to another folder or worktree. */
    async closeIdleSessionsForMove(runIds: readonly string[]): Promise<void> {
        await Promise.all(runIds.map(runId => this.deps.driver.closeIdleSession(runId)));
    }

    /**
     * Starts a thread below the caller's chat: a chat with the caller's chat as its parent, whose first message is `prompt`. It runs on the caller's
     * explicit agent, model and effort take precedence over the role's selection, then Default. With no selection or inherit selected it uses the caller's
     * agent and, if it keeps that agent without naming a model, its model and effort. It always runs in autopilot: it has no tool to ask the person and reports to its parent. Tasks are read from the backend and linked to its chat.
     *
     * Where it works: in its parent's worktree (the same row) when the parent has one, else in the folder its parent works in; `cwd` is a folder of its own,
     * which its run keeps; `worktree` is a new worktree for it alone (`createWorkspace` with the thread's own chat id, so its path and branch are its own), on
     * `<prefix>/<name>` (`branch`, else made of `title`, else the thread's id8), started from `base`, else from the daemon's worktree start policy, and made by the thread's first turn like any chat's. `worktree` with `cwd` is `invalid`: two answers to where the thread works. Nothing is made when anything is
     * refused: the row and the chat are written in one transaction, and the disk is touched by the first turn only. What `worktree` is checked against is read
     * from git before that transaction (`readStart`), which runs none.
     */
    async spawn(caller: Run, input: SpawnInput, signal?: AbortSignal): Promise<Spawned> {
        return this.spawnChat(caller, input, signal);
    }

    private async spawnChat(caller: Run, input: SpawnInput, signal?: AbortSignal): Promise<Spawned> {
        const { store, config, runs } = this.deps;
        this.requireLive(caller);
        const worker = workerStoreFor(config.dataDir);
        const link = backendLinkOf(config.dataDir, caller.projectId);
        if (input.tasks?.length && !link) throw invalid('Link this project to a backend Space before assigning tasks');
        const owner = caller.chatId ? getChatOwner(store.db, caller.chatId) : undefined;
        const client = link
            ? new BackendTaskClient(link, { chatId: caller.chatId, runId: caller.id, ownerUserId: owner?.userId })
            : undefined;
        const tasks = client
            ? await Promise.all(
                  [...new Set(input.tasks ?? [])].map(async reference => {
                      const detail = await client.request<BackendTaskDetail>(
                          'GET',
                          `/tasks/${encodeURIComponent(reference)}`
                      );
                      if (detail.task.archivedAt !== null || detail.statusCategory === 'canceled')
                          throw invalid(`Task ${detail.task.key} is archived or canceled`);
                      return detail.task;
                  })
              )
            : [];

        const forkFrom = input.forkFrom;
        if (
            forkFrom !== undefined &&
            (input.engine !== undefined ||
                input.model !== undefined ||
                input.effort !== undefined ||
                input.cwd !== undefined ||
                input.worktree)
        ) {
            throw invalid(
                'A fork keeps the parent’s agent, model, effort and working folder. Omit engine, model, effort, cwd and worktree'
            );
        }

        const start = input.worktree === true ? await this.readStartOf(caller.chatId) : undefined;

        const plan = () => {
            signal?.throwIfAborted();
            const current = this.requireLive(caller);
            const parent = this.callerChat(caller);
            const project = runs.projectOf(current);
            const depth = chatDepth(store, parent);
            const { maxThreadDepth, maxThreads, maxActiveThreads } = readThreadLimits(store.db, config);

            if (depth + 1 > maxThreadDepth) {
                throw conflict(
                    `Threads nest ${maxThreadDepth} levels deep at most, counting the chat the user started, and this chat is level ${depth}: it cannot start threads. Do this work yourself or with your own sub-agents.`
                );
            }

            // The workers of a workflow run are threads of the chat that started it, but not the agent's: the caps are on what the agent starts.
            const threads = listChildChats(store.db, parent.id).filter(thread => thread.workflowRunId === undefined);

            if (threads.length >= maxThreads) {
                throw conflict(
                    `This chat has started ${maxThreads} threads, the most one chat may start (finished ones count too). Give more work to the threads you have with thread_tell, or do it yourself.`
                );
            }

            const working = threads.filter(thread => !this.isOver(thread)).length;

            if (working >= maxActiveThreads) {
                throw conflict(
                    `This chat has ${working} threads at work, the most it may have at once; a thread whose turn is over counts while its background work runs. Start the next when one is done (you are told each time one stops), or stop one with thread_stop.`
                );
            }

            const selection = this.resolveSelection(current, project, input, forkFrom !== undefined);

            if (input.worktree && input.cwd !== undefined) {
                throw invalid(
                    'worktree and cwd both say where the thread works, so give one: cwd is a folder you made yourself (a git worktree, say), worktree has the daemon make a git worktree for the thread'
                );
            }

            // A model sends an empty string for an option it leaves out.
            const base = input.base?.trim() || undefined;
            const branch = input.branch?.trim() || undefined;

            if (!input.worktree && (base !== undefined || branch !== undefined)) {
                throw invalid(
                    "base and branch say where the thread's own worktree starts and what its branch is called, so they go with worktree"
                );
            }

            // A worktree on its way out has left its place already, and saying so tells more than that the folder is not there.
            if (input.cwd !== undefined && isAbsolute(input.cwd)) assertWorkspaceAvailable(store, input.cwd);

            if (input.cwd !== undefined && !(isAbsolute(input.cwd) && isFolder(input.cwd))) {
                throw invalid(`cwd must be the absolute path of an existing folder: ${input.cwd}`);
            }

            // A caller that works in a folder it was started in (`cwd`) has no branch of its own to start from: the one its chat has is not where it works.
            if (input.worktree && getRunWork(store.db, current.id).cwd !== undefined) {
                throw invalid(
                    'You work in a folder that was named with cwd, so there is no branch of yours to start the thread from. Start the thread with cwd, or without worktree'
                );
            }

            for (const task of tasks) {
                const busy = worker.projectTaskLinks(project.id, task.backendId).find(linked => {
                    if (linked.taskId !== task.id || linked.chatId === parent.id) return false;
                    const linkedChat = getChat(store.db, linked.chatId);
                    const run = linkedChat?.orchestratorRunId
                        ? getRun(store.db, linkedChat.orchestratorRunId)
                        : undefined;
                    return run !== undefined && !isTerminalRunStatus(run.status);
                });
                if (busy)
                    throw new CommandError(
                        'already_running',
                        `Task ${task.key} already has an active run in chat ${busy.chatId}`
                    );
            }
            return { parent, project, selection, base, branch, tasks };
        };

        // Validate before copying a provider session and again before committing. While the provider copies, the caller or
        // its tasks can stop and another thread can take the last slot.
        const fork =
            forkFrom === undefined
                ? undefined
                : await prepareFork(this.deps, plan().parent.id, forkFrom === 'latest' ? undefined : forkFrom, signal);

        const write = () => {
            const { parent, project, selection, base, branch, tasks } = plan();
            const snapshot = delegatedSnapshot(store.db, parent.id, input.role, selection.profile);
            const autoRunId = (() => {
                const rid = parent.automationRunId;
                if (!rid) return undefined;
                if (parent.parentChatId !== undefined) return rid;
                if (parent.orchestratorRunId) {
                    const lastUser = lastUserItem(store.db, parent.orchestratorRunId);
                    if (lastUser?.body.kind === 'user') {
                        const from = lastUser.body.from;
                        if (from?.kind === 'automation' && from.runId === rid) return rid;
                        if (from?.kind === 'threadNotice') {
                            return from.threads.some(entry => getChat(store.db, entry.chatId)?.automationRunId === rid)
                                ? rid
                                : undefined;
                        }
                        if (from === undefined) {
                            const stored = getStoredAutomationRun(store.db, rid);
                            const openHere =
                                stored !== undefined &&
                                Object.values(stored.runtimeState.activeSteps).some(step => step.chatId === parent.id);
                            return openHere ? rid : undefined;
                        }
                    }
                }
                return undefined;
            })();
            const chat = fork
                ? fork.apply({
                      title: input.title?.trim() || firstWords({ text: input.prompt }),
                      role: selection.delegationRole,
                      snapshot,
                  }).chat
                : this.createThreadChat(parent, project, input.worktree === true && { base, branch, start }, {
                      projectId: project.id,
                      title: input.title,
                      mode: 'autopilot',
                      engine: selection.engine,
                      model: selection.model,
                      effort: selection.effort,
                      parentChatId: parent.id,
                      delegationRole: selection.delegationRole,
                      // The thread works where its parent does, unless the call names a folder of its own (`cwd`, which the run keeps): in its folder, and in
                      // its worktree (the same row, not a copy), or a worktree of its own (`worktree`, in the parent's folder).
                      folderId: parent.folderId,
                  });

            if (autoRunId) setChatAutomation(store.db, chat.id, autoRunId);
            if (snapshot && !fork) setDelegationSnapshot(store.db, chat.id, snapshot);

            for (const task of tasks) {
                const current = worker.linkOf(project.id);
                if (
                    !link ||
                    !current ||
                    current.membership.backendId !== task.backendId ||
                    current.spaceId !== task.spaceId
                )
                    throw unavailable('The backend Space changed while assigning tasks');
                if (worker.recordLocalTask(task.backendId, task.spaceId, chat.id, task.id)) {
                    store.afterRollback(() => worker.removeLocalTask(task.backendId, task.spaceId, chat.id, task.id));
                    store.emit(project.id, {
                        type: 'link.chatTask',
                        link: { chatId: chat.id, taskId: task.id },
                        present: true,
                    });
                }
            }

            const { runId } = sendMessage(this.deps, chat.id, {
                text: input.prompt,
                ...(tasks.length && {
                    content: [
                        ...tasks.map(task => `Assigned task ${task.key}: ${task.title}\n${task.description ?? ''}`),
                        input.prompt,
                    ].join('\n\n'),
                }),
                from: fromChat(parent),
                ...(fork && {
                    content: [
                        FORKED_THREAD_ASSIGNMENT,
                        ...tasks.map(task => `Assigned task ${task.key}: ${task.title}\n${task.description ?? ''}`),
                        input.prompt,
                    ].join('\n\n'),
                }),
                start: { cwd: input.cwd },
            });

            if (selection.strictModel) {
                setRunWork(store.db, runId, { strictModel: true });
            }

            const { workspace } = chat;

            return {
                threadId: chat.id,
                title: requireChat(store, chat.id).title,
                state: threadState(runs.require(runId)),
                tasks,
                link,
                ownerUserId: owner?.userId,
                ...(input.worktree &&
                    workspace && {
                        worktree: {
                            path: workspace.path,
                            ...(workspace.branch !== undefined && { branch: workspace.branch }),
                            base: getWorkspace(store.db, workspace.id)?.base,
                        },
                    }),
            };
        };

        let created: ReturnType<typeof write>;
        try {
            created = store.tx(write);
        } finally {
            fork?.release();
        }

        if (created.link && created.tasks.length > 0) {
            const threadClient = new BackendTaskClient(created.link, {
                chatId: created.threadId,
                ...(created.ownerUserId && { ownerUserId: created.ownerUserId }),
            });
            for (const task of created.tasks) {
                void threadClient
                    .request('POST', `/tasks/${encodeURIComponent(task.id)}/local-chats`, {
                        localChatId: created.threadId,
                        runStatus: 'running',
                    })
                    .catch(() => undefined);
            }
        }

        const { tasks: _tasks, link: _link, ownerUserId: _ownerUserId, ...result } = created;
        return result;
    }

    /**
     * What a new thread runs on, for a caller that runs on `current`: the call's explicit agent, model and effort take precedence over the role's selection,
     * then Default. Empty pools inherit the caller. An unavailable configured pool is refused; a cached model list
     * can rule out a missing model, and strictModel prevents silent substitution when the turn opens.
     */
    roleCatalog() {
        return readRoleCatalog(this.deps.store.db);
    }

    resolveSelection(
        current: Pick<Run, 'engine' | 'model' | 'effort'>,
        project: Project,
        input: Pick<SpawnInput, 'role' | 'engine' | 'model' | 'effort'>,
        inheritCaller = false
    ): Selection {
        const settings = readDelegation(this.deps.store.db);
        const profiles = delegationProfiles(settings);
        const profile = profiles.find(profile => profile.id === (input.role ?? 'default'));
        if (!profile) throw invalid(`Unknown delegation role: ${input.role}`);
        const own = profile.models;
        const pool = own?.length ? own : (profiles.find(profile => profile.id === 'default')?.models ?? []);
        let configured: (typeof pool)[number] | undefined;
        if (!inheritCaller && input.engine === undefined && input.model === undefined && pool.length) {
            const candidates = pool.flatMap(choice => {
                const status = this.deps.agents.knownStatus(choice.engine);
                if (
                    (status !== undefined && status !== 'ready') ||
                    choice.engine === 'fake' ||
                    !this.deps.agents.isEnabled(choice.engine) ||
                    this.deps.runs.limits.pausedUntil(choice.engine) !== undefined
                )
                    return [];
                try {
                    this.deps.runs.resolveEngine(project, choice.engine);
                } catch {
                    return [];
                }
                const known = this.deps.modelsOf?.(choice.engine);
                const knownModel = known?.models.find(
                    model => model.id === choice.model || model.resolvedId === choice.model
                );
                if (known?.state === 'ok' && !knownModel) return [];
                const quotaWeight = delegationWeight(
                    this.deps.usageOf?.(choice.engine),
                    knownModel?.resolvedId ?? choice.model,
                    settings.reduceUsageAt ?? 80,
                    settings.stopUsageAt ?? 100
                );
                // Keep the quota curve, but give models from other providers 1% of their usual selection weight.
                // A near-exhausted parent provider can still lose to another one; a stopped provider never wins.
                const weight =
                    settings.preferParentProvider && choice.engine !== current.engine
                        ? quotaWeight * 0.01
                        : quotaWeight;
                return weight > 0 ? [{ choice, weight }] : [];
            });
            const total = candidates.reduce((sum, candidate) => sum + candidate.weight, 0);
            if (!total)
                throw unavailable(
                    'No configured model is available for this role. Check provider limits or change the model pool in Delegation settings.'
                );
            let draw = Math.random() * total;
            configured =
                candidates.find(candidate => (draw -= candidate.weight) < 0)?.choice ?? candidates.at(-1)?.choice;
        }
        const preferredEngine = input.engine ?? configured?.engine ?? current.engine;
        const preferredModel = input.model ?? configured?.model;
        const preferredEffort =
            input.effort ?? (input.engine === undefined && input.model === undefined ? configured?.effort : undefined);

        // The fake engine is for demos and tests: a model that picked it would report work nobody did.
        if (input.engine === 'fake' || (input.engine === undefined && configured?.engine === 'fake')) {
            throw invalid(
                'The fake engine is not available to agents. Leave engine unset to use your own agent, or name an installed one.'
            );
        }

        const engine = this.deps.runs.resolveEngine(project, preferredEngine);
        const inherits = engine === current.engine && preferredModel === undefined;
        const model = inherits ? current.model : preferredModel;
        const effort = preferredEffort ?? (inherits ? current.effort : undefined);

        return {
            engine,
            ...(model && { model }),
            ...(effort && { effort }),
            delegationRole: { id: profile.id, label: profile.label },
            ...(settings.profiles?.some(item => item.id === profile.id) && {
                profile: {
                    id: profile.id,
                    ...(profile.instructions && { instructions: profile.instructions }),
                    ...(mergeToolDeny(profile.deny) && { deny: mergeToolDeny(profile.deny) }),
                    ...(mergeContext(profile.context) && { context: mergeContext(profile.context) }),
                    ...(mergeContextPolicy(profile.contextPolicy) && {
                        contextPolicy: mergeContextPolicy(profile.contextPolicy),
                    }),
                },
            }),
            strictModel: configured !== undefined && input.engine === undefined && input.model === undefined,
        };
    }

    /**
     * The chat of a new thread, in its parent's worktree when the parent has one (`workspaceId`), or with a worktree of its own (`own`): a new workspace for the parent's
     * folder, started from `own.base`, else from the daemon's worktree start policy. Its branch is `own.branch`, else made of the thread's title (`branchNameFor`), else the thread's id. A refusal of the repository
     * (not the root of one, no commit, a base or a name that is not right) is said as the reason there is no worktree for the thread. A workflow worker
     * (`what` is `worker`) is made the same way, its caller's chat standing where the parent does.
     */
    createThreadChat(
        parent: Chat,
        project: Project,
        own: false | { base?: string; branch?: string; start?: ThreadStart },
        input: NewChat,
        what: 'thread' | 'worker' = 'thread'
    ): Chat {
        const { store, config } = this.deps;

        const owner = input.owner ?? getChatOwner(store.db, parent.id);

        if (!own) {
            return createChat(store, { ...input, owner, workspaceId: parent.workspace?.id });
        }

        try {
            const { start } = own;

            // Read when the parent's folder was there before the transaction; one that is gone is refused, as `createWorkspace` would.
            if (!start) {
                throw invalid(`The folder ${chatFolder(project, parent.folderId).path} is missing`);
            }

            const { repository } = start;
            const base = own.base;
            // The chat is made with the id it will have, so the branch is made of the title before the chat exists: the id is only a tie-breaker in it.
            const chatId = newId('cht');
            const branchPrefix = cachedSpaceBranchPrefix(config.dataDir, project.id) ?? readBranchPrefix(store.db);
            const branchName =
                own.branch ??
                (input.title?.trim()
                    ? branchNameFor(store, project, parent.folderId, repository, chatId, branchPrefix, input.title)
                    : undefined);

            return createChat(
                store,
                {
                    ...input,
                    owner,
                    id: chatId,
                    workspace: {
                        mode: 'new',
                        ...(branchPrefix !== undefined && { branchPrefix }),
                        ...(base !== undefined && { base }),
                        ...(branchName !== undefined && { branchName }),
                    },
                    repository,
                },
                config
            );
        } catch (error) {
            throw error instanceof CommandError && error.code === 'invalid'
                ? invalid(`Cannot give the ${what} a worktree of its own. ${error.message}`)
                : error;
        }
    }

    /**
     * Sends `message` to another chat of the caller's thread tree (its parent chain, its threads and theirs, their siblings), the way the person's message
     * goes: a chat at rest starts a turn on it, a busy one gets it as a steer of the running turn (`steer`, when its agent can take one) or as its next turn.
     * The stream shows the message with who sent it; the agent is told who sent it too (`threadMessage`).
     */
    tell(caller: Run, input: { thread: string; message: string; mode?: QueuedMessageMode }): { delivery: Delivery } {
        const { store } = this.deps;

        return store.tx(() => {
            this.requireLive(caller);

            const sender = this.callerChat(caller);
            const target = this.thread(input.thread);

            if (target.id === sender.id) {
                throw invalid(
                    'That is your own chat. thread_tell sends a message to another chat of your thread tree.'
                );
            }

            if (!inSameTree(store, sender, target)) {
                throw invalid(
                    `Chat ${target.id} is not in your thread tree. You can message only your parent chain, your threads and theirs, and their siblings; thread_list shows your threads.`
                );
            }

            if (target.archivedAt !== undefined) {
                throw conflict(
                    `"${target.title}" (${target.id}) is archived and takes no messages from threads. Start a new thread for the work instead.`
                );
            }

            const { delivery } = sendMessage(this.deps, target.id, {
                text: input.message,
                content: threadMessage(sender, input.message.trim()),
                mode: input.mode ?? 'steer',
                from: fromChat(sender),
            });

            return { delivery };
        });
    }

    /** Send to any other active chat in the same space, without subscribing to its completion. */
    tellChat(caller: Run, input: { chat: string; message: string; mode?: QueuedMessageMode }): { delivery: Delivery } {
        const { store } = this.deps;

        return store.tx(() => {
            this.requireLive(caller);
            const sender = this.callerChat(caller);
            const target = getChat(store.db, input.chat);
            if (
                !target ||
                target.projectId !== sender.projectId ||
                !sameChatOwner(getChatOwner(store.db, target.id), getChatOwner(store.db, sender.id))
            ) {
                throw notFound('Chat', input.chat);
            }
            if (target.id === sender.id) throw invalid('Cannot message your own chat');
            if (target.archivedAt !== undefined) throw conflict('Cannot message an archived chat');
            const { delivery } = sendMessage(this.deps, target.id, {
                text: input.message,
                content: `[Message from chat "${sender.title}" (${sender.id})]\n\n${input.message.trim()}`,
                mode: input.mode ?? 'queue',
                from: { kind: 'chat', chatId: sender.id, title: sender.title },
            });
            return { delivery };
        });
    }

    /**
     * Live-steers other currently running chats in the same canonical worktree, space, and actor with a board broadcast.
     * Never queues messages or wakes idle, waiting, stopped, failed, paused, non-steerable, or archived chats.
     */
    async broadcastWorktree(
        caller: Run,
        input: {
            text: string;
            worktree: string;
            resolveWorktree: (path: string) => Promise<string | undefined>;
            beforeDeliver?: () => void;
        }
    ): Promise<{ worktree: string; delivered: { chatId: string; title: string; delivery: 'steered' }[] }> {
        const { store, driver, queue } = this.deps;
        const targetKey = pathKey(input.worktree);
        const requireActiveCaller = () => {
            this.requireLive(caller);
            if (caller.rootRunId !== caller.id) {
                const rootRun = getRun(store.db, caller.rootRunId);
                if (!rootRun || isTerminalRunStatus(rootRun.status)) {
                    throw conflict('The root run is no longer active and cannot broadcast');
                }
            }
        };

        const { senderId, projectId, owner, candidates } = store.read(() => {
            requireActiveCaller();
            const senderChatId = caller.chatId ?? getRun(store.db, caller.rootRunId)?.chatId;
            if (!senderChatId) throw invalid('Broadcasting requires a chat session');
            const sender = requireChat(store, senderChatId);
            const owner = getChatOwner(store.db, sender.id);
            const actor = owner
                ? memberActor(owner.backendId, owner.userId, new Set([sender.projectId]))
                : LOCAL_OWNER_ACTOR;
            const candidates: { chatId: string; place: string }[] = [];
            for (const chat of listChats(store.db, sender.projectId, actor)) {
                if (chat.archivedAt !== undefined || chat.id === sender.id || chat.queuePaused !== undefined) continue;
                if (!sameChatOwner(getChatOwner(store.db, chat.id), owner)) continue;
                const run = chat.orchestratorRunId ? getRun(store.db, chat.orchestratorRunId) : undefined;
                if (!run || !isBroadcastRecipientRun(run) || driver.cannotSteer(run.id)) continue;
                const candidatePlace = runPlace(
                    store,
                    { projectId: chat.projectId, chatId: chat.id },
                    getRunWork(store.db, run.id).cwd
                );
                if (candidatePlace) candidates.push({ chatId: chat.id, place: candidatePlace });
            }
            return { senderId: sender.id, projectId: sender.projectId, owner, candidates };
        });

        const resolvedPlaces = new Map<string, Promise<string | undefined>>();
        const rootOf = (candidatePlace: string) => {
            let promise = resolvedPlaces.get(candidatePlace);
            if (!promise) {
                promise = input.resolveWorktree(candidatePlace).catch(() => undefined);
                resolvedPlaces.set(candidatePlace, promise);
            }
            return promise;
        };

        const matched: string[] = [];
        for (const candidate of candidates) {
            const root = await rootOf(candidate.place);
            if (root !== undefined && pathKey(root) === targetKey) {
                matched.push(candidate.chatId);
            }
        }

        const liveSender = store.read(() => {
            requireActiveCaller();
            const sender = requireChat(store, senderId);
            input.beforeDeliver?.();
            return sender;
        });

        const content = worktreeBroadcastMessage(liveSender, input.worktree, input.text);
        const from: MessageSource = { kind: 'chat', chatId: liveSender.id, title: liveSender.title };
        const delivered: { chatId: string; title: string; delivery: 'steered' }[] = [];

        for (const chatId of matched) {
            try {
                const target = store.read(() => {
                    const chat = getChat(store.db, chatId);
                    if (
                        !chat ||
                        chat.projectId !== projectId ||
                        chat.archivedAt !== undefined ||
                        chat.queuePaused !== undefined ||
                        !sameChatOwner(getChatOwner(store.db, chat.id), owner)
                    ) {
                        return undefined;
                    }
                    const run = chat.orchestratorRunId ? getRun(store.db, chat.orchestratorRunId) : undefined;
                    if (!run || !isBroadcastRecipientRun(run) || driver.cannotSteer(run.id)) return undefined;
                    return { chatId: chat.id, title: chat.title, runId: run.id };
                });
                if (!target) continue;

                const steered = await queue.steerLive(target.chatId, target.runId, {
                    text: input.text,
                    content,
                    from,
                });
                if (steered) {
                    delivered.push({ chatId: target.chatId, title: target.title, delivery: 'steered' });
                }
            } catch (error) {
                console.warn(`[clowdy] skipping worktree broadcast for chat ${chatId}: ${errorMessage(error)}`);
            }
        }

        return { worktree: input.worktree, delivered };
    }

    /**
     * Stops a thread below the caller as the person's Stop does: its run and the sub-agents of its session are cancelled, and its queue is held. The threads
     * below it go on. A thread whose work is over already is left as it is (`stopped: false`).
     */
    stop(caller: Run, threadId: string): { stopped: boolean; state: ThreadState } {
        const { store, runs, queue } = this.deps;

        return store.tx(() => {
            const stopper = this.callerChat(caller);
            const target = this.thread(threadId);

            if (!isBelow(store, stopper.id, target)) {
                throw invalid(
                    `"${target.title}" (${target.id}) is not below you. You can stop only your own threads and theirs.`
                );
            }

            const run = this.runOf(target);

            if (!run || isTerminalRunStatus(run.status)) {
                return { stopped: false, state: threadState(run) };
            }

            const stopped = runs.cancel(run.id, `Stopped by ${stopper.title}`).includes(run.id);

            if (stopped) {
                queue.pause(target.id, 'stopped');
            }

            return { stopped, state: threadState(runs.require(run.id)) };
        });
    }

    /**
     * Archives a finished or stopped thread below the caller along with its descendants, keeping its history in Archive and leaving any worktree on disk
     * untouched. Refuses if the thread, a descendant, or a workflow started by them is still running.
     */
    archive(caller: Run, threadId: string): { threadId: string; title: string; archived: true } {
        const { store, notices } = this.deps;

        return store.tx(() => {
            this.requireLive(caller);

            const archiver = this.callerChat(caller);
            const target = this.thread(threadId);

            if (!isBelow(store, archiver.id, target)) {
                throw invalid(
                    `"${target.title}" (${target.id}) is not below you. You can archive only your own threads and theirs.`
                );
            }

            const subtree = [target, ...listChatDescendants(store.db, target.id).map(entry => entry.chat)];
            if (
                subtree.some(
                    member =>
                        listWorkflowRuns(store.db, { originChatId: member.id, states: ['queued', 'running'] }).length >
                        0
                )
            ) {
                throw conflict('Stop the thread’s running workflows before archiving it');
            }

            assertChatAvailable(store, target.id);
            archiveStoppedChats(store, stoppedSubtree(store, target));
            const archived = requireChat(store, target.id);
            for (const member of subtree) {
                if (member.parentChatId) notices.consume(member.parentChatId, member.id);
            }

            return { threadId: archived.id, title: archived.title, archived: true };
        });
    }

    /**
     * What a chat of the caller's tree said in its latest turn, how it stands, what it has open in the background, and why it failed. The caller
     * that is the chat's parent has read the answer of the thread's latest stop when the thread rests where that stop left it (`idle`, `failed`,
     * `interrupted`): the notice of it the parent has not been told yet is dropped (`ThreadNotices.consume`). A thread at work again, asking or stopped
     * shows other words, so its notice stays, and anyone else's reading leaves the parent's notice alone.
     */
    output(caller: Run, threadId: string) {
        const target = this.inTree(caller, threadId);
        const run = this.runOf(target);
        const state = threadState(run);
        const reason = run && shownRunReason(run);
        const text = run ? lastTurnText(this.deps.store.db, run.id) : undefined;

        if (
            target.parentChatId !== undefined &&
            target.parentChatId === caller.chatId &&
            (state === 'idle' || state === 'failed' || state === 'interrupted')
        ) {
            this.deps.notices.consume(target.parentChatId, target.id);
        }

        return {
            threadId: target.id,
            title: target.title,
            state,
            ...(reason && { reason }),
            text: text ?? null,
            open: openOf(run),
            ...(run?.status === 'failed' && { error: run.error ?? 'It failed without saying why' }),
        };
    }

    /**
     * Waits until a thread below the caller stops working (`threadState` other than `working`: its turn ended, it asks the person, failed, was stopped or
     * interrupted), at most `timeoutSeconds`, then answers what `output` answers, with `timedOut`. A thread that is not working answers at once. The
     * caller's turn waits meanwhile and keeps its slot. Its abort signal (the caller was stopped) ends the wait with an error.
     */
    async wait(caller: Run, input: { thread: string; timeoutSeconds?: number }, signal: AbortSignal) {
        const target = this.thread(input.thread);

        if (!isBelow(this.deps.store, this.callerChat(caller).id, target)) {
            throw invalid(
                `"${target.title}" (${target.id}) is not below you. You can wait only for your own threads and theirs.`
            );
        }

        const run = this.runOf(target);
        const timedOut =
            run !== undefined &&
            threadState(run) === 'working' &&
            !(await this.untilRest(run.id, (input.timeoutSeconds ?? WAIT_SECONDS) * 1000, signal));

        return { ...this.output(caller, target.id), timedOut };
    }

    /** The last `limit` lines of a chat of the caller's tree, oldest first, one short line each with its number in the stream. */
    log(caller: Run, threadId: string, limit: number) {
        const { db } = this.deps.store;
        const target = this.inTree(caller, threadId);
        const run = this.runOf(target);
        // What the thread thought is not for the agent that reads its log (it is a good deal of words, and not what the thread did or said): the last `limit`
        // lines are of the rest, so the window widens until it holds that many or reaches the start.
        const shown = (from: number) =>
            run ? listItems(db, run.id, from).filter(item => item.body.kind !== 'reasoning') : [];
        let from = run ? Math.max(0, nextSeq(db, run.id) - 1 - limit) : 0;
        let items = shown(from);

        while (items.length < limit && from > 0) {
            from = Math.max(0, from - limit);
            items = shown(from);
        }

        return {
            threadId: target.id,
            title: target.title,
            state: threadState(run),
            lines: items.slice(-limit).map(item => `#${item.seq} ${describeItem(item)}`),
        };
    }

    /**
     * The caller's threads: the ones its chat started, or with `all` every chat below it, a parent before its threads. The workers of workflow runs
     * (`Chat.workflowRunId`) are threads too, but a workflow of a hundred calls would bury the threads the agent started: they are left out unless `workers` is
     * set, and the answer says how many it left out.
     */
    list(caller: Run, all: boolean, workers = false): ThreadList {
        const { store } = this.deps;
        const chat = this.callerChat(caller);
        const entries = all
            ? listChatDescendants(store.db, chat.id)
            : listChildChats(store.db, chat.id).map(thread => ({ chat: thread, depth: 1 }));
        const shown = workers ? entries : entries.filter(entry => entry.chat.workflowRunId === undefined);
        const left = entries.length - shown.length;

        return {
            threads: shown.map(entry => this.summary(entry.chat, all ? entry.depth : undefined)),
            ...(left > 0 && {
                workflowWorkers: left,
                note: `${left} ${left === 1 ? 'worker' : 'workers'} of workflow runs ${left === 1 ? 'is' : 'are'} not listed: thread_list with workers lists ${left === 1 ? 'it' : 'them'}.`,
            }),
        };
    }

    /* --------------------------------- Helpers -------------------------------- */

    /**
     * Resolves `true` at the first commit that leaves the run not working, `false` when `timeoutMs` passes first; rejects when `signal` aborts. Each commit's
     * own event is read, not the run as it is afterwards: a run that comes to rest may be given its next queued message within the same moment, and that
     * stop still counts.
     */
    private untilRest(runId: string, timeoutMs: number, signal: AbortSignal): Promise<boolean> {
        return new Promise((resolve, reject) => {
            const finish = () => {
                unsubscribe();
                clearTimeout(timer);
                signal.removeEventListener('abort', onAbort);
            };
            const onAbort = () => {
                finish();
                reject(signal.reason);
            };
            const unsubscribe = this.deps.store.subscribe(events => {
                if (
                    events.some(
                        ({ data }) =>
                            data.type === 'run.upserted' && data.run.id === runId && threadState(data.run) !== 'working'
                    )
                ) {
                    finish();
                    resolve(true);
                }
            });
            const timer = setTimeout(() => {
                finish();
                resolve(false);
            }, timeoutMs);

            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener('abort', onAbort, { once: true });
            }
        });
    }

    private summary(chat: Chat, depth: number | undefined): ThreadSummary {
        const run = this.runOf(chat);
        const engine = run?.engine ?? chat.engine;
        const model = run?.model ?? chat.model;

        return {
            threadId: chat.id,
            title: chat.title,
            ...(chat.parentChatId && { parent: chat.parentChatId }),
            ...(depth !== undefined && { depth }),
            state: threadState(run),
            ...(engine && { engine }),
            ...(model && { model }),
            open: openOf(run),
            ...(chat.archivedAt !== undefined && { archived: true as const }),
            ...(chat.workflowRunId !== undefined &&
                chat.workflowCall !== undefined && {
                    workflow: { runId: chat.workflowRunId, call: chat.workflowCall },
                }),
            updatedAt: new Date(chat.updatedAt).toISOString(),
        };
    }

    /** The caller as it is now: its turn may have been stopped since its tools were made, and a stopped orchestrator starts no work. */
    private requireLive(caller: Run): Run {
        const current = this.deps.runs.require(caller.id);

        if (isTerminalRunStatus(current.status)) {
            throw conflict(`${current.name} is ${current.status} and cannot start threads or message them`);
        }

        return current;
    }

    /**
     * What a thread's own worktree is checked against: the repository of the project folder the chat `chatId` works in. Read with
     * the async git before `spawn`'s transaction. Nothing for no chat, or a folder that is gone, which the transaction refuses.
     */
    async readStartOf(chatId: string | undefined): Promise<ThreadStart | undefined> {
        const chat = chatId ? getChat(this.deps.store.db, chatId) : undefined;
        const project = chat && getProject(this.deps.store.db, chat.projectId);
        const folder =
            project &&
            (chat.folderId === undefined
                ? mainFolder(project)
                : project.folders.find(candidate => candidate.id === chat.folderId));

        if (!chat || !folder || !existsSync(folder.path)) {
            return undefined;
        }

        return { repository: await readRepository(folder) };
    }

    private callerChat(caller: Run): Chat {
        if (!caller.chatId) {
            throw invalid('Only the orchestrator of a chat has threads');
        }

        return requireChat(this.deps.store, caller.chatId);
    }

    private thread(threadId: string): Chat {
        const chat = getChat(this.deps.store.db, threadId);

        if (!chat) {
            throw notFound('Thread', threadId);
        }

        return chat;
    }

    /** A chat of the caller's thread tree, the caller's own included. */
    private inTree(caller: Run, threadId: string): Chat {
        const chat = this.callerChat(caller);
        const target = this.thread(threadId);

        if (!inSameTree(this.deps.store, chat, target)) {
            throw invalid(`Chat ${target.id} is not in your thread tree. thread_list shows your threads.`);
        }

        return target;
    }

    private runOf(chat: Chat): Run | undefined {
        return chat.orchestratorRunId ? getRun(this.deps.store.db, chat.orchestratorRunId) : undefined;
    }

    /** Whether a thread's work is over: its run has finished. A thread whose run has not been made yet is not over. */
    private isOver(chat: Chat): boolean {
        const run = this.runOf(chat);

        return run !== undefined && isTerminalRunStatus(run.status);
    }
}

/** A message from this chat, as the stream and the queue record who wrote it. */
const fromChat = (chat: Chat): MessageSource => ({ kind: 'thread', chatId: chat.id, title: chat.title });

/** Titles of what the run has open in the background. */
const openOf = (run: Run | undefined): string[] => run?.background?.map(item => item.title) ?? [];
